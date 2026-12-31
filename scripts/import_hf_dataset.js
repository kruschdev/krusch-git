#!/usr/bin/env node

/**
 * @module import_hf_dataset
 * Universal Hugging Face dataset ingestion tool for the homelab semantic recall DB.
 * Fetches rows from any HF dataset via the datasets-server API, generates embeddings
 * via the Ollama fleet, and persists them into kruschdb.blobs.
 *
 * Usage:
 *   node scripts/import_hf_dataset.js --dataset bigcode/commitpackft --config javascript --split train --limit 50000
 *   node scripts/import_hf_dataset.js --dataset princeton-nlp/SWE-bench --split train --limit 100000
 *   node scripts/import_hf_dataset.js --dataset code-search-net/code_search_net --config python --split train --limit 100000
 */

import { query, pool } from '../db/pool.js';
import { getEmbedding, getActiveEmbedModel, MAX_EMBED_CHARS } from '../lib/embedding.js';
import { seedLegacyBaselineSnapshotIfNeeded } from './sync_to_pg.js';
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHECKPOINT_DIR = path.resolve(__dirname, '../.hf-checkpoints');
const HF_API_BASE = 'https://datasets-server.huggingface.co/rows';
const MAX_FILENAME_LEN = 255;

function hashContent(buffer) {
    const header = `blob ${buffer.length}\0`;
    return crypto.createHash('sha1').update(header).update(buffer).digest('hex');
}

export function parsePositiveSafeInt(raw, flagName) {
    const str = String(raw ?? '').trim();
    if (!/^\d+$/.test(str)) {
        throw new Error(`Invalid ${flagName} value "${str}": expected a positive safe integer.`);
    }
    const n = Number(str);
    if (!Number.isSafeInteger(n) || n <= 0) {
        throw new Error(`Invalid ${flagName} value "${str}": expected a positive safe integer.`);
    }
    return n;
}

export function parseNonNegativeSafeInt(raw, flagName) {
    const str = String(raw ?? '').trim();
    if (!/^\d+$/.test(str)) {
        throw new Error(`Invalid ${flagName} value "${str}": expected a non-negative safe integer.`);
    }
    const n = Number(str);
    if (!Number.isSafeInteger(n) || n < 0) {
        throw new Error(`Invalid ${flagName} value "${str}": expected a non-negative safe integer.`);
    }
    return n;
}

export function parseArgs(argv = process.argv.slice(2)) {
    const get = (flag, fallback, required = false) => {
        const eqArg = argv.find((a) => a.startsWith(`${flag}=`));
        if (eqArg !== undefined) {
            const val = eqArg.slice(flag.length + 1);
            if (!val && required) throw new Error(`Missing value for ${flag}`);
            return val;
        }
        const idx = argv.indexOf(flag);
        if (idx === -1) return fallback;
        const next = argv[idx + 1];
        if (next === undefined || next.startsWith('--')) {
            throw new Error(`Missing value for ${flag}`);
        }
        return next;
    };

    const dataset = get('--dataset', 'princeton-nlp/SWE-bench', true);
    const config = get('--config', 'default', true);
    const split = get('--split', 'train', true);
    const limit = parsePositiveSafeInt(get('--limit', '10000', true), '--limit');
    const concurrent = parsePositiveSafeInt(get('--concurrent', '15', true), '--concurrent');
    const rawOffset = get('--offset', null, false);
    const offset = rawOffset === null ? null : parseNonNegativeSafeInt(rawOffset, '--offset');

    return { dataset, config, split, limit, concurrent, offset };
}

export function buildHfApiUrl(dataset, config, split, offset, length) {
    const url = new URL(HF_API_BASE);
    url.searchParams.set('dataset', String(dataset));
    url.searchParams.set('config', String(config));
    url.searchParams.set('split', String(split));
    url.searchParams.set('offset', String(offset));
    url.searchParams.set('length', String(length));
    return url.toString();
}

