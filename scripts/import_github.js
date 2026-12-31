#!/usr/bin/env node

import { execFile, spawn } from 'child_process';
import fs from 'fs/promises';
import util from 'util';
import path from 'path';
import { fileURLToPath } from 'url';
import { query, pool } from '../db/pool.js';
import { getEmbedding, getActiveEmbedModel, isEmbeddable, MAX_EMBED_CHARS } from '../lib/embedding.js';
import { computeSymbolHash } from '../lib/ast-chunker.js';
import { initKruschGitTreeSitter, extractHybridSymbolsAndImports } from '../lib/treesitter-chunker.js';
import { isSensitiveRepoPath } from '../server/git-engine.js';
import {
    buildSymbolSpine,
    seedLegacyBaselineSnapshotIfNeeded,
    loadExistingSymbolEmbeddings,
    resolvePreservedSymbolEmbedding
} from './sync_to_pg.js';

const execFilePromise = util.promisify(execFile);
const HEX_SHA_RE = /^[0-9a-f]{40}$/i;

function assertValidSha(sha, label = 'Git object SHA') {
    if (typeof sha !== 'string' || !HEX_SHA_RE.test(sha)) {
        throw new Error(`Invalid ${label}: ${sha}`);
    }
}

export async function resolveGitRepoToplevel(targetDir, { execFileImpl = execFilePromise, realpathImpl = fs.realpath } = {}) {
    let stdout;
    try {
        const res = await execFileImpl('git', ['rev-parse', '--show-toplevel'], { cwd: targetDir });
        stdout = res.stdout;
    } catch {
        throw new Error(`Directory is not a valid git repository: ${targetDir}`);
    }
    const toplevel = String(stdout || '').trim();
    if (!toplevel) {
        throw new Error(`Unable to determine git repository toplevel for: ${targetDir}`);
    }
    const realTarget = await realpathImpl(targetDir);
    const realTopLevel = await realpathImpl(toplevel);
    if (realTarget !== realTopLevel) {
        throw new Error(`Refusing subdirectory import: ${realTarget} is not git repository root (${realTopLevel}). Pass the repository root.`);
    }
    return realTopLevel;
}

