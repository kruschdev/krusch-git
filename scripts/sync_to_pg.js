#!/usr/bin/env node

import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { query, pool } from '../db/pool.js';
import { hashContent } from '../server/git-engine.js';
import {
    getEmbedding,
    getEmbeddingsBatch,
    getChunkedCentroidEmbedding,
    canonicalizeEmbedModel,
    getActiveEmbedModel,
    formatChunkHeader,
    isEmbeddable,
    MAX_EMBED_CHARS,
    ollamaQueue,
    PRIORITY
} from '../lib/embedding.js';
import { extractSymbolsAndImports, extractCompactSymbolTokens, computeSymbolHash } from '../lib/ast-chunker.js';
import { initKruschGitTreeSitter, extractHybridSymbolsAndImports } from '../lib/treesitter-chunker.js';
import { resolveSummaryModel, resolveSystemOneConfig, extractCodeWindow, verifyTagCandidateWithSystemOne } from '../config/ollama.js';
import { isHydraGitEnabled, syncFileAstToHydraDb, formatHydraCodeDocId } from '../lib/hydradb-bridge.js';

const VALID_REPO_NAME_RE = /^[a-zA-Z0-9._-]+$/;

export function validateRepoName(rawName, source = 'repoName') {
    const trimmed = String(rawName ?? '').trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || !VALID_REPO_NAME_RE.test(trimmed)) {
        throw new Error(`Invalid ${source} value "${trimmed}": must match /^[a-zA-Z0-9._-]+$/ and not be "." or ".."`);
    }
    return trimmed;
}

export function parseSyncToPgArgs(argv = process.argv.slice(2), env = process.env) {
    if (argv.includes('--help') || argv.includes('-h')) {
        return { help: true, rawDir: null, repoName: null };
    }
    let rawDir = null;
    let repoNameOverride = null;
    let sawRepoNameFlag = false;

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--repo-name') {
            sawRepoNameFlag = true;
            const nextVal = argv[i + 1];
            if (nextVal === undefined) {
                throw new Error('Invalid --repo-name value "": must match /^[a-zA-Z0-9._-]+$/ and not be "." or ".."');
            }
            repoNameOverride = validateRepoName(nextVal, '--repo-name');
            i++;
        } else if (arg.startsWith('--repo-name=')) {
            sawRepoNameFlag = true;
            repoNameOverride = validateRepoName(arg.slice('--repo-name='.length), '--repo-name');
        } else if (rawDir === null) {
            rawDir = arg;
        }
    }

    if (!sawRepoNameFlag && env?.REPO_NAME !== undefined && String(env.REPO_NAME) !== '') {
        repoNameOverride = validateRepoName(env.REPO_NAME, 'REPO_NAME');
    }

    return { help: false, rawDir, repoName: repoNameOverride };
}

const EXCLUDED_DIRS = new Set(['.git', 'node_modules', 'dist', 'dist-ext', 'build', '__pycache__', '.ruff_cache', '.mypy_cache', 'data', 'tmp', '.gemini', '.credentials', '.secrets', '.venv', 'venv', 'bench_venv', 'mcp_env', '.vscode', 'nodes', 'sandbox', 'logs', 'sandbox-audits', 'scratch', 'mnt', '.agent', '.turbo', '.next', 'out', '.nyc_output', '.source', 'public', 'r', 'kaggle_games_our']);

/** Max file size for non-embeddable files (skip large binaries like .zip entirely) */
const MAX_BINARY_SIZE = 100 * 1024; // 100KB
/** Max file size for embeddable text files (skip massive minified bundles) */
const MAX_EMBEDDABLE_SIZE = 500 * 1024; // 500KB

function truncateSymbolName(name) {
    return Array.from(String(name || '')).slice(0, 255).join('');
}

export function createSyncProgress() {
    return { processed: 0, total: 0, embedded: 0, skipped: 0, symbols: 0, edges: 0 };
}

/**
 * Build a deduplicated space-joined AST symbol spine (plus route path/signature tokens)
 * capped at `maxChars` characters for `blobs.symbol_spine` lexical indexing.
 */
export function buildSymbolSpine(symbols = [], maxChars = 4000) {
    if (!Array.isArray(symbols) || symbols.length === 0 || !(maxChars > 0)) {
        return '';
    }
    const seen = new Set();
    const parts = [];
    const addPart = (raw) => {
        const cleaned = String(raw || '').replace(/\s+/g, ' ').trim();
        if (!cleaned || seen.has(cleaned)) return;
        seen.add(cleaned);
        parts.push(cleaned);
    };

    for (const sym of symbols) {
        if (!sym || typeof sym !== 'object') continue;
        const name = String(sym.name || sym.symbol_name || '').trim();
        const type = String(sym.type || sym.symbol_type || '').trim();
        if (name) {
            addPart(name);
        }
        if (type === 'route') {
            const routeSource = [name, sym.signature, sym.path]
                .filter(Boolean)
                .join(' ');
            const routeTokens = routeSource.split(/[\s/,:{}()'"`[\]@?=&#*+!~<>|\\]+/);
            for (const tok of routeTokens) {
                if (tok && tok.length >= 2 && tok !== 'def' && tok !== 'async' && tok !== 'function') {
                    addPart(tok);
                }
            }
        }
    }

    const joined = parts.join(' ');
    return joined.length > maxChars ? joined.slice(0, maxChars) : joined;
}


export async function generateInlineSummary(text, fileName, options = {}) {
    const defaultSummary = text.substring(0, 500);
    if (process.env.SKIP_LLM_SUMMARY === 'true' && !options.force) {
        return defaultSummary;
    }
    if (text.length < 50) return defaultSummary; // Too short for LLM
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const timeoutMs = options.timeoutMs ?? 15000;
    const sysOne = resolveSystemOneConfig();
    const shouldVerify = options.verifySystemOne === true || (options.verifySystemOne !== false && sysOne.mode === 'strict');
    try {
        const prompt = `Provide a concise 1-line summary of what this code does. Respond ONLY with the summary.\n\nFile: ${fileName}\n\nCode:\n${extractCodeWindow(text, 2500)}`;
        const targetModel = options.model || resolveSummaryModel();

        const makeRequest = async (host) => {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), timeoutMs);
            try {
                const response = await fetchImpl(`${host}/api/generate`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        model: targetModel,
                        prompt,
                        stream: false,
                        think: false,
                        keep_alive: -1,
                        options: { num_ctx: 16384, temperature: 0.1, num_predict: 100 }
                    }),
                    signal: controller.signal
                });
                if (response.ok) {
                    const data = await response.json();
                    const summaryText = typeof data?.response === 'string' ? data.response.trim() : '';
                    if (summaryText && summaryText.length > 5) {
                        const candidate = summaryText.substring(0, 500); // safety truncation
                        if (shouldVerify) {
                            const verification = await verifyTagCandidateWithSystemOne({
                                content: text,
                                fileName,
                                summary: candidate,
                                tags: [],
                                endpoint: options.systemOneEndpoint || sysOne.endpoint,
                                model: options.systemOneModel || sysOne.model,
                                minApproveProb: options.minApproveProb ?? sysOne.minApproveProb,
                                minGroundedProb: options.minGroundedProb ?? sysOne.minGroundedProb,
                                timeoutMs: options.verifierTimeoutMs ?? timeoutMs,
                                fetchImpl
                            });
                            if (!verification.approved) {
                                console.warn(`[Summary] System-1 denied summary for ${fileName}: reason=${verification.reason} approve=${verification.approveProb.toFixed(2)} grounded=${verification.groundedProb.toFixed(2)}`);
                                return defaultSummary;
                            }
                        }
                        return candidate;
                    }
                    return defaultSummary;
                }
                if (response.status >= 500) {
                    console.warn(`[Summary] HTTP ${response.status} from ${host} for ${fileName}, escalating for retry/cooldown.`);
                    throw new Error(`Ollama summary HTTP ${response.status} from ${host}`);
                }
                console.warn(`[Summary] Non-OK HTTP ${response.status} from ${host} for ${fileName}, falling back to default summary.`);
                return defaultSummary;
            } catch (err) {
                console.warn(`[Summary] Request to ${host} failed for ${fileName}: ${err.message}`);
                throw err;
            } finally {
                clearTimeout(timeout);
            }
        };

        const rawExplicitHost = options.host || process.env.OLLAMA_SUMMARY_HOST;
        const explicitHost = typeof rawExplicitHost === 'string' && rawExplicitHost.trim()
            ? rawExplicitHost.trim().replace(/\/+$/, '')
            : null;
        if (explicitHost) {
            return await makeRequest(explicitHost);
        } else {
            return await ollamaQueue.enqueue(async (endpoint) => {
                return await makeRequest(endpoint);
            }, PRIORITY.LOW);
        }
    } catch (e) {
        console.error(`[Summary] Failed for ${fileName}, falling back to substring. Error: ${e.message}`);
        return defaultSummary;
    }
}