export async function fetchDatasetRows(dataset, config, split, offset, length, { fetchImpl = globalThis.fetch, timeoutMs = 30_000 } = {}) {
    const url = buildHfApiUrl(dataset, config, split, offset, length);
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HF API ${res.status} ${res.statusText}`);
    const data = await res.json();
    return Array.isArray(data?.rows) ? data.rows : [];
}

/**
 * Produce a sanitized, collision-free filename bounded to <= 255 characters.
 * Strips '/', '\\', '..', NUL bytes, and unsafe characters, incorporating rowIndex and short SHA.
 */
export function buildSanitizedDatasetFilename({ id, rowIndex = null, blobHash = '' } = {}) {
    const ext = '.md';
    const shaSuffix = String(blobHash || '').replace(/[^a-fA-F0-9]/g, '').toLowerCase().slice(0, 12);
    const idxPart = Number.isSafeInteger(rowIndex) && rowIndex >= 0 ? `r${rowIndex}` : '';
    const rawId = String(id || 'row')
        .replace(/\0/g, '')
        .replace(/\.\.+/g, '_')
        .replace(/[/\\]+/g, '_')
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^[._-]+|[._-]+$/g, '') || 'row';

    const suffixParts = [idxPart, shaSuffix].filter(Boolean);
    const suffix = suffixParts.length > 0 ? `_${suffixParts.join('_')}` : '';
    const maxBaseLen = Math.max(1, MAX_FILENAME_LEN - ext.length - suffix.length);
    const trimmedBase = rawId.slice(0, maxBaseLen).replace(/[._-]+$/, '') || 'row';
    return `${trimmedBase}${suffix}${ext}`.slice(0, MAX_FILENAME_LEN);
}

function sanitizeRepoSegment(raw, fallback, maxLen) {
    const cleaned = String(raw ?? '')
        .trim()
        .replace(/\0/g, '')
        .replace(/\.\.+/g, '_')
        .replace(/[/\\]+/g, '__')
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^[._-]+|[._-]+$/g, '');
    return (cleaned || fallback).slice(0, maxLen).replace(/[._-]+$/, '') || fallback;
}

/**
 * Derive a deterministic, collision-free repository identity from the full
 * (dataset, config, split) tuple including the owner segment.
 */
export function buildDatasetRepoName(dataset, config = 'default', split = 'train') {
    const dsStr = String(dataset ?? '').trim();
    const cfgStr = String(config ?? 'default').trim();
    const splitStr = String(split ?? 'train').trim();
    const dsPart = sanitizeRepoSegment(dsStr, 'dataset', 100);
    const cfgPart = sanitizeRepoSegment(cfgStr, 'default', 40);
    const splitPart = sanitizeRepoSegment(splitStr, 'train', 30);
    const tupleHash = crypto.createHash('sha256')
        .update(JSON.stringify([dsStr, cfgStr, splitStr]))
        .digest('hex')
        .slice(0, 10);
    return `${dsPart}-${cfgPart}-${splitPart}-${tupleHash}`;
}

export function getCheckpointPath(dataset, config = 'default', split = 'train', checkpointDir = CHECKPOINT_DIR) {
    const safeName = buildDatasetRepoName(dataset, config, split);
    return path.join(checkpointDir, `${safeName}.json`);
}

export async function readCheckpointOffset(dataset, config = 'default', split = 'train', { checkpointDir = CHECKPOINT_DIR } = {}) {
    const cpPath = getCheckpointPath(dataset, config, split, checkpointDir);
    try {
        const raw = await fs.readFile(cpPath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return 0;
        if (parsed.dataset !== dataset || parsed.config !== config || parsed.split !== split) {
            console.warn(
                `[Checkpoint] Tuple mismatch in ${cpPath} (stored=${parsed.dataset}/${parsed.config}/${parsed.split}, expected=${dataset}/${config}/${split}); starting from offset 0.`
            );
            return 0;
        }
        if (Number.isSafeInteger(parsed.offset) && parsed.offset >= 0) {
            return parsed.offset;
        }
        return 0;
    } catch (err) {
        if (err.code === 'ENOENT') return 0;
        console.warn(`[Checkpoint] Could not read ${cpPath}: ${err.message}`);
        return 0;
    }
}

export async function writeCheckpointOffset(dataset, config = 'default', split = 'train', offset, { checkpointDir = CHECKPOINT_DIR } = {}) {
    const cpPath = getCheckpointPath(dataset, config, split, checkpointDir);
    await fs.mkdir(path.dirname(cpPath), { recursive: true });
    const tmpPath = `${cpPath}.tmp.${process.pid}`;
    const payload = {
        dataset,
        config,
        split,
        offset,
        updatedAt: new Date().toISOString()
    };
    await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
    await fs.rename(tmpPath, cpPath);
}

export async function ensureDatasetPublishedSnapshot(
    queryFn,
    repoId,
    { hasRepoFiles, poolImpl = null, seedLegacyFn = seedLegacyBaselineSnapshotIfNeeded } = {}
) {
    let repoFilesExists = hasRepoFiles;
    if (repoFilesExists === undefined) {
        const regRes = await queryFn(`SELECT to_regclass('public.repo_files') AS tbl`);
        repoFilesExists = Boolean(regRes?.rows?.[0]?.tbl);
    }
    if (!repoFilesExists) {
        return { hasRepoFiles: false, snapshotId: null };
    }

    if (poolImpl) {
        const client = await poolImpl.connect();
        let rollbackErr = null;
        try {
            await client.query('BEGIN');
            await client.query(`SELECT pg_advisory_xact_lock(hashtext('krusch_git_repo_publish'), $1::int)`, [repoId]);
            await seedLegacyFn(poolImpl, repoId, { client });
            const repoRes = await client.query(
                `SELECT active_snapshot_id FROM repositories WHERE id = $1 FOR UPDATE`,
                [repoId]
            );
            let snapshotId = repoRes?.rows?.[0]?.active_snapshot_id ?? null;
            if (snapshotId == null) {
                const snapRes = await client.query(
                    `INSERT INTO repo_snapshots (repository_id, status, published_at)
                     VALUES ($1, 'published', CURRENT_TIMESTAMP)
                     RETURNING id`,
                    [repoId]
                );
                const createdId = snapRes?.rows?.[0]?.id;
                const updRes = await client.query(
                    `UPDATE repositories
                        SET active_snapshot_id = COALESCE(active_snapshot_id, $2)
                      WHERE id = $1
                      RETURNING active_snapshot_id`,
                    [repoId, createdId]
                );
                snapshotId = updRes?.rows?.[0]?.active_snapshot_id ?? createdId;
            }
            await client.query('COMMIT');
            return { hasRepoFiles: true, snapshotId };
        } catch (err) {
            try {
                await client.query('ROLLBACK');
            } catch (rbErr) {
                rollbackErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
                console.error(`[HF Snapshot] Rollback failed for repo ${repoId}: ${rollbackErr.message}`);
            }
            throw err;
        } finally {
            client.release(rollbackErr || undefined);
        }
    }

    const repoRes = await queryFn(`SELECT active_snapshot_id FROM repositories WHERE id = $1`, [repoId]);
    let snapshotId = repoRes?.rows?.[0]?.active_snapshot_id ?? null;
    if (snapshotId == null) {
        const snapRes = await queryFn(
            `INSERT INTO repo_snapshots (repository_id, status, published_at)
             VALUES ($1, 'published', CURRENT_TIMESTAMP)
             RETURNING id`,
            [repoId]
        );
        const createdId = snapRes?.rows?.[0]?.id;
        const updRes = await queryFn(
            `UPDATE repositories
                SET active_snapshot_id = COALESCE(active_snapshot_id, $2)
              WHERE id = $1
              RETURNING active_snapshot_id`,
            [repoId, createdId]
        );
        snapshotId = updRes?.rows?.[0]?.active_snapshot_id ?? createdId;
    }
    return { hasRepoFiles: true, snapshotId };
}

// ── Row formatters ──────────────────────────────────────────────────────────────
// Each dataset has different column names. These formatters extract a coherent
// text blob + filename from the raw row object.

const FORMATTERS = {
    // SWE-bench: problem_statement + patch
    'princeton-nlp/SWE-bench': (row) => {
        const { instance_id, problem_statement, patch, repo } = row;
        if (!patch || !problem_statement) return null;
        const text = `Repository: ${repo}\nIssue: ${instance_id}\n\nProblem Statement:\n${problem_statement}\n\nResolution Patch:\n${patch}`;
        return { text, fileName: `${instance_id}.md`, id: instance_id };
    },

    // CommitPackFT: commit message (instruction) + code diff
    'bigcode/commitpackft': (row) => {
        const { subject, message, old_contents, new_contents, old_file, new_file } = row;
        const instruction = message || subject || '';
        if (!instruction || (!old_contents && !new_contents)) return null;
        const text = `Commit Message:\n${instruction}\n\nFile: ${new_file || old_file || 'unknown'}\n\nBefore:\n${(old_contents || '(new file)').substring(0, 4000)}\n\nAfter:\n${(new_contents || '(deleted)').substring(0, 4000)}`;
        const id = crypto.createHash('md5').update(text.substring(0, 500)).digest('hex').substring(0, 12);
        return { text, fileName: `commit_${id}.md`, id: `commit_${id}` };
    },

    // CodeSearchNet: function code + docstring
    'code-search-net/code_search_net': (row) => {
        const { func_code_string, func_documentation_string, func_name, language } = row;
        if (!func_code_string) return null;
        const doc = func_documentation_string || '(no documentation)';
        const text = `Language: ${language || 'unknown'}\nFunction: ${func_name || 'anonymous'}\n\nDocumentation:\n${doc}\n\nCode:\n${func_code_string}`;
        const id = crypto.createHash('md5').update(func_code_string.substring(0, 500)).digest('hex').substring(0, 12);
        return { text, fileName: `${func_name || id}.md`, id };
    },

    // SWE-bench Verified: same format as SWE-bench
    'princeton-nlp/SWE-bench_Verified': (row) => FORMATTERS['princeton-nlp/SWE-bench'](row),

    // Glaive Function Calling v2: system prompt with tool defs + multi-turn chat
    'glaiveai/glaive-function-calling-v2': (row) => {
        const { system, chat } = row;
        if (!chat) return null;
        const text = `${system || ''}\n\n${chat}`.substring(0, 8000);
        const id = crypto.createHash('md5').update(chat.substring(0, 500)).digest('hex').substring(0, 12);
        return { text, fileName: `fc_${id}.md`, id: `fc_${id}` };
    },

    // Arcee Agent Data: multi-turn conversation trajectories
    'arcee-ai/agent-data': (row) => {
        const { conversations, dataset } = row;
        if (!conversations || !Array.isArray(conversations) || conversations.length === 0) return null;
        const text = conversations.map(c => `[${(c.from || 'unknown').toUpperCase()}]\n${c.value}`).join('\n\n');
        const id = crypto.createHash('md5').update(text.substring(0, 500)).digest('hex').substring(0, 12);
        return { text: text.substring(0, 8000), fileName: `agent_${id}.md`, id: `agent_${id}` };
    },

    // LeetCode Dataset: problem + solution + explanation
    'newfacade/LeetCodeDataset': (row) => {
        const { task_id, difficulty, tags, problem_description, completion, response } = row;
        if (!problem_description || !completion) return null;
        const tagStr = Array.isArray(tags) ? tags.join(', ') : '';
        const text = `# ${task_id} [${difficulty}]\nTags: ${tagStr}\n\nProblem:\n${problem_description}\n\nSolution:\n${completion}\n\nExplanation:\n${(response || '').substring(0, 3000)}`;
        return { text: text.substring(0, 8000), fileName: `lc_${task_id}.md`, id: `lc_${task_id}` };
    }
};