export async function streamGitLogCommits(repoRoot, { spawnImpl = spawn } = {}) {
    const args = ['log', '--topo-order', '--reverse', '--format=%H%x00%P%x00%an%x00%s%x1e'];
    return new Promise((resolve, reject) => {
        const child = spawnImpl('git', args, {
            cwd: repoRoot,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        const commits = [];
        let stderrText = '';

        const parseRecord = (rawBuf) => {
            const cleaned = rawBuf.toString('utf8').replace(/^[\r\n]+|[\r\n]+$/g, '');
            if (!cleaned) return;
            const parts = cleaned.split('\0');
            if (parts.length < 4) {
                throw new Error(`Malformed git log record: expected 4 NUL-separated fields, got ${parts.length}`);
            }
            const hash = parts[0];
            assertValidSha(hash, 'commit SHA');
            const parentHash = parts[1] ? parts[1].trim().split(' ')[0] : null;
            if (parentHash) assertValidSha(parentHash, 'parent commit SHA');
            const author = parts[2] || 'Unknown';
            const message = parts.slice(3).join('\0') || 'No message';
            commits.push({ hash, parentHash, author, message });
        };

        let remainder = Buffer.alloc(0);
        let settled = false;
        const fail = (err) => {
            if (settled) return;
            settled = true;
            reject(err);
        };

        child.on('error', fail);
        child.stdout.on('data', (chunk) => {
            try {
                const buf = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk;
                let start = 0;
                while (start < buf.length) {
                    const rsIdx = buf.indexOf(0x1e, start);
                    if (rsIdx === -1) break;
                    parseRecord(buf.subarray(start, rsIdx));
                    start = rsIdx + 1;
                }
                remainder = start < buf.length ? Buffer.from(buf.subarray(start)) : Buffer.alloc(0);
            } catch (parseErr) {
                child.kill('SIGTERM');
                fail(parseErr);
            }
        });
        child.stderr.on('data', (chunk) => {
            stderrText += chunk.toString('utf8');
        });
        child.on('close', (code, signal) => {
            if (settled) return;
            if (code !== 0) {
                return fail(new Error(`git log failed (code=${code}, signal=${signal || 'none'}): ${stderrText.trim()}`));
            }
            try {
                if (remainder.length > 0) {
                    parseRecord(remainder);
                }
                settled = true;
                resolve(commits);
            } catch (parseErr) {
                fail(parseErr);
            }
        });
    });
}

function truncateSymbolName(name) {
    return Array.from(String(name || '')).slice(0, 255).join('');
}

export async function populateSymbolsAndEdges(blobHash, repoId, name, parsedSymbols, parsedImports, options = {}) {
    const activePool = options.poolImpl || pool;
    const client = await activePool.connect();
    let rollbackErr = null;
    try {
        await client.query('BEGIN');
        const symbolSpine = buildSymbolSpine(parsedSymbols);
        const preservedMaps = await loadExistingSymbolEmbeddings(client, repoId, name);
        await client.query(`DELETE FROM code_symbols WHERE repository_id = $1 AND file_path = $2`, [repoId, name]);
        await client.query(`DELETE FROM code_symbol_edges WHERE repository_id = $1 AND source_path = $2`, [repoId, name]);
        await client.query(`UPDATE blobs SET symbol_spine = COALESCE(NULLIF($2, ''), symbol_spine) WHERE id = $1`, [blobHash, symbolSpine || null]);

        if (parsedSymbols && parsedSymbols.length > 0) {
            const BATCH_SIZE = 50;
            for (let i = 0; i < parsedSymbols.length; i += BATCH_SIZE) {
                const batch = parsedSymbols.slice(i, i + BATCH_SIZE);
                const values = [];
                const params = [];
                let pIdx = 1;
                const rowEmbeddings = batch.map((sym) => {
                    const symHash = sym.symbol_hash || sym.symbolHash || computeSymbolHash(sym.content || sym.signature || sym.name);
                    const safeSymName = truncateSymbolName(sym.name);
                    return resolvePreservedSymbolEmbedding(blobHash, sym, symHash, safeSymName, preservedMaps);
                });
                const hasAnyEmbedding = rowEmbeddings.some((e) => Boolean(e?.embedding));
                if (hasAnyEmbedding) {
                    for (let sIdx = 0; sIdx < batch.length; sIdx++) {
                        const sym = batch[sIdx];
                        const symHash = sym.symbol_hash || sym.symbolHash || computeSymbolHash(sym.content || sym.signature || sym.name);
                        const safeSymName = truncateSymbolName(sym.name);
                        const preserved = rowEmbeddings[sIdx];
                        const vecStr = preserved?.embedding || null;
                        const symEmbedModel = vecStr ? preserved.embed_model : null;
                        values.push(`($${pIdx}, $${pIdx+1}, $${pIdx+2}, $${pIdx+3}, $${pIdx+4}, $${pIdx+5}, $${pIdx+6}, $${pIdx+7}, $${pIdx+8}, $${pIdx+9}, $${pIdx+10}::vector, $${pIdx+11})`);
                        params.push(blobHash, repoId, name, safeSymName, sym.type, sym.startLine, sym.endLine, sym.signature, sym.content, symHash, vecStr, symEmbedModel);
                        pIdx += 12;
                    }
                    await client.query(`
                        INSERT INTO code_symbols (blob_id, repository_id, file_path, symbol_name, symbol_type, start_line, end_line, signature, content, symbol_hash, embedding, embed_model)
                        VALUES ${values.join(', ')}
                    `, params);
                } else {
                    for (const sym of batch) {
                        const symHash = sym.symbol_hash || sym.symbolHash || computeSymbolHash(sym.content || sym.signature || sym.name);
                        const safeSymName = truncateSymbolName(sym.name);
                        values.push(`($${pIdx}, $${pIdx+1}, $${pIdx+2}, $${pIdx+3}, $${pIdx+4}, $${pIdx+5}, $${pIdx+6}, $${pIdx+7}, $${pIdx+8}, $${pIdx+9})`);
                        params.push(blobHash, repoId, name, safeSymName, sym.type, sym.startLine, sym.endLine, sym.signature, sym.content, symHash);
                        pIdx += 10;
                    }
                    await client.query(`
                        INSERT INTO code_symbols (blob_id, repository_id, file_path, symbol_name, symbol_type, start_line, end_line, signature, content, symbol_hash)
                        VALUES ${values.join(', ')}
                    `, params);
                }
            }
        }

        if (parsedImports && parsedImports.length > 0) {
            const BATCH_SIZE = 50;
            for (let i = 0; i < parsedImports.length; i += BATCH_SIZE) {
                const batch = parsedImports.slice(i, i + BATCH_SIZE);
                const values = [];
                const params = [];
                let pIdx = 1;
                for (const imp of batch) {
                    values.push(`($${pIdx}, $${pIdx+1}, $${pIdx+2}, $${pIdx+3}, $${pIdx+4}, $${pIdx+5})`);
                    params.push(repoId, blobHash, name, imp.targetPath, imp.relation, imp.symbols);
                    pIdx += 6;
                }
                await client.query(`
                    INSERT INTO code_symbol_edges (repository_id, source_blob_id, source_path, target_path, relation, symbols)
                    VALUES ${values.join(', ')}
                `, params);
            }
        }

        await client.query('COMMIT');
    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch (rbErr) {
            rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
            console.error(`[Import] Rollback failed for ${name}: ${rollbackErr.message}`);
        }
        throw err;
    } finally {
        client.release(rollbackErr || undefined);
    }
}

async function pinStagingObject(snapshotId, objectType, objectId) {
    if (!snapshotId) return;
    await query(
        `INSERT INTO repo_snapshot_staging_objects (snapshot_id, object_type, object_id)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [snapshotId, objectType, objectId]
    );
}

async function collectReachableTrees(treeHash, targetDir, importedTrees, visitedTrees) {
    assertValidSha(treeHash, 'tree SHA');
    if (visitedTrees.has(treeHash)) return;
    visitedTrees.add(treeHash);
    importedTrees.add(treeHash);

    const { stdout } = await execFilePromise('git', ['ls-tree', '-z', treeHash], {
        cwd: targetDir,
        encoding: 'buffer',
        maxBuffer: 1024 * 1024 * 16
    });
    const fatalUtf8 = new TextDecoder('utf-8', { fatal: true });
    let start = 0;
    while (start < stdout.length) {
        const nulIdx = stdout.indexOf(0, start);
        const end = nulIdx === -1 ? stdout.length : nulIdx;
        if (end > start) {
            let line;
            try {
                line = fatalUtf8.decode(stdout.subarray(start, end));
            } catch {
                throw new Error(`Invalid non-UTF-8 filename in git tree ${treeHash}`);
            }
            const match = line.match(/^\d+ (\w+) ([a-f0-9]{40})\t([\s\S]*)$/i);
            if (match && match[1] === 'tree') {
                await collectReachableTrees(match[2], targetDir, importedTrees, visitedTrees);
            }
        }
        if (nulIdx === -1) break;
        start = nulIdx + 1;
    }
}

export async function upsertGitBlobRow(
    queryFn,
    { blobHash, repoId, content, fileName, relPath, symbolSpine = '', embeddingStr = null, activeModel = null }
) {
    if (embeddingStr) {
        // Materialize bytes if a concurrent pointer-mode row won the insert race with content IS NULL,
        // while preserving existing summary, embedding, embed_model, symbol_spine, repository_id, file_path, and file_name.
        return queryFn(
            `INSERT INTO blobs (id, repository_id, content, size, embedding, embed_model, file_name, file_path, symbol_spine, storage_mode)
             VALUES ($1, $2, $3, $4, $5::vector, $6, $7, $8, NULLIF($9, ''), 'direct')
             ON CONFLICT (id) DO UPDATE SET
                 content = COALESCE(blobs.content, EXCLUDED.content),
                 storage_mode = CASE WHEN blobs.content IS NULL THEN 'inline' ELSE blobs.storage_mode END,
                 last_seen_at = CURRENT_TIMESTAMP`,
            [blobHash, repoId, content, content.length, embeddingStr, activeModel, fileName, relPath, symbolSpine]
        );
    }
    return queryFn(
        `INSERT INTO blobs (id, repository_id, content, size, file_name, file_path, symbol_spine, storage_mode)
         VALUES ($1, $2, $3, $4, $5, $6, NULLIF($7, ''), 'direct')
         ON CONFLICT (id) DO UPDATE SET
             content = COALESCE(blobs.content, EXCLUDED.content),
             storage_mode = CASE WHEN blobs.content IS NULL THEN 'inline' ELSE blobs.storage_mode END,
             last_seen_at = CURRENT_TIMESTAMP`,
        [blobHash, repoId, content, content.length, fileName, relPath, symbolSpine]
    );
}

async function renewStagingLease(snapshotId) {
    const res = await query(
        `UPDATE repo_snapshots
            SET lease_expires_at = clock_timestamp() + INTERVAL '30 minutes'
          WHERE id = $1
            AND status = 'staging'
            AND lease_expires_at > clock_timestamp()
          RETURNING id`,
        [snapshotId]
    );
    if (!res?.rows?.length) {
        throw new Error(`Staging snapshot ${snapshotId} lease expired or lost`);
    }
}

async function processBlob(blobHash, relPath, repoId, targetDir, snapshotId = null, stagedAst = null, extractAst = true) {
    assertValidSha(blobHash, 'blob SHA');
    if (isSensitiveRepoPath(relPath)) {
        console.log(`[Import] Skipping sensitive path: ${relPath}`);
        return;
    }
    const ext = path.extname(relPath).toLowerCase();
    let existing;
    if (snapshotId) {
        const pinClient = await pool.connect();
        let rollbackErr = null;
        try {
            await pinClient.query('BEGIN');
            await pinClient.query(`SELECT pg_advisory_xact_lock(hashtext('krusch_git_gc'))`);
            const leaseRes = await pinClient.query(
                `SELECT 1 FROM repo_snapshots WHERE id = $1 AND status = 'staging' AND lease_expires_at > clock_timestamp() FOR UPDATE`,
                [snapshotId]
            );
            if (!leaseRes.rows.length) {
                throw new Error(`Staging snapshot ${snapshotId} lease expired or lost`);
            }
            await pinClient.query(
                `INSERT INTO repo_snapshot_staging_objects (snapshot_id, object_type, object_id)
                 VALUES ($1, 'blob', $2) ON CONFLICT DO NOTHING`,
                [snapshotId, blobHash]
            );
            existing = await pinClient.query(`SELECT id, (content IS NULL) AS content_is_null FROM blobs WHERE id = $1`, [blobHash]);
            await pinClient.query('COMMIT');
        } catch (pinErr) {
            try {
                await pinClient.query('ROLLBACK');
            } catch (rbErr) {
                rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
                console.error(`[Import] Pin rollback failed for ${relPath}: ${rollbackErr.message}`);
            }
            throw pinErr;
        } finally {
            pinClient.release(rollbackErr || undefined);
        }
    } else {
        existing = await query(`SELECT id, (content IS NULL) AS content_is_null FROM blobs WHERE id = $1`, [blobHash]);
    }

    if (existing.rows.length > 0) {
        const needsContentMaterialization = existing.rows[0].content_is_null === true;
        const needsAstRead = extractAst && isEmbeddable(ext) && Array.isArray(stagedAst);
        let blobStdout = null;
        if (needsContentMaterialization || needsAstRead) {
            const catRes = await execFilePromise('git', ['cat-file', '-p', blobHash], {
                cwd: targetDir,
                encoding: 'buffer',
                maxBuffer: 1024 * 1024 * 50
            });
            blobStdout = catRes.stdout;
        }
        if (needsContentMaterialization) {
            // Materialize inline content without clobbering existing summary/embedding/embed_model/symbol_spine
            await query(
                `UPDATE blobs
                    SET content = $2,
                        size = COALESCE(size, $3),
                        storage_mode = 'inline',
                        last_seen_at = CURRENT_TIMESTAMP
                  WHERE id = $1
                    AND content IS NULL`,
                [blobHash, blobStdout, blobStdout.length]
            );
        } else {
            await query(`UPDATE blobs SET last_seen_at = CURRENT_TIMESTAMP WHERE id = $1`, [blobHash]);
        }
        // Only stage AST for HEAD (never mutate live AST from historical commits or skip under concurrency)
        if (needsAstRead) {
            const text = blobStdout.toString('utf-8');
            const extracted = extractHybridSymbolsAndImports(text, relPath);
            const syms = extracted.symbols || [];
            const imps = extracted.imports || [];
            stagedAst.push({
                blobHash,
                repoId,
                relPath,
                symbolSpine: buildSymbolSpine(syms),
                syms,
                imps
            });
        }
        return;
    }

    const { stdout } = await execFilePromise('git', ['cat-file', '-p', blobHash], {
        cwd: targetDir,
        encoding: 'buffer',
        maxBuffer: 1024 * 1024 * 50
    }); // 50MB max
    let embeddingStr = null;
    let parsedSymbols = [];
    let parsedImports = [];
    const activeModel = getActiveEmbedModel();

    if (isEmbeddable(ext)) {
        const text = stdout.toString('utf-8');
        if (text.length < MAX_EMBED_CHARS) {
            console.log(`[Embed] Generating vector for blob: ${blobHash.substring(0, 7)} (${relPath})`);
            const vector = await getEmbedding(text);
            if (vector) {
                embeddingStr = `[${vector.join(',')}]`;
            }
        }

        if (extractAst) {
            // Propagate AST extraction failures on HEAD so we never stage empty [] that wipes prior AST
            const extracted = extractHybridSymbolsAndImports(text, relPath);
            parsedSymbols = extracted.symbols || [];
            parsedImports = extracted.imports || [];
        }
    }

    const fileName = path.basename(relPath);
    const symbolSpine = extractAst ? buildSymbolSpine(parsedSymbols) : '';
    await upsertGitBlobRow(query, {
        blobHash,
        repoId,
        content: stdout,
        fileName,
        relPath,
        symbolSpine,
        embeddingStr,
        activeModel
    });

    // Only stage AST for HEAD; historical commits never mutate live code_symbols/code_symbol_edges
    if (extractAst && isEmbeddable(ext)) {
        if (Array.isArray(stagedAst)) {
            stagedAst.push({ blobHash, repoId, relPath, symbolSpine, syms: parsedSymbols, imps: parsedImports });
        } else {
            await populateSymbolsAndEdges(blobHash, repoId, relPath, parsedSymbols, parsedImports);
        }
    }
}

async function processTree(treeHash, repoId, targetDir, prefix = '', tracker = null) {
    assertValidSha(treeHash, 'tree SHA');
    if (tracker) {
        tracker.trees.add(treeHash);
        if (tracker.snapshotId) {
            const pinClient = await pool.connect();
            let rollbackErr = null;
            try {
                await pinClient.query('BEGIN');
                await pinClient.query(`SELECT pg_advisory_xact_lock(hashtext('krusch_git_gc'))`);
                const leaseRes = await pinClient.query(
                    `SELECT 1 FROM repo_snapshots WHERE id = $1 AND status = 'staging' AND lease_expires_at > clock_timestamp() FOR UPDATE`,
                    [tracker.snapshotId]
                );
                if (!leaseRes.rows.length) {
                    throw new Error(`Staging snapshot ${tracker.snapshotId} lease expired or lost`);
                }
                await pinClient.query(
                    `INSERT INTO repo_snapshot_staging_objects (snapshot_id, object_type, object_id)
                     VALUES ($1, 'tree', $2) ON CONFLICT DO NOTHING`,
                    [tracker.snapshotId, treeHash]
                );
                await pinClient.query('COMMIT');
            } catch (pinErr) {
                try {
                    await pinClient.query('ROLLBACK');
                } catch (rbErr) {
                    rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
                    console.error(`[Import] Tree pin rollback failed for ${treeHash}: ${rollbackErr.message}`);
                }
                throw pinErr;
            } finally {
                pinClient.release(rollbackErr);
            }
        }
    }

    const { stdout } = await execFilePromise('git', ['ls-tree', '-z', treeHash], {
        cwd: targetDir,
        encoding: 'buffer',
        maxBuffer: 1024 * 1024 * 16
    });
    const fatalUtf8 = new TextDecoder('utf-8', { fatal: true });
    const rawEntries = [];
    let start = 0;
    while (start < stdout.length) {
        const nulIdx = stdout.indexOf(0, start);
        const end = nulIdx === -1 ? stdout.length : nulIdx;
        if (end > start) {
            const slice = stdout.subarray(start, end);
            let decoded;
            try {
                decoded = fatalUtf8.decode(slice);
            } catch {
                throw new Error(`Invalid non-UTF-8 filename in git tree ${treeHash}`);
            }
            rawEntries.push(decoded);
        }
        if (nulIdx === -1) break;
        start = nulIdx + 1;
    }

    // Insert tree first
    await query(`INSERT INTO trees (id, repository_id) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [treeHash, repoId]);

    const entries = [];
    for (const line of rawEntries) {
        // Format with -z: <mode> <type> <sha>\t<exact filename>
        const match = line.match(/^\d+ (\w+) ([a-f0-9]{40})\t([\s\S]*)$/i);
        if (!match) continue;
        
        const [_, type, objectId, name] = match;
        const fullRelPath = prefix ? `${prefix}/${name}` : name;

        if (type === 'tree') {
            await processTree(objectId, repoId, targetDir, fullRelPath, tracker);
        } else if (type === 'blob') {
            if (isSensitiveRepoPath(fullRelPath)) {
                console.log(`[Import] Skipping sensitive path: ${fullRelPath}`);
                continue;
            }
            if (tracker?.snapshotId && Date.now() - (tracker.lastLeaseRenewAt || 0) >= 60_000) {
                await renewStagingLease(tracker.snapshotId);
                tracker.lastLeaseRenewAt = Date.now();
            }
            await processBlob(
                objectId,
                fullRelPath,
                repoId,
                targetDir,
                tracker?.snapshotId || null,
                tracker?.stagedAst || null,
                tracker ? tracker.extractAst === true : true
            );
            if (tracker && tracker.files) {
                tracker.files.push({
                    filePath: fullRelPath,
                    fileName: path.basename(fullRelPath),
                    blobSha: objectId
                });
            }
        }
        entries.push({ type, name, objectId });
    }

    const BATCH_SIZE = 100;
    for (let i = 0; i < entries.length; i += BATCH_SIZE) {
        const batch = entries.slice(i, i + BATCH_SIZE);
        const values = [];
        const params = [];
        let pIdx = 1;
        for (const entry of batch) {
            values.push(`($${pIdx}, $${pIdx+1}, $${pIdx+2}, $${pIdx+3})`);
            params.push(treeHash, entry.type, entry.name, entry.objectId);
            pIdx += 4;
        }
        await query(
            `INSERT INTO tree_entries (tree_id, type, name, object_id) VALUES ${values.join(', ')} ON CONFLICT (tree_id, name) DO NOTHING`,
            params
        );
    }
}

async function main() {
    const rawTargetDir = process.argv[2] ? path.resolve(process.argv[2]) : process.cwd();
    const targetDir = await resolveGitRepoToplevel(rawTargetDir);

    const tsReady = await initKruschGitTreeSitter();
    const repoName = path.basename(targetDir);
    console.log(`Starting GitHub Import for: ${repoName}`);
    console.log(`AST Engine: ${tsReady ? 'web-tree-sitter-wasm (10 languages) + ast-chunker' : 'ast-chunker'}`);

    // Atomic Get or Create Repo (prevents concurrent first-import UNIQUE race)
    const repoRes = await query(
        `INSERT INTO repositories (name, description)
         VALUES ($1, $2)
         ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [repoName, `Imported from git repository`]
    );
    const repoId = repoRes.rows[0].id;

    // Protect populated legacy repos by seeding a baseline published snapshot BEFORE
    // creating the first staging snapshot.
    await seedLegacyBaselineSnapshotIfNeeded(pool, repoId);

    // Register staging snapshot before traversal so concurrent GC never deletes staged objects
    const snapRes = await query(
        `INSERT INTO repo_snapshots (repository_id, status, lease_expires_at)
         VALUES ($1, 'staging', CURRENT_TIMESTAMP + INTERVAL '30 minutes')
         RETURNING id`,
        [repoId]
    );
    const snapshotId = snapRes.rows[0].id;

    let published = false;
    try {
        // Stream commits in topological parent-first order with NUL/RS delimiters (no 1 MB maxBuffer limit)
        const commits = await streamGitLogCommits(targetDir);

        console.log(`Found ${commits.length} commits to process...`);

        let latestCommitSha = null;
        let latestTreeSha = null;
        const importedTrees = new Set();
        const visitedTrees = new Set();
        const stagedAst = [];
        let headFiles = [];
        let lastLeaseRenewAt = Date.now();

        for (let i = 0; i < commits.length; i++) {
            const { hash, parentHash, author, message } = commits[i];

            await renewStagingLease(snapshotId);
            lastLeaseRenewAt = Date.now();

            // Pin commit & check existence atomically under krusch_git_gc lock
            let existingCommit;
            const commitPinClient = await pool.connect();
            let rollbackErr = null;
            try {
                await commitPinClient.query('BEGIN');
                await commitPinClient.query(`SELECT pg_advisory_xact_lock(hashtext('krusch_git_gc'))`);
                const commitLeaseRes = await commitPinClient.query(
                    `SELECT 1 FROM repo_snapshots WHERE id = $1 AND status = 'staging' AND lease_expires_at > clock_timestamp() FOR UPDATE`,
                    [snapshotId]
                );
                if (!commitLeaseRes.rows.length) {
                    throw new Error(`Staging snapshot ${snapshotId} lease expired or lost`);
                }
                await commitPinClient.query(
                    `INSERT INTO repo_snapshot_staging_objects (snapshot_id, object_type, object_id)
                     VALUES ($1, 'commit', $2) ON CONFLICT DO NOTHING`,
                    [snapshotId, hash]
                );
                existingCommit = await commitPinClient.query(`SELECT id, tree_id FROM commits WHERE id = $1`, [hash]);
                await commitPinClient.query('COMMIT');
            } catch (pinErr) {
                try {
                    await commitPinClient.query('ROLLBACK');
                } catch (rbErr) {
                    rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
                    console.error(`[Import] Commit pin rollback failed for ${hash}: ${rollbackErr.message}`);
                }
                throw pinErr;
            } finally {
                commitPinClient.release(rollbackErr);
            }
            if (existingCommit.rows.length > 0) {
                const existingTreeId = existingCommit.rows[0].tree_id;
                await collectReachableTrees(existingTreeId, targetDir, importedTrees, visitedTrees);
                latestCommitSha = hash;
                latestTreeSha = existingTreeId;
                continue;
            }

            console.log(`[${i + 1}/${commits.length}] Importing commit: ${hash.substring(0, 7)} - ${message}`);

            // Get Tree Hash
            const { stdout: treeOut } = await execFilePromise('git', ['show', '-s', '--format=%T', hash], { cwd: targetDir });
            const treeHash = treeOut.trim();
            assertValidSha(treeHash, 'commit tree SHA');

            const isLastCommit = i === commits.length - 1;
            const commitFiles = isLastCommit ? [] : null;
            const tracker = {
                trees: importedTrees,
                files: commitFiles,
                snapshotId,
                stagedAst: isLastCommit ? stagedAst : null,
                extractAst: isLastCommit,
                lastLeaseRenewAt
            };
            await processTree(treeHash, repoId, targetDir, '', tracker);
            lastLeaseRenewAt = tracker.lastLeaseRenewAt;
            if (isLastCommit) {
                headFiles = commitFiles;
            }

            // Insert Commit
            await query(
                `INSERT INTO commits (id, repository_id, tree_id, parent_id, message, author) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
                [hash, repoId, treeHash, parentHash, message, author]
            );

            latestCommitSha = hash;
            latestTreeSha = treeHash;
        }

        // If HEAD commit already existed, collect its tree membership into headFiles/importedTrees
        if (latestCommitSha && latestTreeSha && headFiles.length === 0) {
            await processTree(latestTreeSha, repoId, targetDir, '', {
                trees: importedTrees,
                files: headFiles,
                snapshotId,
                stagedAst,
                extractAst: true,
                lastLeaseRenewAt
            });
        }

        // Publish repo_trees (all reachable commit trees), repo_files (HEAD only), and staged AST atomically
        const { stdout: branchOut } = await execFilePromise('git', ['branch', '--show-current'], { cwd: targetDir });
        const branchName = branchOut.trim() || 'main';

        const client = await pool.connect();
        let publishRollbackErr = null;
        try {
            await client.query('BEGIN');
            await client.query(`SELECT pg_advisory_xact_lock(hashtext('krusch_git_repo_publish'), $1)`, [repoId]);

            const leaseCheck = await client.query(
                `SELECT 1 FROM repo_snapshots WHERE id = $1 AND status = 'staging' AND lease_expires_at > clock_timestamp() FOR UPDATE`,
                [snapshotId]
            );
            if (!leaseCheck.rows.length) {
                throw new Error(`Staging snapshot ${snapshotId} lease expired before publish`);
            }

            const BATCH_SIZE = 100;
            const AST_BATCH = 50;
            const treeIds = [...importedTrees];
            for (let i = 0; i < treeIds.length; i += BATCH_SIZE) {
                const batch = treeIds.slice(i, i + BATCH_SIZE);
                const values = [];
                const params = [];
                let pIdx = 1;
                for (const tid of batch) {
                    values.push(`($${pIdx}, $${pIdx + 1}, $${pIdx + 2}, CURRENT_TIMESTAMP)`);
                    params.push(repoId, tid, snapshotId);
                    pIdx += 3;
                }
                await client.query(
                    `INSERT INTO repo_trees (repository_id, tree_id, snapshot_id, last_seen_at)
                     VALUES ${values.join(', ')}
                     ON CONFLICT (repository_id, tree_id) DO UPDATE SET
                         snapshot_id = EXCLUDED.snapshot_id,
                         last_seen_at = CURRENT_TIMESTAMP`,
                    params
                );
            }

            for (let i = 0; i < headFiles.length; i += BATCH_SIZE) {
                const batch = headFiles.slice(i, i + BATCH_SIZE);
                const values = [];
                const params = [];
                let pIdx = 1;
                for (const f of batch) {
                    values.push(`($${pIdx}, $${pIdx + 1}, $${pIdx + 2}, $${pIdx + 3}, $${pIdx + 4}, CURRENT_TIMESTAMP)`);
                    params.push(repoId, f.filePath, f.fileName, f.blobSha, snapshotId);
                    pIdx += 5;
                }
                await client.query(
                    `INSERT INTO repo_files (repository_id, file_path, file_name, blob_id, snapshot_id, last_seen_at)
                     VALUES ${values.join(', ')}
                     ON CONFLICT (repository_id, file_path) DO UPDATE SET
                         file_name = EXCLUDED.file_name,
                         blob_id = EXCLUDED.blob_id,
                         snapshot_id = EXCLUDED.snapshot_id,
                         last_seen_at = CURRENT_TIMESTAMP`,
                    params
                );
            }

            // Apply staged HEAD symbols & edges inside publish tx
            for (const entry of stagedAst) {
                const preservedMaps = await loadExistingSymbolEmbeddings(client, entry.repoId, entry.relPath);
                const spine = entry.symbolSpine ?? buildSymbolSpine(entry.syms);
                await client.query(`DELETE FROM code_symbols WHERE repository_id = $1 AND file_path = $2`, [entry.repoId, entry.relPath]);
                await client.query(`DELETE FROM code_symbol_edges WHERE repository_id = $1 AND source_path = $2`, [entry.repoId, entry.relPath]);
                await client.query(`UPDATE blobs SET symbol_spine = COALESCE(NULLIF($2, ''), symbol_spine) WHERE id = $1`, [entry.blobHash, spine || null]);
                if (entry.syms && entry.syms.length > 0) {
                    for (let i = 0; i < entry.syms.length; i += AST_BATCH) {
                        const batch = entry.syms.slice(i, i + AST_BATCH);
                        const values = [];
                        const params = [];
                        let pIdx = 1;
                        const rowEmbeddings = batch.map((sym) => {
                            const symHash = sym.symbol_hash || sym.symbolHash || computeSymbolHash(sym.content || sym.signature || sym.name);
                            const safeSymName = truncateSymbolName(sym.name);
                            return resolvePreservedSymbolEmbedding(entry.blobHash, sym, symHash, safeSymName, preservedMaps);
                        });
                        const hasAnyEmbedding = rowEmbeddings.some((e) => Boolean(e?.embedding));
                        if (hasAnyEmbedding) {
                            for (let sIdx = 0; sIdx < batch.length; sIdx++) {
                                const sym = batch[sIdx];
                                const symHash = sym.symbol_hash || sym.symbolHash || computeSymbolHash(sym.content || sym.signature || sym.name);
                                const safeSymName = truncateSymbolName(sym.name);
                                const preserved = rowEmbeddings[sIdx];
                                const vecStr = preserved?.embedding || null;
                                const symEmbedModel = vecStr ? preserved.embed_model : null;
                                values.push(`($${pIdx}, $${pIdx + 1}, $${pIdx + 2}, $${pIdx + 3}, $${pIdx + 4}, $${pIdx + 5}, $${pIdx + 6}, $${pIdx + 7}, $${pIdx + 8}, $${pIdx + 9}, $${pIdx + 10}::vector, $${pIdx + 11})`);
                                params.push(entry.blobHash, entry.repoId, entry.relPath, safeSymName, sym.type, sym.startLine, sym.endLine, sym.signature, sym.content, symHash, vecStr, symEmbedModel);
                                pIdx += 12;
                            }
                            await client.query(
                                `INSERT INTO code_symbols (blob_id, repository_id, file_path, symbol_name, symbol_type, start_line, end_line, signature, content, symbol_hash, embedding, embed_model)
                                 VALUES ${values.join(', ')}`,
                                params
                            );
                        } else {
                            for (const sym of batch) {
                                const symHash = sym.symbol_hash || sym.symbolHash || computeSymbolHash(sym.content || sym.signature || sym.name);
                                const safeSymName = truncateSymbolName(sym.name);
                                values.push(`($${pIdx}, $${pIdx + 1}, $${pIdx + 2}, $${pIdx + 3}, $${pIdx + 4}, $${pIdx + 5}, $${pIdx + 6}, $${pIdx + 7}, $${pIdx + 8}, $${pIdx + 9})`);
                                params.push(entry.blobHash, entry.repoId, entry.relPath, safeSymName, sym.type, sym.startLine, sym.endLine, sym.signature, sym.content, symHash);
                                pIdx += 10;
                            }
                            await client.query(
                                `INSERT INTO code_symbols (blob_id, repository_id, file_path, symbol_name, symbol_type, start_line, end_line, signature, content, symbol_hash)
                                 VALUES ${values.join(', ')}`,
                                params
                            );
                        }
                    }
                }
                if (entry.imps && entry.imps.length > 0) {
                    for (let i = 0; i < entry.imps.length; i += AST_BATCH) {
                        const batch = entry.imps.slice(i, i + AST_BATCH);
                        const values = [];
                        const params = [];
                        let pIdx = 1;
                        for (const imp of batch) {
                            values.push(`($${pIdx}, $${pIdx + 1}, $${pIdx + 2}, $${pIdx + 3}, $${pIdx + 4}, $${pIdx + 5})`);
                            params.push(entry.repoId, entry.blobHash, entry.relPath, imp.targetPath, imp.relation, imp.symbols);
                            pIdx += 6;
                        }
                        await client.query(
                            `INSERT INTO code_symbol_edges (repository_id, source_blob_id, source_path, target_path, relation, symbols)
                             VALUES ${values.join(', ')}`,
                            params
                        );
                    }
                }
            }

            const prunedRes = await client.query(
                `DELETE FROM repo_files WHERE repository_id = $1 AND snapshot_id IS DISTINCT FROM $2 RETURNING file_path`,
                [repoId, snapshotId]
            );
            await client.query(
                `DELETE FROM repo_trees WHERE repository_id = $1 AND snapshot_id IS DISTINCT FROM $2`,
                [repoId, snapshotId]
            );
            const deletedPaths = (prunedRes.rows || []).map((r) => r.file_path);
            if (deletedPaths.length > 0) {
                await client.query(
                    `DELETE FROM code_symbols WHERE repository_id = $1 AND file_path = ANY($2::text[])`,
                    [repoId, deletedPaths]
                );
                await client.query(
                    `DELETE FROM code_symbol_edges WHERE repository_id = $1 AND source_path = ANY($2::text[])`,
                    [repoId, deletedPaths]
                );
            }

            if (latestCommitSha) {
                await client.query(
                    `INSERT INTO branches (repository_id, name, commit_id)
                     VALUES ($1, $2, $3)
                     ON CONFLICT (repository_id, name) DO UPDATE SET commit_id = EXCLUDED.commit_id`,
                    [repoId, branchName, latestCommitSha]
                );
                if (branchName !== 'main') {
                    await client.query(
                        `INSERT INTO branches (repository_id, name, commit_id)
                         VALUES ($1, 'main', $2)
                         ON CONFLICT (repository_id, name) DO UPDATE SET commit_id = EXCLUDED.commit_id`,
                        [repoId, latestCommitSha]
                    );
                }
            }

            const pubRes = await client.query(
                `UPDATE repo_snapshots
                    SET status = 'published',
                        root_tree_id = $2,
                        commit_id = $3,
                        published_at = clock_timestamp()
                  WHERE id = $1
                    AND status = 'staging'
                    AND lease_expires_at > clock_timestamp()
                  RETURNING id`,
                [snapshotId, latestTreeSha, latestCommitSha]
            );
            if (!pubRes?.rows?.length) {
                throw new Error(`Staging snapshot ${snapshotId} lease expired before final publish`);
            }
            await client.query(`UPDATE repositories SET active_snapshot_id = $2 WHERE id = $1`, [repoId, snapshotId]);
            await client.query(`DELETE FROM repo_snapshot_staging_objects WHERE snapshot_id = $1`, [snapshotId]);
            await client.query('COMMIT');
            published = true;
        } catch (err) {
            try {
                await client.query('ROLLBACK');
            } catch (rbErr) {
                publishRollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
                console.error(`[Import] Publish rollback failed: ${publishRollbackErr.message}`);
            }
            throw err;
        } finally {
            client.release(publishRollbackErr || undefined);
        }
        if (latestCommitSha) {
            console.log(`✅ Import complete! Branch '${branchName}' updated to point to ${latestCommitSha.substring(0, 7)}`);
        }
    } catch (err) {
        if (!published) {
            try {
                await query(
                    `WITH aborted AS (
                        UPDATE repo_snapshots
                           SET status = 'aborted',
                               error_message = $2
                         WHERE id = $1 AND status = 'staging'
                        RETURNING id
                    )
                    DELETE FROM repo_snapshot_staging_objects
                     WHERE snapshot_id IN (SELECT id FROM aborted)`,
                    [snapshotId, String(err?.message || err).slice(0, 1000)]
                );
            } catch (abortErr) {
                console.error(`[Import] Failed marking snapshot ${snapshotId} aborted: ${abortErr.message}`);
            }
        }
        throw err;
    }

    await pool.end();
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
    main().catch(err => {
        console.error('Fatal Error:', err);
        process.exit(1);
    });
}