/**
 * Load existing non-null symbol embeddings for `(repository_id, file_path)` before replacing
 * AST rows so ordinary re-syncs preserve verified embeddings.
 */
export async function loadExistingSymbolEmbeddings(client, repoId, filePath) {
    const byHash = new Map();
    const byHashCount = new Map();
    const byIdentity = new Map();
    const res = await client.query(
        `SELECT blob_id, symbol_hash, symbol_name, symbol_type, start_line, embedding::text AS embedding, embed_model
           FROM code_symbols
          WHERE repository_id = $1
            AND file_path = $2`,
        [repoId, filePath]
    );
    for (const row of (res?.rows || [])) {
        if (!row) continue;
        const hashKey = row.symbol_hash ? `${row.blob_id}\0${row.symbol_hash}` : null;
        let nextCount = 0;
        if (hashKey) {
            nextCount = (byHashCount.get(hashKey) || 0) + 1;
            byHashCount.set(hashKey, nextCount);
            if (nextCount > 1) {
                byHash.delete(hashKey);
            }
        }
        if (row.embedding == null || row.embedding === '') continue;
        const entry = { embedding: row.embedding, embed_model: row.embed_model ?? null };
        if (hashKey && nextCount === 1) {
            byHash.set(hashKey, entry);
        }
        byIdentity.set(`${row.blob_id}\0${row.symbol_name}\0${row.symbol_type}\0${row.start_line}`, entry);
    }
    return { byHash, byHashCount, byIdentity };
}

export function resolvePreservedSymbolEmbedding(sha, sym, symHash, safeSymName, preservedMaps) {
    if (!preservedMaps) return null;
    const identityKey = `${sha}\0${safeSymName}\0${sym.type}\0${sym.startLine}`;
    const identityHit = preservedMaps.byIdentity?.get(identityKey);
    if (identityHit) return identityHit;
    if (symHash) {
        const hashKey = `${sha}\0${symHash}`;
        if ((preservedMaps.byHashCount?.get(hashKey) ?? 1) === 1) {
            const hit = preservedMaps.byHash?.get(hashKey);
            if (hit) return hit;
        }
    }
    return null;
}

/**
 * Protect populated legacy repos (active_snapshot_id IS NULL, no repo_snapshots yet,
 * and pre-existing blobs with file_path IS NOT NULL) by seeding a baseline published
 * snapshot BEFORE the first staging snapshot is created.
 * Brand-new empty repos stay active_snapshot_id IS NULL until their first publish succeeds.
 */
export async function seedLegacyBaselineSnapshotIfNeeded(poolImpl, repoId, { client: providedClient = null } = {}) {
    const ownsClient = !providedClient;
    const client = providedClient || await poolImpl.connect();
    let rollbackErr = null;
    try {
        if (ownsClient) {
            await client.query('BEGIN');
            await client.query(`SELECT pg_advisory_xact_lock(hashtext('krusch_git_repo_publish'), $1)`, [repoId]);
        }

        const repoCheck = await client.query(
            `SELECT id FROM repositories WHERE id = $1 AND active_snapshot_id IS NULL FOR UPDATE`,
            [repoId]
        );
        if (!repoCheck?.rows?.length) {
            if (ownsClient) await client.query('COMMIT');
            return null;
        }

        const existingSnap = await client.query(
            `SELECT 1 FROM repo_snapshots WHERE repository_id = $1 LIMIT 1`,
            [repoId]
        );
        if (existingSnap?.rows?.length) {
            if (ownsClient) await client.query('COMMIT');
            return null;
        }

        const legacyBlob = await client.query(
            `SELECT 1 FROM blobs WHERE repository_id = $1 AND file_path IS NOT NULL LIMIT 1`,
            [repoId]
        );
        if (!legacyBlob?.rows?.length) {
            if (ownsClient) await client.query('COMMIT');
            return null;
        }

        const branchSnapRes = await client.query(
            `INSERT INTO repo_snapshots (repository_id, status, root_tree_id, commit_id, published_at)
             SELECT $1, 'published', c.tree_id, c.id, CURRENT_TIMESTAMP
               FROM branches br
               JOIN commits c ON c.id = br.commit_id
              WHERE br.repository_id = $1 AND br.name = 'main'
              LIMIT 1
             RETURNING id`,
            [repoId]
        );
        let baselineSnapshotId = branchSnapRes?.rows?.[0]?.id ?? null;
        if (baselineSnapshotId == null) {
            const fallbackSnapRes = await client.query(
                `INSERT INTO repo_snapshots (repository_id, status, published_at)
                 VALUES ($1, 'published', CURRENT_TIMESTAMP)
                 RETURNING id`,
                [repoId]
            );
            baselineSnapshotId = fallbackSnapRes?.rows?.[0]?.id;
        }

        await client.query(
            `INSERT INTO repo_files (repository_id, file_path, file_name, blob_id, snapshot_id, last_seen_at)
             SELECT DISTINCT ON (b.repository_id, b.file_path)
                    b.repository_id,
                    b.file_path,
                    COALESCE(b.file_name, b.id),
                    b.id,
                    $2,
                    COALESCE(b.last_seen_at, b.created_at, CURRENT_TIMESTAMP)
               FROM blobs b
              WHERE b.repository_id = $1
                AND b.file_path IS NOT NULL
              ORDER BY b.repository_id, b.file_path,
                       COALESCE(b.last_seen_at, b.created_at) DESC NULLS LAST,
                       b.id DESC
             ON CONFLICT (repository_id, file_path) DO NOTHING`,
            [repoId, baselineSnapshotId]
        );

        await client.query(
            `INSERT INTO repo_trees (repository_id, tree_id, snapshot_id, last_seen_at)
             SELECT DISTINCT t.repository_id, t.id, $2, COALESCE(t.created_at, CURRENT_TIMESTAMP)
               FROM trees t
              WHERE t.repository_id = $1
             ON CONFLICT (repository_id, tree_id) DO NOTHING`,
            [repoId, baselineSnapshotId]
        );

        await client.query(
            `UPDATE repo_files SET snapshot_id = $2 WHERE repository_id = $1 AND snapshot_id IS NULL`,
            [repoId, baselineSnapshotId]
        );
        await client.query(
            `UPDATE repo_trees SET snapshot_id = $2 WHERE repository_id = $1 AND snapshot_id IS NULL`,
            [repoId, baselineSnapshotId]
        );
        await client.query(
            `UPDATE repositories SET active_snapshot_id = $2 WHERE id = $1`,
            [repoId, baselineSnapshotId]
        );

        if (ownsClient) await client.query('COMMIT');
        return baselineSnapshotId;
    } catch (err) {
        if (ownsClient) {
            try {
                await client.query('ROLLBACK');
            } catch (rbErr) {
                rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
                console.error(`[sync_to_pg] Legacy baseline snapshot rollback failed for repo ${repoId}: ${rollbackErr.message}`);
            }
        }
        throw err;
    } finally {
        if (ownsClient) {
            client.release(rollbackErr || undefined);
        }
    }
}