// Generic fallback: concatenate all string values
function genericFormatter(row) {
    const parts = [];
    let id = '';
    for (const [key, val] of Object.entries(row)) {
        if (typeof val === 'string' && val.length > 0) {
            parts.push(`${key}: ${val.substring(0, 3000)}`);
            if (!id && val.length > 5) id = crypto.createHash('md5').update(val.substring(0, 200)).digest('hex').substring(0, 12);
        }
    }
    if (parts.length === 0) return null;
    return { text: parts.join('\n\n'), fileName: `row_${id}.md`, id };
}

export async function processRow(rowObj, repoId, datasetSlug, formatter, options = {}) {
    const queryFn = options.queryFn || query;
    const embedFn = options.embedFn || getEmbedding;
    const activeModel = options.activeModel || getActiveEmbedModel();
    const snapshotId = options.snapshotId ?? null;
    const hasRepoFiles = options.hasRepoFiles === true;
    const rowIndex = options.rowIndex ?? null;

    const parsed = formatter(rowObj);
    if (!parsed) return { status: 'skipped' };

    const { text, id } = parsed;
    const contentBuffer = Buffer.from(text, 'utf-8');
    const blobHash = hashContent(contentBuffer);
    const safeFileName = buildSanitizedDatasetFilename({ id, rowIndex, blobHash });
    const safeDatasetSlug = String(datasetSlug || 'dataset').replace(/\0/g, '').replace(/\.\.+/g, '_').replace(/[/\\]+/g, '_');
    const filePath = `datasets/${safeDatasetSlug}/${safeFileName}`;

    const existing = await queryFn(`SELECT id FROM blobs WHERE id = $1`, [blobHash]);
    if (existing.rows.length > 0) {
        await queryFn(`UPDATE blobs SET last_seen_at = CURRENT_TIMESTAMP WHERE id = $1`, [blobHash]);
    } else {
        let embeddingStr = null;
        const embedText = text.substring(0, MAX_EMBED_CHARS);

        if (embedText.length > 20) {
            console.log(`[Embed] ${id}`);
            const vector = await embedFn(embedText);
            if (vector) {
                embeddingStr = `[${vector.join(',')}]`;
            }
        }

        if (embeddingStr) {
            await queryFn(
                `INSERT INTO blobs (id, repository_id, content, size, file_name, file_path, embedding, embed_model, storage_mode)
                 VALUES ($1, $2, $3, $4, $5, $6, $7::vector, $8, 'inline')
                 ON CONFLICT (id) DO NOTHING`,
                [blobHash, repoId, contentBuffer, contentBuffer.length, safeFileName, filePath, embeddingStr, activeModel]
            );
        } else {
            await queryFn(
                `INSERT INTO blobs (id, repository_id, content, size, file_name, file_path, storage_mode)
                 VALUES ($1, $2, $3, $4, $5, $6, 'inline')
                 ON CONFLICT (id) DO NOTHING`,
                [blobHash, repoId, contentBuffer, contentBuffer.length, safeFileName, filePath]
            );
        }
    }

    if (hasRepoFiles && snapshotId != null) {
        await queryFn(
            `INSERT INTO repo_files (repository_id, file_path, file_name, blob_id, snapshot_id, last_seen_at)
             VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
             ON CONFLICT (repository_id, file_path) DO UPDATE SET
                 file_name = EXCLUDED.file_name,
                 blob_id = EXCLUDED.blob_id,
                 snapshot_id = EXCLUDED.snapshot_id,
                 last_seen_at = CURRENT_TIMESTAMP`,
            [repoId, filePath, safeFileName, blobHash, snapshotId]
        );
    }

    return { status: existing.rows.length > 0 ? 'deduped' : 'inserted', blobHash, filePath, fileName: safeFileName };
}

