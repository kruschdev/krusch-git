#!/usr/bin/env node
/**
 * Backfill embeddings for external repos that were ingested with raw content
 * but no summary/file_name metadata (e.g. langchain, agent-framework).
 * 
 * Unlike backfill_embeddings.js which reads from `summary`, this reads
 * directly from `content` and uses chunked centroid embedding.
 * 
 * Usage:
 *   node scripts/backfill_external.js --project=langchain
 *   node scripts/backfill_external.js --project=agent-framework
 *   node scripts/backfill_external.js --all-external
 */
import path from 'path';
import { fileURLToPath } from 'url';
import { getChunkedCentroidEmbedding, getActiveEmbedModel, formatChunkHeader, PRIORITY, ollamaQueue } from '../lib/embedding.js';
import { isSensitiveRepoPath } from '../server/git-engine.js';
import { pool } from '../db/pool.js';

// External reference repos worth embedding
const EXTERNAL_REPOS = new Set([
    'langchain', 'agent-framework', 'ai-agents-for-beginners',
    'goose-repo', 'generative-ai', 'oracle-ai-developer-hub',
    'openai-cookbook', 'beeai-framework', 'azureai-samples',
    'applied-ai-engineering-samples', 'GenAI_Agents',
    'full-stack-fastapi-template', 'agent-innovator-lab',
    'matlab-agentic-toolkit', 'node-express-boilerplate',
    // JS/TS reference repos (May 2026)
    'langchainjs', 'ai', 'typescript-sdk', 'mcp-servers',
    'mastra', 'langgraphjs', 'openai-node', 'generative-ai-js',
    'LlamaIndexTS', 'voltagent'
]);

// Binary/non-embeddable content heuristics
function isLikelyBinary(content) {
    if (!content || content.length < 20) return true;
    // Check for binary content indicators
    const nullBytes = (content.match(/\0/g) || []).length;
    if (nullBytes > 5) return true;
    // Check for base64 image data
    if (content.startsWith('data:image') || content.startsWith('iVBOR') || content.startsWith('/9j/')) return true;
    // Check for excessively long lines (likely minified/binary)
    const lines = content.split('\n');
    if (lines.length < 3 && content.length > 5000) return true;
    return false;
}

export function parseMaxSize(raw, fallback = 100000) {
    if (raw === undefined || raw === null) return fallback;
    const str = String(raw).trim();
    if (!/^\d+$/.test(str)) {
        throw new Error(`Invalid --max-size value "${str}": expected a positive safe integer.`);
    }
    const n = Number(str);
    if (!Number.isSafeInteger(n) || n <= 0) {
        throw new Error(`Invalid --max-size value "${str}": expected a positive safe integer.`);
    }
    return n;
}

export async function detectRepoFilesTable(queryFn = (sql, params) => pool.query(sql, params)) {
    try {
        const regRes = await queryFn(`SELECT to_regclass('public.repo_files') AS tbl`);
        return Boolean(regRes?.rows?.[0]?.tbl);
    } catch (err) {
        console.error(`[ExternalBackfill] Failed probing public.repo_files: ${err.message}`);
        throw err;
    }
}

export function buildExternalBackfillQuery({
    projectFilter = null,
    allExternal = false,
    maxSize = 100000,
    useRepoFiles = false
} = {}) {
    const params = [maxSize];
    let repoClause = '';
    if (projectFilter) {
        params.push(projectFilter);
        repoClause = ` AND r.name = $${params.length}`;
    } else if (allExternal) {
        params.push([...EXTERNAL_REPOS]);
        repoClause = ` AND r.name = ANY($${params.length})`;
    }

    if (useRepoFiles) {
        const queryText = `
            WITH candidates AS (
                SELECT rf.blob_id AS id, b.content, b.size, rf.file_name, rf.file_path, r.name AS repo_name
                FROM repo_files rf
                JOIN blobs b ON b.id = rf.blob_id
                JOIN repositories r ON r.id = rf.repository_id
                WHERE r.active_snapshot_id IS NOT NULL
                  AND rf.snapshot_id = r.active_snapshot_id
                  AND b.embedding IS NULL
                  AND b.content IS NOT NULL
                  AND b.size < $1
                  AND b.size > 20${repoClause}
                UNION ALL
                SELECT b.id, b.content, b.size, b.file_name, b.file_path, r.name AS repo_name
                FROM blobs b
                JOIN repositories r ON r.id = b.repository_id
                WHERE r.active_snapshot_id IS NULL
                  AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                  AND b.embedding IS NULL
                  AND b.content IS NOT NULL
                  AND b.size < $1
                  AND b.size > 20${repoClause}
            )
            SELECT id, content, size, file_name, file_path, repo_name
            FROM candidates
            ORDER BY size ASC`;
        return { queryText, params };
    }

    const queryText = `
        SELECT b.id, b.content, b.size, b.file_name, b.file_path, r.name as repo_name
        FROM blobs b
        JOIN repositories r ON b.repository_id = r.id
        WHERE b.embedding IS NULL
          AND b.content IS NOT NULL
          AND b.size < $1
          AND b.size > 20${repoClause}
        ORDER BY b.size ASC`;
    return { queryText, params };
}