/**
 * Extract AST symbols and import edges for a blob and persist them transactionally.
 * Error-handling policy (BUG-01 / DOC-01):
 * - On any extraction or SQL failure, the active client transaction is rolled back (`ROLLBACK`)
 *   so partial symbol/edge state is never committed.
 * - The error is logged via `console.error` and re-thrown to the caller so snapshot failures
 *   are surfaced rather than silently swallowed.
 */
export async function populateSymbolsAndEdges(sha, repoId, buffer, relativePath, ext, options = {}) {
    if (!isEmbeddable(ext)) return;
    const activePool = options.poolImpl || pool;
    const extractFn = options.extractFn || extractHybridSymbolsAndImports || extractSymbolsAndImports;
    const embedBatchFn = options.embedBatchFn || getEmbeddingsBatch;
    const progress = options.progress || createSyncProgress();
    const shouldEmbedSymbols = options.embedSymbols === true || process.env.EMBED_CODE_SYMBOLS === 'true';
    const activeModel = shouldEmbedSymbols ? canonicalizeEmbedModel(options.embedModel || getActiveEmbedModel()) : null;
    const text = buffer.toString('utf-8');
    const BATCH_SIZE = 50;

    // When embedding symbols over HTTP, extract & embed BEFORE opening a PG transaction/client lock
    let preExtracted = null;
    const precomputedVectors = [];
    if (shouldEmbedSymbols) {
        preExtracted = extractFn(text, relativePath);
        if (preExtracted.symbols && preExtracted.symbols.length > 0) {
            for (let i = 0; i < preExtracted.symbols.length; i += BATCH_SIZE) {
                const batch = preExtracted.symbols.slice(i, i + BATCH_SIZE);
                const symbolInputs = batch.map(
                    (sym) => `${relativePath} :: ${sym.type} ${sym.name}\n${sym.signature || ''}\n${(sym.content || '').slice(0, 950)}`
                );
                precomputedVectors.push(await embedBatchFn(symbolInputs, PRIORITY.LOW, { model: activeModel }));
            }
        }
    }

    // When stageOnly is enabled (e.g. snapshotDirectory), defer all DB mutations until atomic publish tx
    if (options.stageOnly === true && Array.isArray(options.stagedAst)) {
        const { symbols, imports } = preExtracted || extractFn(text, relativePath);
        const symbolSpine = buildSymbolSpine(symbols);
        const usePointerTokens = process.env.SYMBOL_STORAGE_MODE !== 'full';
        options.stagedAst.push({
            sha,
            repoId,
            relativePath,
            symbolSpine,
            symbols: symbols || [],
            imports: imports || [],
            precomputedVectors,
            shouldEmbedSymbols,
            activeModel,
            usePointerTokens,
            repoName: options.repoName || repoId,
            summary: options.summary || '',
            hydraClient: options.hydraClient || null
        });
        return;
    }

    const client = await activePool.connect();
    let rollbackErr = null;
    try {
        await client.query('BEGIN');
        const { symbols, imports } = preExtracted || extractFn(text, relativePath);
        const symbolSpine = buildSymbolSpine(symbols);
        const preservedMaps = await loadExistingSymbolEmbeddings(client, repoId, relativePath);
        // Always purge stale symbols & edges scoped strictly to (repository_id, file_path)
        // so identical-content sibling files sharing a SHA never wipe each other.
        await client.query(`DELETE FROM code_symbols WHERE repository_id = $1 AND file_path = $2`, [repoId, relativePath]);
        await client.query(`DELETE FROM code_symbol_edges WHERE repository_id = $1 AND source_path = $2`, [repoId, relativePath]);
        await client.query(`UPDATE blobs SET symbol_spine = COALESCE(NULLIF($2, ''), symbol_spine) WHERE id = $1`, [sha, symbolSpine || null]);

        if (symbols && symbols.length > 0) {
            const usePointerTokens = process.env.SYMBOL_STORAGE_MODE !== 'full';
            let batchIdx = 0;
            for (let i = 0; i < symbols.length; i += BATCH_SIZE) {
                const batch = symbols.slice(i, i + BATCH_SIZE);
                const values = [];
                const params = [];
                let pIdx = 1;

                const symbolVectors = shouldEmbedSymbols ? (precomputedVectors[batchIdx++] || []) : [];
                let hasAnyEmbedding = shouldEmbedSymbols;
                const rowEmbeddings = [];
                if (!hasAnyEmbedding) {
                    for (let sIdx = 0; sIdx < batch.length; sIdx++) {
                        const sym = batch[sIdx];
                        const symHash = sym.symbol_hash || sym.symbolHash || computeSymbolHash(sym.content || sym.signature || sym.name);
                        const safeSymName = String(sym.name || '').slice(0, 255);
                        const preserved = resolvePreservedSymbolEmbedding(sha, sym, symHash, safeSymName, preservedMaps);
                        rowEmbeddings.push(preserved);
                        if (preserved?.embedding) hasAnyEmbedding = true;
                    }
                }

                if (hasAnyEmbedding) {
                    for (let sIdx = 0; sIdx < batch.length; sIdx++) {
                        const sym = batch[sIdx];
                        const storedContent = usePointerTokens
                            ? `[POINTER_TOKENS]\n${extractCompactSymbolTokens(sym.content, sym.signature)}`
                            : sym.content;
                        const symHash = sym.symbol_hash || sym.symbolHash || computeSymbolHash(sym.content || sym.signature || sym.name);
                        const safeSymName = String(sym.name || '').slice(0, 255);
                        const vec = shouldEmbedSymbols ? symbolVectors?.[sIdx] : null;
                        let vecStr = Array.isArray(vec) && vec.length > 0 ? `[${vec.join(',')}]` : null;
                        let symEmbedModel = vecStr ? activeModel : null;
                        if (!vecStr) {
                            const preserved = shouldEmbedSymbols
                                ? resolvePreservedSymbolEmbedding(sha, sym, symHash, safeSymName, preservedMaps)
                                : rowEmbeddings[sIdx];
                            if (preserved?.embedding) {
                                vecStr = preserved.embedding;
                                symEmbedModel = preserved.embed_model;
                            }
                        }
                        values.push(`($${pIdx}, $${pIdx+1}, $${pIdx+2}, $${pIdx+3}, $${pIdx+4}, $${pIdx+5}, $${pIdx+6}, $${pIdx+7}, $${pIdx+8}, $${pIdx+9}, $${pIdx+10}::vector, $${pIdx+11})`);
                        params.push(sha, repoId, relativePath, safeSymName, sym.type, sym.startLine, sym.endLine, sym.signature, storedContent, symHash, vecStr, symEmbedModel);
                        pIdx += 12;
                    }
                    await client.query(`
                        INSERT INTO code_symbols (blob_id, repository_id, file_path, symbol_name, symbol_type, start_line, end_line, signature, content, symbol_hash, embedding, embed_model)
                        VALUES ${values.join(', ')}
                    `, params);
                } else {
                    for (const sym of batch) {
                        const storedContent = usePointerTokens
                            ? `[POINTER_TOKENS]\n${extractCompactSymbolTokens(sym.content, sym.signature)}`
                            : sym.content;
                        const symHash = sym.symbol_hash || sym.symbolHash || computeSymbolHash(sym.content || sym.signature || sym.name);
                        const safeSymName = String(sym.name || '').slice(0, 255);
                        values.push(`($${pIdx}, $${pIdx+1}, $${pIdx+2}, $${pIdx+3}, $${pIdx+4}, $${pIdx+5}, $${pIdx+6}, $${pIdx+7}, $${pIdx+8}, $${pIdx+9})`);
                        params.push(sha, repoId, relativePath, safeSymName, sym.type, sym.startLine, sym.endLine, sym.signature, storedContent, symHash);
                        pIdx += 10;
                    }
                    await client.query(`
                        INSERT INTO code_symbols (blob_id, repository_id, file_path, symbol_name, symbol_type, start_line, end_line, signature, content, symbol_hash)
                        VALUES ${values.join(', ')}
                    `, params);
                }
            }
        }

        if (imports && imports.length > 0) {
            const BATCH_SIZE = 50;
            for (let i = 0; i < imports.length; i += BATCH_SIZE) {
                const batch = imports.slice(i, i + BATCH_SIZE);
                const values = [];
                const params = [];
                let pIdx = 1;
                for (const imp of batch) {
                    values.push(`($${pIdx}, $${pIdx+1}, $${pIdx+2}, $${pIdx+3}, $${pIdx+4}, $${pIdx+5})`);
                    params.push(repoId, sha, relativePath, imp.targetPath, imp.relation, imp.symbols);
                    pIdx += 6;
                }
                await client.query(`
                    INSERT INTO code_symbol_edges (repository_id, source_blob_id, source_path, target_path, relation, symbols)
                    VALUES ${values.join(', ')}
                `, params);
            }
        }

        await client.query('COMMIT');
        progress.symbols += symbols ? symbols.length : 0;
        progress.edges += imports ? imports.length : 0;

        if (isHydraGitEnabled({ hydraClient: options.hydraClient, requireSyncFlag: !options.hydraClient })) {
            try {
                await syncFileAstToHydraDb({
                    repoName: options.repoName || repoId,
                    relativePath,
                    sha,
                    summary: options.summary || '',
                    symbolSpine,
                    symbols,
                    imports,
                    hydraClient: options.hydraClient || null,
                    knownDocIds: options.knownDocIds || null
                });
            } catch (hydraErr) {
                console.warn(`[HydraDB] Non-fatal AST sync warning for ${relativePath}: ${hydraErr.message}`);
            }
        }
    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch (rbErr) {
            rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
            console.error(`[Symbols] Rollback failed for ${relativePath}: ${rollbackErr.message}`);
        }
        console.error(`[Symbols] Failed extracting symbols for ${relativePath}: ${err.message}`);
        throw err;
    } finally {
        client.release(rollbackErr || undefined);
    }
}