export async function importDatasetBatches({
    dataset,
    config,
    split,
    limit,
    concurrent,
    initialOffset = 0,
    repoId,
    datasetSlug,
    formatter,
    hasRepoFiles = false,
    snapshotId = null,
    batchSize = 100,
    retryDelayMs = 30_000,
    checkpointDir = CHECKPOINT_DIR,
    fetchRowsFn = fetchDatasetRows,
    processRowFn = processRow
}) {
    let offset = initialOffset;
    let totalProcessed = 0;
    let failedRows = 0;
    let fetchFailed = false;
    const startTime = Date.now();

    while (totalProcessed < limit) {
        const fetchCount = Math.min(batchSize, limit - totalProcessed);
        console.log(`Fetching offset ${offset}, length ${fetchCount}...`);

        let rows = [];
        try {
            rows = await fetchRowsFn(dataset, config, split, offset, fetchCount);
        } catch (e) {
            console.error(`API Error: ${e.message}. Retrying in ${Math.round(retryDelayMs / 1000)}s...`);
            if (retryDelayMs > 0) {
                await new Promise(r => setTimeout(r, retryDelayMs));
            }
            try {
                rows = await fetchRowsFn(dataset, config, split, offset, fetchCount);
            } catch (e2) {
                console.error(`Retry failed: ${e2.message}. Stopping.`);
                fetchFailed = true;
                break;
            }
        }

        if (rows.length === 0) {
            console.log("No more rows returned by API. Dataset complete.");
            break;
        }

        // Process concurrently and inspect every settled outcome
        for (let i = 0; i < rows.length; i += concurrent) {
            const chunk = rows.slice(i, i + concurrent);
            const settled = await Promise.allSettled(
                chunk.map((r, j) => processRowFn(r.row, repoId, datasetSlug, formatter, {
                    rowIndex: offset + i + j,
                    hasRepoFiles,
                    snapshotId
                }))
            );
            for (const outcome of settled) {
                if (outcome.status === 'rejected') {
                    failedRows++;
                    console.error(`Failed processing dataset row: ${outcome.reason?.message || outcome.reason}`);
                }
            }
        }

        totalProcessed += rows.length;
        offset += rows.length;

        // Only advance the persisted checkpoint watermark while the run remains contiguously failure-free
        if (failedRows === 0) {
            await writeCheckpointOffset(dataset, config, split, offset, { checkpointDir });
        }

        // Progress report every 500 rows
        if (totalProcessed % 500 < batchSize) {
            const elapsedMs = Math.max(1, Date.now() - startTime);
            const elapsed = (elapsedMs / 1000 / 60).toFixed(1);
            const rate = (totalProcessed / elapsedMs * 60000).toFixed(0);
            console.log(`── Progress: ${totalProcessed.toLocaleString()} rows | ${elapsed} min | ${rate} rows/min | failed=${failedRows} ──`);
        }
    }

    return { totalProcessed, failedRows, fetchFailed, offset, startTime };
}

