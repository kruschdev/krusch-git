#!/usr/bin/env node

import { execFile } from 'child_process';
import util from 'util';
import path from 'path';
import { fileURLToPath } from 'url';
import { query, pool } from '../db/pool.js';
import { getEmbedding, getActiveEmbedModel, isEmbeddable, MAX_EMBED_CHARS } from '../lib/embedding.js';
import { computeSymbolHash } from '../lib/ast-chunker.js';
import { extractHybridSymbolsAndImports } from '../lib/treesitter-chunker.js';
import { isSensitiveRepoPath } from '../server/git-engine.js';

const execFilePromise = util.promisify(execFile);
const HEX_SHA_RE = /^[0-9a-f]{40}$/i;

function assertValidSha(sha, label = 'Git object SHA') {
    if (typeof sha !== 'string' || !HEX_SHA_RE.test(sha)) {
        throw new Error(`Invalid ${label}: ${sha}`);
    }
}

async function isGitRepo(targetDir) {
    try {
        await execFilePromise('git', ['rev-parse', '--is-inside-work-tree'], { cwd: targetDir });
        return true;
    } catch {
        return false;
    }
}

export async function populateSymbolsAndEdges(blobHash, repoId, name, parsedSymbols, parsedImports) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`DELETE FROM code_symbols WHERE repository_id = $1 AND file_path = $2`, [repoId, name]);
        await client.query(`DELETE FROM code_symbol_edges WHERE repository_id = $1 AND source_path = $2`, [repoId, name]);

        if (parsedSymbols && parsedSymbols.length > 0) {
            const BATCH_SIZE = 50;
            for (let i = 0; i < parsedSymbols.length; i += BATCH_SIZE) {
                const batch = parsedSymbols.slice(i, i + BATCH_SIZE);
                const values = [];
                const params = [];
                let pIdx = 1;
                for (const sym of batch) {
                    const symHash = sym.symbol_hash || sym.symbolHash || computeSymbolHash(sym.content || sym.signature || sym.name);
                    values.push(`($${pIdx}, $${pIdx+1}, $${pIdx+2}, $${pIdx+3}, $${pIdx+4}, $${pIdx+5}, $${pIdx+6}, $${pIdx+7}, $${pIdx+8}, $${pIdx+9})`);
                    params.push(blobHash, repoId, name, sym.name, sym.type, sym.startLine, sym.endLine, sym.signature, sym.content, symHash);
                    pIdx += 10;
                }
                await client.query(`
                    INSERT INTO code_symbols (blob_id, repository_id, file_path, symbol_name, symbol_type, start_line, end_line, signature, content, symbol_hash)
                    VALUES ${values.join(', ')}
                `, params);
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
        } catch (rollbackErr) {
            console.error(`[Import] Rollback failed for ${name}: ${rollbackErr.message}`);
        }
        throw err;
    } finally {
        client.release();
    }
}