export async function insertBlob(repoId, buffer, filePath, rootDir, progress = createSyncProgress(), repoName = null, options = {}) {
    if (!Buffer.isBuffer(buffer) || !filePath || typeof filePath !== 'string' || filePath.includes('\0')) {
        throw new Error(`Invalid buffer or filePath passed to insertBlob: ${String(filePath)}`);
    }
    const queryFn = options.queryFn || query;
    const embedCentroidFn = options.embedCentroidFn || getChunkedCentroidEmbedding;
    const sha = hashContent(buffer);
    const ext = path.extname(filePath).toLowerCase();
    const fileName = path.basename(filePath);
    const relativePath = path.relative(rootDir, filePath);
    const activeModel = canonicalizeEmbedModel(options.embedModel || getActiveEmbedModel());
    const resolvedRepoName = repoName || path.basename(path.resolve(String(rootDir || '')));
    
    const useInlineStorage = (options.storageMode || process.env.STORAGE_MODE) === 'inline';
    const storageMode = useInlineStorage ? 'inline' : 'pointer';
    // Helper: renew staging lease conditionally; throws if expired/aborted
    const activePool = options.poolImpl || pool;
    let existing;
    if (options.snapshotId) {
        const pinClient = await activePool.connect();
        let rollbackErr = null;
        try {
            await pinClient.query('BEGIN');
            await pinClient.query(`SELECT pg_advisory_xact_lock(hashtext('krusch_git_gc'))`);
            const leaseRes = await pinClient.query(
                `SELECT 1 FROM repo_snapshots WHERE id = $1 AND status = 'staging' AND lease_expires_at > clock_timestamp() FOR UPDATE`,
                [options.snapshotId]
            );
            if (!leaseRes.rows.length) {
                throw new Error(`Staging snapshot ${options.snapshotId} lease expired or lost`);
            }
            await pinClient.query(
                `INSERT INTO repo_snapshot_staging_objects (snapshot_id, object_type, object_id)
                 VALUES ($1, 'blob', $2) ON CONFLICT DO NOTHING`,
                [options.snapshotId, sha]
            );
            existing = await pinClient.query(`SELECT id, embedding, embed_model, symbol_spine, summary, (content IS NULL) AS content_is_null FROM blobs WHERE id = $1`, [sha]);
            await pinClient.query('COMMIT');
        } catch (pinErr) {
            try {
                await pinClient.query('ROLLBACK');
            } catch (rbErr) {
                rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
                console.error(`[insertBlob] Pin rollback failed for ${relativePath}: ${rollbackErr.message}`);
            }
            throw pinErr;
        } finally {
            pinClient.release(rollbackErr || undefined);
        }
    } else {
        existing = await queryFn(`SELECT id, embedding, embed_model, symbol_spine, summary, (content IS NULL) AS content_is_null FROM blobs WHERE id = $1`, [sha]);
    }
    let existingSummary = null;
    if (existing.rows.length > 0) {
        const existingRow = existing.rows[0];
        existingSummary = existingRow.summary || null;
        if (useInlineStorage && existingRow.content_is_null === true) {
            await queryFn(
                `UPDATE blobs SET content = $2, size = COALESCE(size, $3), storage_mode = 'inline', last_seen_at = CURRENT_TIMESTAMP, file_name = COALESCE(file_name, $4), file_path = COALESCE(file_path, $5) WHERE id = $1 AND content IS NULL`,
                [sha, buffer, buffer.length, fileName, relativePath]
            );
        } else {
            await queryFn(
                `UPDATE blobs SET last_seen_at = CURRENT_TIMESTAMP, file_name = COALESCE(file_name, $2), file_path = COALESCE(file_path, $3) WHERE id = $1`,
                [sha, fileName, relativePath]
            );
        }

        const isEmptyText = isEmbeddable(ext) && buffer.toString('utf-8').trim().length === 0;
        const hasSubstantiveText = isEmbeddable(ext) && buffer.length > 0 && !isEmptyText;
        const staleModelReembed = process.env.REEMBED_STALE_MODEL === 'true' && existingRow.embed_model !== activeModel;
        const shouldReembed = hasSubstantiveText && (existingRow.embedding === null || staleModelReembed);

        if (!shouldReembed) {
            if (isEmptyText) {
                if (options.stageOnly === true && Array.isArray(options.stagedAst)) {
                    options.stagedAst.push({
                        sha,
                        repoId,
                        relativePath,
                        symbolSpine: '',
                        symbols: [],
                        imports: [],
                        precomputedVectors: [],
                        shouldEmbedSymbols: false,
                        activeModel: null,
                        usePointerTokens: process.env.SYMBOL_STORAGE_MODE !== 'full',
                        repoName: resolvedRepoName,
                        summary: existingSummary || '',
                        hydraClient: options.hydraClient || null
                    });
                } else {
                    await populateSymbolsAndEdges(sha, repoId, buffer, relativePath, ext, {
                        progress,
                        poolImpl: options.poolImpl,
                        extractFn: () => ({ symbols: [], imports: [] }),
                        embedSymbols: false,
                        repoName: resolvedRepoName,
                        summary: existingSummary || '',
                        hydraClient: options.hydraClient
                    });
                }
            } else if (hasSubstantiveText) {
                // In stageOnly mode, always stage HEAD AST so concurrent publishes cannot invalidate skip decisions
                let shouldPopulate = options.stageOnly === true;
                if (!shouldPopulate) {
                    const shouldEmbedSymbols = options.embedSymbols === true || process.env.EMBED_CODE_SYMBOLS === 'true';
                    const symCheck = await queryFn(
                        shouldEmbedSymbols
                            ? `
                        SELECT count(*)::int AS cnt,
                               count(*) FILTER (WHERE symbol_hash IS NULL OR embedding IS NULL OR embed_model IS DISTINCT FROM $4 OR (symbol_type IN ('function', 'class', 'method') AND start_line = end_line))::int AS stale_cnt
                        FROM code_symbols
                        WHERE blob_id = $1 AND repository_id = $2 AND file_path = $3
                    `
                            : `
                        SELECT count(*)::int AS cnt,
                               count(*) FILTER (WHERE symbol_hash IS NULL OR (symbol_type IN ('function', 'class', 'method') AND start_line = end_line))::int AS stale_cnt
                        FROM code_symbols
                        WHERE blob_id = $1 AND repository_id = $2 AND file_path = $3
                    `,
                        shouldEmbedSymbols ? [sha, repoId, relativePath, activeModel] : [sha, repoId, relativePath]
                    );
                    const symStats = symCheck.rows[0] || { cnt: 0, stale_cnt: 0 };
                    shouldPopulate = existingRow.symbol_spine == null || symStats.cnt === 0 || symStats.stale_cnt > 0;
                }
                if (shouldPopulate) {
                    await populateSymbolsAndEdges(sha, repoId, buffer, relativePath, ext, {
                        progress,
                        poolImpl: options.poolImpl,
                        extractFn: options.extractFn,
                        embedBatchFn: options.embedBatchFn,
                        embedSymbols: options.embedSymbols,
                        embedModel: activeModel,
                        repoName: resolvedRepoName,
                        summary: existingSummary || '',
                        hydraClient: options.hydraClient,
                        knownDocIds: options.knownDocIds,
                        stageOnly: options.stageOnly,
                        stagedAst: options.stagedAst
                    });
                }
            }
            return sha;
        }
        // If embedding is null or REEMBED_STALE_MODEL triggered, fall through to re-embed and upsert.
    }

    let embeddingStr = null;
    let summary = existingSummary;
    if (isEmbeddable(ext)) {
        const text = buffer.toString('utf-8');
        if (text.trim().length > 0) {
            if (!summary) {
                // Generate summary inline using LLM, fallback to substring
                summary = await generateInlineSummary(text, fileName);
            }
            console.log(`[Embed] Generating semantic vector for: ${path.basename(filePath)} (${activeModel})`);
            // Embed up to 30,000 characters to prevent endless loops on massive minified files
            const textToEmbed = text.substring(0, 30000);
            const contextHeader = formatChunkHeader(resolvedRepoName, relativePath);
            const vector = await embedCentroidFn(textToEmbed, PRIORITY.LOW, { contextHeader, model: activeModel });
            if (vector && vector.length > 0) {
                embeddingStr = `[${vector.join(',')}]`;
            }
        }
    }

    // Pointer-based storage by default; honor STORAGE_MODE=inline (e.g., external docs)
    // Preserve existing verified summaries on re-embed / conflict
    // (Staging pin was already recorded under krusch_git_gc lock at the start of insertBlob.)
    if (embeddingStr) {
        if (useInlineStorage) {
            await queryFn(
                `INSERT INTO blobs (id, repository_id, content, size, embedding, embed_model, file_name, file_path, summary, storage_mode) VALUES ($1, $2, $3, $4, $5::vector, $6, $7, $8, $9, 'inline') ON CONFLICT (id) DO UPDATE SET content = COALESCE(blobs.content, EXCLUDED.content), storage_mode = CASE WHEN blobs.content IS NULL THEN 'inline' ELSE blobs.storage_mode END, embedding = EXCLUDED.embedding, embed_model = EXCLUDED.embed_model, file_name = COALESCE(blobs.file_name, EXCLUDED.file_name), file_path = COALESCE(blobs.file_path, EXCLUDED.file_path), summary = COALESCE(blobs.summary, EXCLUDED.summary), last_seen_at = CURRENT_TIMESTAMP`,
                [sha, repoId, buffer, buffer.length, embeddingStr, activeModel, fileName, relativePath, summary]
            );
        } else {
            await queryFn(
                `INSERT INTO blobs (id, repository_id, size, embedding, embed_model, file_name, file_path, summary, storage_mode) VALUES ($1, $2, $3, $4::vector, $5, $6, $7, $8, 'pointer') ON CONFLICT (id) DO UPDATE SET embedding = EXCLUDED.embedding, embed_model = EXCLUDED.embed_model, file_name = COALESCE(blobs.file_name, EXCLUDED.file_name), file_path = COALESCE(blobs.file_path, EXCLUDED.file_path), summary = COALESCE(blobs.summary, EXCLUDED.summary), last_seen_at = CURRENT_TIMESTAMP`,
                [sha, repoId, buffer.length, embeddingStr, activeModel, fileName, relativePath, summary]
            );
        }
        progress.embedded++;
    } else {
        if (useInlineStorage) {
            await queryFn(
                `INSERT INTO blobs (id, repository_id, content, size, file_name, file_path, summary, storage_mode) VALUES ($1, $2, $3, $4, $5, $6, $7, 'inline') ON CONFLICT (id) DO UPDATE SET content = COALESCE(blobs.content, EXCLUDED.content), storage_mode = CASE WHEN blobs.content IS NULL THEN 'inline' ELSE blobs.storage_mode END, file_name = COALESCE(blobs.file_name, EXCLUDED.file_name), file_path = COALESCE(blobs.file_path, EXCLUDED.file_path), summary = COALESCE(blobs.summary, EXCLUDED.summary), last_seen_at = CURRENT_TIMESTAMP`,
                [sha, repoId, buffer, buffer.length, fileName, relativePath, summary]
            );
        } else {
            await queryFn(
                `INSERT INTO blobs (id, repository_id, size, file_name, file_path, summary, storage_mode) VALUES ($1, $2, $3, $4, $5, $6, 'pointer') ON CONFLICT (id) DO UPDATE SET file_name = COALESCE(blobs.file_name, EXCLUDED.file_name), file_path = COALESCE(blobs.file_path, EXCLUDED.file_path), summary = COALESCE(blobs.summary, EXCLUDED.summary), last_seen_at = CURRENT_TIMESTAMP`,
                [sha, repoId, buffer.length, fileName, relativePath, summary]
            );
        }
    }

    // Populate code symbols, dependency edges & blobs.symbol_spine
    await populateSymbolsAndEdges(sha, repoId, buffer, relativePath, ext, {
        progress,
        poolImpl: options.poolImpl,
        extractFn: options.extractFn,
        embedBatchFn: options.embedBatchFn,
        embedSymbols: options.embedSymbols,
        embedModel: activeModel,
        repoName: resolvedRepoName,
        summary,
        hydraClient: options.hydraClient,
        knownDocIds: options.knownDocIds,
        stageOnly: options.stageOnly,
        stagedAst: options.stagedAst
    });

    return sha;
}