async function main() {
    let opts;
    try {
        opts = parseArgs();
    } catch (argErr) {
        console.error(`❌ ${argErr.message}`);
        process.exit(1);
    }
    const { dataset, config, split, limit, concurrent, offset: cliOffset } = opts;

    // Build a unique repo name from full (dataset, config, split) tuple including owner
    const repoName = buildDatasetRepoName(dataset, config, split);

    const datasetSlug = dataset.replace(/[/\\]+/g, '_');

    console.log(`\n╔══════════════════════════════════════════════════╗`);
    console.log(`║  Hugging Face Dataset Ingestion Tool             ║`);
    console.log(`╚══════════════════════════════════════════════════╝`);
    console.log(`  Dataset:     ${dataset}`);
    console.log(`  Config:      ${config}`);
    console.log(`  Split:       ${split}`);
    console.log(`  Limit:       ${limit.toLocaleString()}`);
    console.log(`  Concurrency: ${concurrent}`);
    console.log(`  Repo Name:   ${repoName}`);
    console.log('');

    // Select formatter
    const formatter = FORMATTERS[dataset] || genericFormatter;
    if (!FORMATTERS[dataset]) {
        console.warn(`⚠ No custom formatter for "${dataset}". Using generic key:value concatenation.`);
    }

    // Atomic Get or Create Repo (prevents concurrent first-import UNIQUE race)
    const repoRes = await query(
        `INSERT INTO repositories (name, description)
         VALUES ($1, $2)
         ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [repoName, `HF dataset: ${dataset} (config: ${config}, split: ${split})`]
    );
    const repoId = repoRes.rows[0].id;

    // Ensure repo_files membership targets an active published snapshot when migration 006 is active,
    // seeding a legacy baseline snapshot first when pre-existing blobs exist.
    const { hasRepoFiles, snapshotId } = await ensureDatasetPublishedSnapshot(query, repoId, { poolImpl: pool });

    // Resolve source-offset checkpoint (explicit --offset or persisted cursor, not raw blob count)
    const initialOffset = cliOffset !== null ? cliOffset : await readCheckpointOffset(dataset, config, split);
    if (cliOffset !== null) {
        console.log(`Starting from explicit --offset: ${initialOffset}`);
    } else if (initialOffset > 0) {
        console.log(`Resuming from checkpoint offset: ${initialOffset}`);
    } else {
        const blobRes = await query(`SELECT count(*)::int as count FROM blobs WHERE repository_id = $1`, [repoId]);
        const existingCount = Number(blobRes?.rows?.[0]?.count || 0);
        if (existingCount > 0) {
            console.warn(`⚠ Found ${existingCount} existing blobs for ${repoName} without a checkpoint file. Starting from offset 0 (pass --offset=N to resume from a specific source row).`);
        }
    }

    const { totalProcessed, failedRows, fetchFailed, startTime } = await importDatasetBatches({
        dataset,
        config,
        split,
        limit,
        concurrent,
        initialOffset,
        repoId,
        datasetSlug,
        formatter,
        hasRepoFiles,
        snapshotId
    });

    const totalTime = ((Date.now() - startTime) / 1000 / 60).toFixed(1);
    if (failedRows > 0 || fetchFailed) {
        console.error(`\n⚠ Import finished with errors! Processed ${totalProcessed.toLocaleString()} rows in ${totalTime} min (failedRows=${failedRows}, fetchFailed=${fetchFailed}).`);
        process.exitCode = 1;
    } else {
        console.log(`\n✅ Import complete! Processed ${totalProcessed.toLocaleString()} rows in ${totalTime} min.`);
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