async function processBlob(blobHash, relPath, repoId, targetDir) {
    assertValidSha(blobHash, 'blob SHA');
    if (isSensitiveRepoPath(relPath)) {
        console.log(`[Import] Skipping sensitive path: ${relPath}`);
        return;
    }
    const ext = path.extname(relPath).toLowerCase();
    const existing = await query(`SELECT id FROM blobs WHERE id = $1`, [blobHash]);
    if (existing.rows.length > 0) {
        await query(`UPDATE blobs SET last_seen_at = CURRENT_TIMESTAMP WHERE id = $1`, [blobHash]);
        // Retry/populate path-specific symbols & edges if either symbols or edges are absent for this (repo, path)
        if (isEmbeddable(ext)) {
            const symExists = await query(
                `SELECT 1 FROM code_symbols WHERE repository_id = $1 AND file_path = $2 LIMIT 1`,
                [repoId, relPath]
            );
            const edgeExists = await query(
                `SELECT 1 FROM code_symbol_edges WHERE repository_id = $1 AND source_path = $2 LIMIT 1`,
                [repoId, relPath]
            );
            if (symExists.rows.length === 0 || edgeExists.rows.length === 0) {
                const { stdout } = await execFilePromise('git', ['cat-file', '-p', blobHash], {
                    cwd: targetDir,
                    encoding: 'buffer',
                    maxBuffer: 1024 * 1024 * 50
                });
                const text = stdout.toString('utf-8');
                const extracted = extractHybridSymbolsAndImports(text, relPath);
                const syms = extracted.symbols || [];
                const imps = extracted.imports || [];
                const missingSyms = symExists.rows.length === 0 && syms.length > 0;
                const missingEdges = edgeExists.rows.length === 0 && imps.length > 0;
                if (missingSyms || missingEdges) {
                    await populateSymbolsAndEdges(blobHash, repoId, relPath, syms, imps);
                }
            }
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

        try {
            const extracted = extractHybridSymbolsAndImports(text, relPath);
            parsedSymbols = extracted.symbols || [];
            parsedImports = extracted.imports || [];
        } catch (err) {
            console.warn(`[AST] Symbol extraction skipped for ${relPath} (${blobHash.substring(0, 7)}): ${err.message}`);
        }
    }

    const fileName = path.basename(relPath);
    if (embeddingStr) {
        // Never overwrite an existing winning embedding's embed_model without also updating the vector
        await query(
            `INSERT INTO blobs (id, repository_id, content, size, embedding, embed_model, file_name, file_path, storage_mode)
             VALUES ($1, $2, $3, $4, $5::vector, $6, $7, $8, 'direct')
             ON CONFLICT (id) DO UPDATE SET last_seen_at = CURRENT_TIMESTAMP`,
            [blobHash, repoId, stdout, stdout.length, embeddingStr, activeModel, fileName, relPath]
        );
    } else {
        await query(
            `INSERT INTO blobs (id, repository_id, content, size, file_name, file_path, storage_mode)
             VALUES ($1, $2, $3, $4, $5, $6, 'direct')
             ON CONFLICT (id) DO UPDATE SET last_seen_at = CURRENT_TIMESTAMP`,
            [blobHash, repoId, stdout, stdout.length, fileName, relPath]
        );
    }

    if (isEmbeddable(ext)) {
        await populateSymbolsAndEdges(blobHash, repoId, relPath, parsedSymbols, parsedImports);
    }
}

async function processTree(treeHash, repoId, targetDir, prefix = '', tracker = null) {
    assertValidSha(treeHash, 'tree SHA');
    if (tracker) {
        tracker.trees.add(treeHash);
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
            await processBlob(objectId, fullRelPath, repoId, targetDir);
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
    const targetDir = process.argv[2] ? path.resolve(process.argv[2]) : process.cwd();
    
    if (!(await isGitRepo(targetDir))) {
        console.error(`Error: Directory is not a valid git repository: ${targetDir}`);
        process.exit(1);
    }

    const repoName = path.basename(targetDir);
    console.log(`Starting GitHub Import for: ${repoName}`);

    // Get or Create Repo
    let repoId;
    const res = await query(`SELECT id FROM repositories WHERE name = $1`, [repoName]);
    if (res.rows.length > 0) {
        repoId = res.rows[0].id;
    } else {
        const inserted = await query(`INSERT INTO repositories (name, description) VALUES ($1, $2) RETURNING id`, [repoName, `Imported from git repository`]);
        repoId = inserted.rows[0].id;
    }

    // Fetch Commits
    // Format: Hash|ParentHash|AuthorName|CommitMessage
    const { stdout: logOut } = await execFilePromise('git', ['log', '--reverse', '--format=%H|%P|%an|%s'], { cwd: targetDir });
    const commits = logOut.trim().split('\n').filter(l => l.length > 0);

    console.log(`Found ${commits.length} commits to process...`);

    let latestCommitSha = null;
    let latestTreeSha = null;
    const importedTrees = new Set();
    let headFiles = [];

    for (let i = 0; i < commits.length; i++) {
        const line = commits[i];
        const parts = line.split('|');
        const hash = parts[0];
        assertValidSha(hash, 'commit SHA');
        // Git log parent hashes are space separated. Take the first one for simplicity.
        const parentHash = parts[1] ? parts[1].split(' ')[0] : null;
        if (parentHash) assertValidSha(parentHash, 'parent commit SHA');
        const author = parts[2] || 'Unknown';
        const message = parts.slice(3).join('|') || 'No message';

        const existingCommit = await query(`SELECT id, tree_id FROM commits WHERE id = $1`, [hash]);
        if (existingCommit.rows.length > 0) {
            latestCommitSha = hash;
            latestTreeSha = existingCommit.rows[0].tree_id;
            continue;
        }

        console.log(`[${i + 1}/${commits.length}] Importing commit: ${hash.substring(0, 7)} - ${message}`);

        // Get Tree Hash
        const { stdout: treeOut } = await execFilePromise('git', ['show', '-s', '--format=%T', hash], { cwd: targetDir });
        const treeHash = treeOut.trim();
        assertValidSha(treeHash, 'commit tree SHA');

        const isLastCommit = i === commits.length - 1;
        const commitFiles = isLastCommit ? [] : null;
        await processTree(treeHash, repoId, targetDir, '', { trees: importedTrees, files: commitFiles });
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
        await processTree(latestTreeSha, repoId, targetDir, '', { trees: importedTrees, files: headFiles });
    }

    // Publish repo_trees (all imported trees) and repo_files (HEAD only) atomically
    if (latestCommitSha) {
        const { stdout: branchOut } = await execFilePromise('git', ['branch', '--show-current'], { cwd: targetDir });
        const branchName = branchOut.trim() || 'main';

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query(`SELECT pg_advisory_xact_lock(hashtext('krusch_git_repo_publish'), $1)`, [repoId]);

            const snapRes = await client.query(
                `INSERT INTO repo_snapshots (repository_id, status, root_tree_id, commit_id, published_at)
                 VALUES ($1, 'published', $2, $3, CURRENT_TIMESTAMP)
                 RETURNING id`,
                [repoId, latestTreeSha, latestCommitSha]
            );
            const snapshotId = snapRes.rows[0].id;

            const BATCH_SIZE = 100;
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

            await client.query(
                `DELETE FROM repo_files WHERE repository_id = $1 AND snapshot_id IS DISTINCT FROM $2`,
                [repoId, snapshotId]
            );

            const branchRes = await client.query(`SELECT id FROM branches WHERE repository_id = $1 AND name = $2`, [repoId, branchName]);
            if (branchRes.rows.length > 0) {
                await client.query(`UPDATE branches SET commit_id = $1 WHERE repository_id = $2 AND name = $3`, [latestCommitSha, repoId, branchName]);
            } else {
                await client.query(`INSERT INTO branches (repository_id, name, commit_id) VALUES ($1, $2, $3)`, [repoId, branchName, latestCommitSha]);
            }

            await client.query(`UPDATE repositories SET active_snapshot_id = $2 WHERE id = $1`, [repoId, snapshotId]);
            await client.query('COMMIT');
        } catch (err) {
            try {
                await client.query('ROLLBACK');
            } catch (rbErr) {
                console.error(`[Import] Publish rollback failed: ${rbErr.message}`);
            }
            throw err;
        } finally {
            client.release();
        }
        console.log(`✅ Import complete! Branch '${branchName}' updated to point to ${latestCommitSha.substring(0, 7)}`);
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