async function renewStagingLease(queryFn, snapshotId) {
    const res = await queryFn(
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

function hashTree(entries) {
    // Deterministic byte-order sort and UTF-8 byte length
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const content = entries.map(e => `${e.type} ${e.object_id} ${e.name}`).join('\n');
    return crypto.createHash('sha1').update(`tree ${Buffer.byteLength(content, 'utf8')}\0${content}`).digest('hex');
}

async function processDirectory(dirPath, repoId, rootDir, progress = createSyncProgress(), repoName = null, collector = null) {
    const resolvedDir = path.resolve(String(dirPath || ''));
    const resolvedRoot = path.resolve(String(rootDir || ''));
    if (resolvedDir !== resolvedRoot && !resolvedDir.startsWith(resolvedRoot + path.sep)) {
        throw new Error(`Path traversal blocked in processDirectory: ${dirPath} is outside ${rootDir}`);
    }
    const items = await fs.readdir(resolvedDir, { withFileTypes: true });
    const entries = [];

    for (const item of items) {
        if (EXCLUDED_DIRS.has(item.name)) continue;
        
        const nameLower = item.name.toLowerCase();
        if (nameLower.includes('venv') || 
            nameLower === 'site-packages' || 
            nameLower.includes('dist-info') || 
            nameLower.includes('egg-info') ||
            nameLower === '.pytest_cache' ||
            nameLower === '.cache') {
            continue;
        }
        
        const fullPath = path.join(dirPath, item.name);
        const relPath = path.relative(rootDir, fullPath);
        
        // Exclude large archives, raw benchmark trace dumps, reference checkouts, and giant third-party codebases to prevent scanning bloat
        const pathsToExclude = [
            'benchmarks/dolphinbench/runs',
            'benchmarks/dolphinbench/upstream',
            'docs/projects',
            'projects/archive',
            'projects/reference',
            'projects/vllm',
            'projects/vllm-hermes',
            'projects/LEANN',
            'projects/krusch-cascade-router/benchmark',
            'projects/TheAgentCompany',
            'projects/agent-toolkit-for-aws',
            'projects/Brain3',
            'projects/searxng',
            'projects/dbos-worker'
        ];
        const effectiveRepoName = repoName || path.basename(resolvedRoot);
        if (
            pathsToExclude.some(p => relPath === p || relPath.startsWith(p + '/')) ||
            (effectiveRepoName === 'krusch-cascade-router' && (relPath === 'benchmark' || relPath.startsWith('benchmark/')))
        ) {
            continue;
        }
        if (item.isSymbolicLink()) {
            progress.skipped++;
            continue;
        }
        if (nameLower === '.env' || nameLower.startsWith('.env.') || nameLower.endsWith('.env')) {
            progress.skipped++;
            continue;
        }
        if (item.isDirectory()) {
            const treeSha = await processDirectory(fullPath, repoId, rootDir, progress, repoName, collector);
            if (treeSha) {
                entries.push({ type: 'tree', name: item.name, object_id: treeSha });
            }
        } else {
            let stat;
            try {
                stat = await fs.stat(fullPath);
            } catch (e) {
                if (e.code === 'ENOENT') {
                    console.log(`[Skip] Broken link or missing file: ${fullPath}`);
                    continue;
                }
                throw e;
            }
            if (stat.isDirectory()) {
                continue;
            }
            
            const ext = path.extname(item.name).toLowerCase();
            const embeddable = isEmbeddable(ext);

            // Skip files with heavy inline SVGs or minified structures that crash llama.cpp (GGML_ASSERT)
            const crashyFiles = new Set(['icons.tsx', 'open-in-chat.tsx', 'docs-copy-page.tsx', 'ai-sdk-agents-patterns.tsx', 'blocks-grid.tsx', 'home-below-hero-layouts.tsx', 'components.json', 'package-lock.json', 'ai-instructions-demo.json', 'ai-instructions.json', 'colors.ts', 'blocks.ts']);
            if (crashyFiles.has(item.name)) {
                progress.skipped++;
                console.log(`[Skip] Skipping SVG-heavy or crashy file: ${path.relative(rootDir, fullPath)}`);
                continue;
            }
            
            // Skip large binary files entirely (they bloat the DB without providing search value)
            if (!embeddable && stat.size > MAX_BINARY_SIZE) {
                progress.skipped++;
                continue;
            }
            
            // Skip massive text files (minified bundles, huge generated code)
            if (embeddable && stat.size > MAX_EMBEDDABLE_SIZE) {
                progress.skipped++;
                console.log(`[Skip] Large text file: ${path.relative(rootDir, fullPath)} (${Math.round(stat.size/1024)}KB)`);
                continue;
            }

            const buffer = await fs.readFile(fullPath);
            const relFilePath = path.relative(rootDir, fullPath);
            if (collector && typeof collector.options?.onFile === 'function') {
                await collector.options.onFile(relFilePath, fullPath, buffer);
            }
            const blobSha = await insertBlob(repoId, buffer, fullPath, rootDir, progress, repoName, collector?.options || {});
            if (collector) {
                collector.files.push({
                    filePath: relFilePath,
                    fileName: item.name,
                    blobSha
                });
            }
            entries.push({ type: 'blob', name: item.name, object_id: blobSha });
            
            progress.processed++;
            if (collector?.options?.snapshotId && (progress.processed % 50 === 0 || Date.now() - (collector.lastLeaseRenewAt || 0) >= 60_000)) {
                const qFn = collector.options.queryFn || query;
                await renewStagingLease(qFn, collector.options.snapshotId);
                collector.lastLeaseRenewAt = Date.now();
            }
            if (progress.processed % 100 === 0) {
                console.log(`[Progress] ${progress.processed} files processed, ${progress.embedded} embedded, ${progress.skipped} skipped`);
            }
        }
    }

    if (entries.length === 0) return null;

    const treeSha = hashTree(entries);
    if (collector) {
        collector.trees.add(treeSha);
    }
    const queryFn = collector?.options?.queryFn || query;
    
    if (collector?.options?.snapshotId) {
        const activePool = collector.options.poolImpl || pool;
        const pinClient = await activePool.connect();
        let rollbackErr = null;
        try {
            await pinClient.query('BEGIN');
            await pinClient.query(`SELECT pg_advisory_xact_lock(hashtext('krusch_git_gc'))`);
            const leaseRes = await pinClient.query(
                `SELECT 1 FROM repo_snapshots WHERE id = $1 AND status = 'staging' AND lease_expires_at > clock_timestamp() FOR UPDATE`,
                [collector.options.snapshotId]
            );
            if (!leaseRes.rows.length) {
                throw new Error(`Staging snapshot ${collector.options.snapshotId} lease expired or lost`);
            }
            await pinClient.query(
                `INSERT INTO repo_snapshot_staging_objects (snapshot_id, object_type, object_id)
                 VALUES ($1, 'tree', $2) ON CONFLICT DO NOTHING`,
                [collector.options.snapshotId, treeSha]
            );
            await pinClient.query('COMMIT');
        } catch (pinErr) {
            try {
                await pinClient.query('ROLLBACK');
            } catch (rbErr) {
                rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
                console.error(`[processDirectory] Tree pin rollback failed for ${treeSha}: ${rollbackErr.message}`);
            }
            throw pinErr;
        } finally {
            pinClient.release(rollbackErr);
        }
    }

    // Insert Tree if not exists
    await queryFn(`INSERT INTO trees (id, repository_id) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [treeSha, repoId]);
    
    // Batch-insert tree entries using multi-row VALUES
    const BATCH_SIZE = 100;
    for (let i = 0; i < entries.length; i += BATCH_SIZE) {
        const batch = entries.slice(i, i + BATCH_SIZE);
        const values = [];
        const params = [];
        let pIdx = 1;
        for (const entry of batch) {
            values.push(`($${pIdx}, $${pIdx+1}, $${pIdx+2}, $${pIdx+3})`);
            params.push(treeSha, entry.type, entry.name, entry.object_id);
            pIdx += 4;
        }
        await queryFn(
            `INSERT INTO tree_entries (tree_id, type, name, object_id) VALUES ${values.join(', ')} ON CONFLICT (tree_id, name) DO NOTHING`,
            params
        );
    }

    return treeSha;
}

/**
 * Snapshot a directory into krusch-git with staged `repo_snapshots` tracking,
 * advisory-locked atomic publish, deleted/renamed path pruning, and clean empty-repo handling.
 *
 * @param {string} targetDir
 * @param {object} [options={}]
 */
export async function snapshotDirectory(targetDir, options = {}) {
    const resolvedDir = path.resolve(targetDir);
    const repoName = options.repoName || path.basename(resolvedDir);
    const queryFn = options.queryFn || query;
    const poolImpl = options.poolImpl || pool;
    const progress = options.progress || createSyncProgress();

    // Atomic Get or Create Repo (prevents concurrent first-snapshot UNIQUE race)
    const repoRes = await queryFn(
        `INSERT INTO repositories (name, description)
         VALUES ($1, $2)
         ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [repoName, `Automated snapshot of ${repoName}`]
    );
    const repoId = repoRes.rows[0].id;

    // Protect populated legacy repos by seeding a baseline published snapshot BEFORE
    // inserting the first staging snapshot (brand-new repos stay unmanaged on failure).
    await seedLegacyBaselineSnapshotIfNeeded(poolImpl, repoId);

    // Create staging snapshot row (no active_snapshot_id / repo_files changes yet)
    const snapRes = await queryFn(
        `INSERT INTO repo_snapshots (repository_id, status, lease_expires_at)
         VALUES ($1, 'staging', CURRENT_TIMESTAMP + INTERVAL '30 minutes')
         RETURNING id`,
        [repoId]
    );
    const snapshotId = snapRes.rows[0].id;

    const stagedAst = [];
    const collector = {
        files: [],
        trees: new Set(),
        stagedAst,
        lastLeaseRenewAt: Date.now(),
        options: {
            queryFn,
            poolImpl,
            embedCentroidFn: options.embedCentroidFn,
            embedBatchFn: options.embedBatchFn,
            extractFn: options.extractFn,
            embedSymbols: options.embedSymbols,
            embedModel: options.embedModel,
            hydraClient: options.hydraClient,
            onFile: options.onFile,
            snapshotId,
            stageOnly: true,
            stagedAst
        }
    };

    let published = false;
    try {
        const rootTreeSha = await processDirectory(resolvedDir, repoId, resolvedDir, progress, repoName, collector);
        const isEmpty = collector.files.length === 0 || !rootTreeSha;

        const client = await poolImpl.connect();
        let rootCommitSha = null;
        let deletedCount = 0;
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

            // Upsert visited repo_files
            const BATCH_SIZE = 100;
            for (let i = 0; i < collector.files.length; i += BATCH_SIZE) {
                const batch = collector.files.slice(i, i + BATCH_SIZE);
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

            // Upsert visited repo_trees
            const treeIds = [...collector.trees];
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

            // Prune deleted/renamed paths and orphaned trees
            const prunedRes = await client.query(
                `DELETE FROM repo_files WHERE repository_id = $1 AND snapshot_id IS DISTINCT FROM $2 RETURNING file_path`,
                [repoId, snapshotId]
            );
            const deletedPaths = (prunedRes.rows || []).map((r) => r.file_path);

            await client.query(
                `DELETE FROM repo_trees WHERE repository_id = $1 AND snapshot_id IS DISTINCT FROM $2`,
                [repoId, snapshotId]
            );

            if (isEmpty) {
                await client.query(`DELETE FROM code_symbols WHERE repository_id = $1`, [repoId]);
                await client.query(`DELETE FROM code_symbol_edges WHERE repository_id = $1`, [repoId]);
                await client.query(`DELETE FROM branches WHERE repository_id = $1 AND name = 'main'`, [repoId]);
            } else if (deletedPaths.length > 0) {
                await client.query(
                    `DELETE FROM code_symbols WHERE repository_id = $1 AND file_path = ANY($2::text[])`,
                    [repoId, deletedPaths]
                );
                await client.query(
                    `DELETE FROM code_symbol_edges WHERE repository_id = $1 AND source_path = ANY($2::text[])`,
                    [repoId, deletedPaths]
                );
            }

            // Apply staged symbols & edges atomically inside publish tx
            const AST_BATCH = 50;
            for (const entry of collector.stagedAst) {
                const preservedMaps = await loadExistingSymbolEmbeddings(client, entry.repoId, entry.relativePath);
                await client.query(`DELETE FROM code_symbols WHERE repository_id = $1 AND file_path = $2`, [entry.repoId, entry.relativePath]);
                await client.query(`DELETE FROM code_symbol_edges WHERE repository_id = $1 AND source_path = $2`, [entry.repoId, entry.relativePath]);
                await client.query(`UPDATE blobs SET symbol_spine = COALESCE(NULLIF($2, ''), symbol_spine) WHERE id = $1`, [entry.sha, entry.symbolSpine || null]);

                if (entry.symbols && entry.symbols.length > 0) {
                    let batchIdx = 0;
                    for (let i = 0; i < entry.symbols.length; i += AST_BATCH) {
                        const batch = entry.symbols.slice(i, i + AST_BATCH);
                        const values = [];
                        const params = [];
                        let pIdx = 1;
                        const symbolVectors = entry.shouldEmbedSymbols ? (entry.precomputedVectors[batchIdx++] || []) : [];
                        let hasAnyEmbedding = entry.shouldEmbedSymbols;
                        const rowEmbeddings = [];
                        if (!hasAnyEmbedding) {
                            for (let sIdx = 0; sIdx < batch.length; sIdx++) {
                                const sym = batch[sIdx];
                                const symHash = sym.symbol_hash || sym.symbolHash || computeSymbolHash(sym.content || sym.signature || sym.name);
                                const safeSymName = truncateSymbolName(sym.name);
                                const preserved = resolvePreservedSymbolEmbedding(entry.sha, sym, symHash, safeSymName, preservedMaps);
                                rowEmbeddings.push(preserved);
                                if (preserved?.embedding) hasAnyEmbedding = true;
                            }
                        }
                        if (hasAnyEmbedding) {
                            for (let sIdx = 0; sIdx < batch.length; sIdx++) {
                                const sym = batch[sIdx];
                                const storedContent = entry.usePointerTokens
                                    ? `[POINTER_TOKENS]\n${extractCompactSymbolTokens(sym.content, sym.signature)}`
                                    : sym.content;
                                const symHash = sym.symbol_hash || sym.symbolHash || computeSymbolHash(sym.content || sym.signature || sym.name);
                                const safeSymName = truncateSymbolName(sym.name);
                                const vec = entry.shouldEmbedSymbols ? symbolVectors?.[sIdx] : null;
                                let vecStr = Array.isArray(vec) && vec.length > 0 ? `[${vec.join(',')}]` : null;
                                let symEmbedModel = vecStr ? entry.activeModel : null;
                                if (!vecStr) {
                                    const preserved = entry.shouldEmbedSymbols
                                        ? resolvePreservedSymbolEmbedding(entry.sha, sym, symHash, safeSymName, preservedMaps)
                                        : rowEmbeddings[sIdx];
                                    if (preserved?.embedding) {
                                        vecStr = preserved.embedding;
                                        symEmbedModel = preserved.embed_model;
                                    }
                                }
                                values.push(`($${pIdx}, $${pIdx + 1}, $${pIdx + 2}, $${pIdx + 3}, $${pIdx + 4}, $${pIdx + 5}, $${pIdx + 6}, $${pIdx + 7}, $${pIdx + 8}, $${pIdx + 9}, $${pIdx + 10}::vector, $${pIdx + 11})`);
                                params.push(entry.sha, entry.repoId, entry.relativePath, safeSymName, sym.type, sym.startLine, sym.endLine, sym.signature, storedContent, symHash, vecStr, symEmbedModel);
                                pIdx += 12;
                            }
                            await client.query(
                                `INSERT INTO code_symbols (blob_id, repository_id, file_path, symbol_name, symbol_type, start_line, end_line, signature, content, symbol_hash, embedding, embed_model)
                                 VALUES ${values.join(', ')}`,
                                params
                            );
                        } else {
                            for (const sym of batch) {
                                const storedContent = entry.usePointerTokens
                                    ? `[POINTER_TOKENS]\n${extractCompactSymbolTokens(sym.content, sym.signature)}`
                                    : sym.content;
                                const symHash = sym.symbol_hash || sym.symbolHash || computeSymbolHash(sym.content || sym.signature || sym.name);
                                const safeSymName = truncateSymbolName(sym.name);
                                values.push(`($${pIdx}, $${pIdx + 1}, $${pIdx + 2}, $${pIdx + 3}, $${pIdx + 4}, $${pIdx + 5}, $${pIdx + 6}, $${pIdx + 7}, $${pIdx + 8}, $${pIdx + 9})`);
                                params.push(entry.sha, entry.repoId, entry.relativePath, safeSymName, sym.type, sym.startLine, sym.endLine, sym.signature, storedContent, symHash);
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

                if (entry.imports && entry.imports.length > 0) {
                    for (let i = 0; i < entry.imports.length; i += AST_BATCH) {
                        const batch = entry.imports.slice(i, i + AST_BATCH);
                        const values = [];
                        const params = [];
                        let pIdx = 1;
                        for (const imp of batch) {
                            values.push(`($${pIdx}, $${pIdx + 1}, $${pIdx + 2}, $${pIdx + 3}, $${pIdx + 4}, $${pIdx + 5})`);
                            params.push(entry.repoId, entry.sha, entry.relativePath, imp.targetPath, imp.relation, imp.symbols);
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

            let commitSha = null;
            if (!isEmpty) {
                const branchRes = await client.query(
                    `SELECT commit_id FROM branches WHERE repository_id = $1 AND name = 'main'`,
                    [repoId]
                );
                const parentId = branchRes.rows[0]?.commit_id || null;
                let unchanged = false;
                if (parentId && deletedPaths.length === 0) {
                    const parentRes = await client.query(`SELECT tree_id FROM commits WHERE id = $1`, [parentId]);
                    if (parentRes.rows.length > 0 && parentRes.rows[0].tree_id === rootTreeSha) {
                        unchanged = true;
                        commitSha = parentId;
                    }
                }
                if (!unchanged) {
                    const commitMessage = `Automated snapshot at ${new Date().toISOString()}`;
                    const commitLines = [`tree ${rootTreeSha}`];
                    if (parentId) commitLines.push(`parent ${parentId}`);
                    commitLines.push(`repository ${repoId}`);
                    commitLines.push(`message ${commitMessage}`);
                    const commitContent = commitLines.join('\n');
                    commitSha = crypto.createHash('sha1').update(`commit ${Buffer.byteLength(commitContent, 'utf8')}\0${commitContent}`).digest('hex');
                    await client.query(
                        `INSERT INTO commits (id, repository_id, tree_id, parent_id, message, author)
                         VALUES ($1, $2, $3, $4, $5, $6)
                         ON CONFLICT (id) DO NOTHING`,
                        [commitSha, repoId, rootTreeSha, parentId, commitMessage, 'Semantic-Agent']
                    );
                    await client.query(
                        `INSERT INTO branches (repository_id, name, commit_id)
                         VALUES ($1, 'main', $2)
                         ON CONFLICT (repository_id, name) DO UPDATE SET commit_id = EXCLUDED.commit_id`,
                        [repoId, commitSha]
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
                [snapshotId, rootTreeSha, commitSha]
            );
            if (!pubRes?.rows?.length) {
                throw new Error(`Staging snapshot ${snapshotId} lease expired before final publish`);
            }
            await client.query(
                `UPDATE repositories SET active_snapshot_id = $2 WHERE id = $1`,
                [repoId, snapshotId]
            );
            await client.query(
                `DELETE FROM repo_snapshot_staging_objects WHERE snapshot_id = $1`,
                [snapshotId]
            );

            await client.query('COMMIT');
            published = true;
            rootCommitSha = commitSha;
            deletedCount = deletedPaths.length;
        } catch (txErr) {
            try {
                await client.query('ROLLBACK');
            } catch (rbErr) {
                publishRollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
                console.error(`[sync_to_pg] Publish rollback failed for ${repoName}: ${publishRollbackErr.message}`);
            }
            throw txErr;
        } finally {
            client.release(publishRollbackErr || undefined);
        }

        // Run post-commit progress accounting and HydraDB sync AFTER releasing the DB client
        const knownDocIds = new Set(
            collector.files.map((f) => formatHydraCodeDocId(repoName, f.filePath))
        );
        for (const entry of collector.stagedAst) {
            progress.symbols += entry.symbols ? entry.symbols.length : 0;
            progress.edges += entry.imports ? entry.imports.length : 0;
            if (isHydraGitEnabled({ hydraClient: entry.hydraClient, requireSyncFlag: !entry.hydraClient })) {
                try {
                    const entryKnownDocIds = entry.repoName === repoName
                        ? knownDocIds
                        : new Set(collector.files.map((f) => formatHydraCodeDocId(entry.repoName, f.filePath)));
                    await syncFileAstToHydraDb({
                        repoName: entry.repoName,
                        relativePath: entry.relativePath,
                        sha: entry.sha,
                        summary: entry.summary,
                        symbolSpine: entry.symbolSpine,
                        symbols: entry.symbols,
                        imports: entry.imports,
                        hydraClient: entry.hydraClient,
                        knownDocIds: entryKnownDocIds
                    });
                } catch (hydraErr) {
                    console.warn(`[HydraDB] Non-fatal AST sync warning for ${entry.relativePath}: ${hydraErr.message}`);
                }
            }
        }

        return {
            repoId,
            repoName,
            snapshotId,
            rootTreeSha,
            commitSha: rootCommitSha,
            fileCount: collector.files.length,
            deletedCount,
            isEmpty,
            progress
        };
    } catch (err) {
        if (!published) {
            try {
                await queryFn(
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
                console.error(`[sync_to_pg] Failed marking snapshot ${snapshotId} aborted: ${abortErr.message}`);
            }
        }
        throw err;
    }
}

async function main() {
    let parsedArgs;
    try {
        parsedArgs = parseSyncToPgArgs(process.argv.slice(2), process.env);
    } catch (argErr) {
        console.error(`❌ Error: ${argErr.message}`);
        process.exit(1);
    }
    if (parsedArgs.help) {
        console.log(`
Usage: node scripts/sync_to_pg.js [target_directory] [options]

Options:
  --repo-name=<name>   Explicit repository name (defaults to directory basename)
  --help, -h           Show this help message

Environment Variables:
  REPO_NAME            Explicit repository name (overridden by --repo-name)
  SKIP_LLM_SUMMARY     Set to 'true' to disable Ollama LLM summary generation
  REEMBED_STALE_MODEL  Set to 'true' to re-embed blobs whose embed_model differs from active model
  DATABASE_URL         PostgreSQL connection URL
`);
        process.exit(0);
    }

    const targetDir = parsedArgs.rawDir ? path.resolve(parsedArgs.rawDir) : process.cwd();
    if (!fsSync.existsSync(targetDir)) {
        console.error(`❌ Error: Target directory does not exist: ${targetDir}`);
        process.exit(1);
    }
    const stat = fsSync.statSync(targetDir);
    if (!stat.isDirectory()) {
        console.error(`❌ Error: Target path is not a directory: ${targetDir}`);
        process.exit(1);
    }
    const repoName = parsedArgs.repoName || path.basename(targetDir);
    
    const progress = createSyncProgress();
    const tsReady = await initKruschGitTreeSitter();
    console.log(`Starting Semantic PG-Git Snapshot for: ${repoName}`);
    console.log(`Target Directory: ${targetDir}`);
    console.log(`AST Engine: ${tsReady ? 'web-tree-sitter-wasm (10 languages) + ast-chunker' : 'ast-chunker'}`);
    console.log(`LLM Summary Generation: ${process.env.SKIP_LLM_SUMMARY === 'true' ? 'DISABLED (avoid VRAM thrashing)' : 'ENABLED'}`);

    const result = await snapshotDirectory(targetDir, { repoName, progress });
    if (result.isEmpty) {
        console.log('Directory is empty or all ignored. Active snapshot cleared.');
    } else {
        console.log(`✅ Snapshot complete! Commit SHA: ${result.commitSha} (snapshot #${result.snapshotId})`);
        console.log(`   Files: ${progress.processed} processed, ${progress.embedded} embedded, ${progress.symbols} symbols, ${progress.edges} edges, ${progress.skipped} skipped, ${result.deletedCount} pruned`);
    }
    
    // Log fleet health if available
    try {
        const health = ollamaQueue.health();
        console.log(`   Fleet: ${health.map(h => `${h.endpoint.split('//')[1]} (✓${h.successes}/✗${h.failures})`).join(', ')}`);
    } catch (err) {
        console.warn(`   Fleet health telemetry unavailable: ${err.message}`);
    }
    
    await pool.end();
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
    main().catch(err => {
        console.error('Fatal Error:', err);
        process.exit(1);
    });
}