export function groupRowsByBlobId(rows = []) {
    const groups = new Map();
    for (const row of rows) {
        if (!row || row.id == null) continue;
        const key = String(row.id);
        let list = groups.get(key);
        if (!list) {
            list = [];
            groups.set(key, list);
        }
        list.push(row);
    }
    return groups;
}

export function selectEligibleExternalRow(candidates = []) {
    for (const row of candidates) {
        if (!row) continue;
        if (isSensitiveRepoPath(row.file_path) || isSensitiveRepoPath(row.file_name)) {
            continue;
        }
        // Skip translation duplicates for ai-agents-for-beginners
        if (row.repo_name === 'ai-agents-for-beginners' && row.file_path) {
            const fp = row.file_path;
            if (fp.startsWith('translations/') && !fp.startsWith('translations/en/')) {
                continue;
            }
            if (fp.startsWith('translated_images/')) {
                continue;
            }
        }
        const content = typeof row.content === 'string'
            ? row.content
            : (row.content ? row.content.toString('utf-8') : '');
        if (isLikelyBinary(content)) {
            continue;
        }
        return { row, content };
    }
    return null;
}

async function main() {
    const args = process.argv.slice(2);
    const projectFlag = args.find(a => a.startsWith('--project='));
    const projectFilter = projectFlag ? projectFlag.slice('--project='.length).trim() : null;
    const allExternal = args.includes('--all-external');
    const maxSizeFlag = args.find(a => a.startsWith('--max-size='));
    let maxSize;
    try {
        maxSize = parseMaxSize(maxSizeFlag ? maxSizeFlag.slice('--max-size='.length) : undefined, 100000);
    } catch (err) {
        console.error(`❌ ${err.message}`);
        await pool.end();
        process.exit(1);
    }

    console.log('PG-Git External Repo Backfill');
    console.log('=============================');

    if (!projectFilter && !allExternal) {
        console.log('Usage: --project=NAME or --all-external [--max-size=N]');
        console.log('Available:', [...EXTERNAL_REPOS].join(', '));
        await pool.end();
        return;
    }

    if (projectFilter) console.log(`Filter: project=${projectFilter}`);
    else if (allExternal) console.log('Filter: all external repos');

    const useRepoFiles = await detectRepoFilesTable((sql, p) => pool.query(sql, p));
    const { queryText, params } = buildExternalBackfillQuery({
        projectFilter,
        allExternal,
        maxSize,
        useRepoFiles
    });

    const missing = await pool.query(queryText, params);
    const blobGroups = groupRowsByBlobId(missing.rows);
    const totalGroups = blobGroups.size;
    console.log(`Found ${totalGroups} unique blobs (${missing.rows.length} candidate rows) to process.\n`);

    if (totalGroups === 0) {
        console.log('Nothing to backfill!');
        await pool.end();
        return;
    }

    const activeModel = getActiveEmbedModel();
    let processed = 0;
    let skipped = 0;
    let failed = 0;
    const startTime = Date.now();
    const logInterval = setInterval(() => {
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        const rate = processed > 0 ? (processed / (Date.now() - startTime) * 1000).toFixed(1) : '0';
        const pct = ((processed + skipped + failed) / totalGroups * 100).toFixed(1);
        console.log(`[${elapsed}s] Embedded: ${processed} | Skipped: ${skipped} | Failed: ${failed} | Progress: ${pct}% | Rate: ${rate}/s`);
    }, 15_000);
    logInterval.unref?.();

    try {
        for (const candidates of blobGroups.values()) {
            const selected = selectEligibleExternalRow(candidates);
            if (!selected) {
                skipped++;
                continue;
            }
            const { row, content } = selected;

            // Use chunked centroid with context header grounding
            const text = content.substring(0, 20000); // Cap at 20KB to prevent context explosion
            const contextHeader = formatChunkHeader(row.repo_name, row.file_path);
            const vector = await getChunkedCentroidEmbedding(text, PRIORITY.LOW, { contextHeader });

            if (vector) {
                const embeddingStr = `[${vector.join(',')}]`;
                const updRes = await pool.query(
                    'UPDATE blobs SET embedding = $1::vector, embed_model = $2 WHERE id = $3 AND embedding IS NULL',
                    [embeddingStr, activeModel, row.id]
                );
                if ((updRes?.rowCount ?? updRes?.rows?.length ?? 0) > 0) {
                    processed++;
                } else {
                    skipped++;
                }
            } else {
                failed++;
                if (failed <= 5) console.warn(`Failed: ${row.file_path || row.file_name || row.id} (${row.repo_name}, ${row.size}B)`);
            }
        }

        const totalTime = ((Date.now() - startTime) / 1000).toFixed(1);
        console.log(`\nDone: ${processed} embedded, ${skipped} skipped, ${failed} failed (${totalTime}s)`);

        // Print fleet health
        try {
            const health = ollamaQueue.health();
            console.log(`Fleet: ${health.map(h => `${h.endpoint.split('//')[1]} (✓${h.successes}/✗${h.failures})`).join(', ')}`);
        } catch (healthErr) {
            console.warn(`Fleet health telemetry unavailable: ${healthErr.message}`);
        }

        if (failed > 0) {
            process.exitCode = 1;
        }
    } finally {
        clearInterval(logInterval);
        await pool.end();
    }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
    main().catch(e => {
        console.error('Fatal:', e);
        process.exit(1);
    });
}
