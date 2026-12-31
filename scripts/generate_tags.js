#!/usr/bin/env node
/**
 * Generate summaries and tags for external repo blobs using the 3rd Chair local LLM
 * (gemma4:e2b) with optional 1st Chair System-1 classifier approve/deny verification
 * (vllm-d3:q4_k_m @ /v1/systemone).
 *
 * Usage:
 *   node scripts/generate_tags.js --all-external
 *   node scripts/generate_tags.js --project=langchainjs
 *   node scripts/generate_tags.js --project=ai --limit=500
 *   node scripts/generate_tags.js --project=ai --no-verify
 */
import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { pool } from '../db/pool.js';
import {
    resolveTagModel,
    resolveTagHost,
    resolveSystemOneConfig,
    resolveSecondChairConfig,
    probeOllamaModel,
    probeSystemOne,
    createChairVerifierPool,
    generateVerifiedTags
} from '../config/ollama.js';

export const OLLAMA_HOST = resolveTagHost();
export const MODEL = resolveTagModel();
const CONCURRENCY = Math.max(1, parseInt(process.env.TAG_CONCURRENCY || '2', 10) || 2);

// Repos that benefit from tagging
const EXTERNAL_REPOS = new Set([
    'langchainjs', 'ai', 'typescript-sdk', 'mcp-servers',
    'mastra', 'langgraphjs', 'openai-node', 'generative-ai-js',
    'LlamaIndexTS', 'voltagent',
    'langchain', 'agent-framework', 'ai-agents-for-beginners',
    'goose-repo', 'generative-ai', 'openai-cookbook',
    'beeai-framework', 'GenAI_Agents'
]);

const SYSTEM_PROMPT = `You are a code librarian. Given a source code file, output a JSON object with:
- "summary": A single sentence (max 120 chars) describing what this file does. Be specific about the technology, pattern, or feature.
- "tags": An array of 3-5 lowercase tags categorizing the file (e.g. "streaming", "agent", "tool-calling", "rag", "vector-store", "middleware", "test", "config", "react", "express").

Rules:
- Summary must be actionable and specific (not "This file contains code")
- Tags should help a developer find this file when searching for patterns
- Output ONLY valid JSON, no markdown fences, no explanation

Example output:
{"summary":"Express middleware for JWT authentication with role-based access control","tags":["auth","jwt","middleware","express","rbac"]}`;

const OPERATIONAL_VERIFIER_REASONS = new Set([
    'systemone_error',
    'invalid_systemone_response',
    'second_chair_error',
    'second_chair_busy',
    'verifier_unavailable',
    'verifier_disabled'
]);

export function classifyTagOutcome(outcome) {
    if (!outcome) return 'failed';
    if ((outcome.status === 'approved' || outcome.status === 'unverified') && outcome.result) {
        return 'processed';
    }
    const v = outcome.verification;
    const reason = outcome.reason || outcome.errorReason || v?.reason || v?.errorReason;
    if (
        outcome.isOperationalError === true ||
        v?.isOperationalError === true ||
        (reason && OPERATIONAL_VERIFIER_REASONS.has(reason))
    ) {
        return 'failed';
    }
    if (outcome.status === 'denied') return 'denied';
    return 'failed';
}

export async function detectRepoFilesTable(queryFn = (sql, params) => pool.query(sql, params)) {
    try {
        const regRes = await queryFn(`SELECT to_regclass('public.repo_files') AS tbl`);
        return Boolean(regRes?.rows?.[0]?.tbl);
    } catch (err) {
        console.error(`[ExternalTagger] Failed probing public.repo_files: ${err.message}`);
        throw err;
    }
}

export function buildExternalTagQuery({
    projectFilter = null,
    allExternal = false,
    limit = null,
    useRepoFiles = false
} = {}) {
    const params = [];
    let repoClause = '';
    if (projectFilter) {
        params.push(projectFilter);
        repoClause = ` AND r.name = $${params.length}`;
    } else if (allExternal) {
        params.push([...EXTERNAL_REPOS]);
        repoClause = ` AND r.name = ANY($${params.length})`;
    }

    let queryText;
    if (useRepoFiles) {
        queryText = `
            WITH candidates AS (
                SELECT rf.blob_id AS id, b.content, rf.file_name, b.size, r.name AS repo_name
                FROM repo_files rf
                JOIN blobs b ON b.id = rf.blob_id
                JOIN repositories r ON r.id = rf.repository_id
                WHERE r.active_snapshot_id IS NOT NULL
                  AND rf.snapshot_id = r.active_snapshot_id
                  AND b.summary IS NULL
                  AND b.content IS NOT NULL
                  AND b.size > 30
                  AND b.size < 50000${repoClause}
                UNION ALL
                SELECT b.id, b.content, b.file_name, b.size, r.name AS repo_name
                FROM blobs b
                JOIN repositories r ON r.id = b.repository_id
                WHERE r.active_snapshot_id IS NULL
                  AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                  AND b.summary IS NULL
                  AND b.content IS NOT NULL
                  AND b.size > 30
                  AND b.size < 50000${repoClause}
            )
            SELECT id, content, file_name, size, repo_name
            FROM candidates
            ORDER BY
                CASE WHEN file_name ~ '\\.(ts|js|tsx|jsx|py|md)$' THEN 0 ELSE 1 END,
                size ASC`;
    } else {
        queryText = `
            SELECT b.id, b.content, b.file_name, b.size, r.name as repo_name
            FROM blobs b
            JOIN repositories r ON b.repository_id = r.id
            WHERE b.summary IS NULL
              AND b.content IS NOT NULL
              AND b.size > 30
              AND b.size < 50000${repoClause}
            ORDER BY
                CASE WHEN b.file_name ~ '\\.(ts|js|tsx|jsx|py|md)$' THEN 0 ELSE 1 END,
                b.size ASC`;
    }

    if (limit) {
        params.push(limit);
        queryText += ` LIMIT $${params.length}`;
    }

    return { queryText, params };
}

/**
 * Call Ollama generate endpoint (with optional System-1 approve/deny verification).
 */
export async function generateTags(content, fileName, options = {}) {
    return generateVerifiedTags({
        content,
        fileName,
        systemPrompt: SYSTEM_PROMPT,
        host: options.host || OLLAMA_HOST,
        model: options.model || MODEL,
        maxChars: 2500,
        maxTags: 8,
        numPredict: 250,
        timeoutMs: options.timeoutMs ?? 30_000,
        verifier: options.verifier || null,
        maxRetries: options.maxRetries ?? 1,
        fetchImpl: options.fetchImpl || globalThis.fetch
    });
}

/**
 * Process blobs in batches with concurrency control
 */
async function processBatch(blobs, verifier) {
    let processed = 0;
    let skipped = 0;
    let denied = 0;
    let failed = 0;
    const startTime = Date.now();

    const logInterval = setInterval(() => {
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        const rate = processed > 0 ? (processed / (Date.now() - startTime) * 1000).toFixed(2) : '0';
        const pct = ((processed + skipped + denied + failed) / blobs.length * 100).toFixed(1);
        console.log(`[${elapsed}s] Tagged: ${processed} | Denied: ${denied} | Skipped: ${skipped} | Failed: ${failed} | Progress: ${pct}% | Rate: ${rate}/s`);
    }, 30_000);
    logInterval.unref?.();

    // Process with concurrency limiter (deduplicated by blob.id)
    const seenIds = new Set();
    const queue = [];
    for (const blob of blobs) {
        if (!blob || blob.id == null) continue;
        const key = String(blob.id);
        if (seenIds.has(key)) continue;
        seenIds.add(key);
        queue.push(blob);
    }
    const workers = Array.from({ length: CONCURRENCY }, async () => {
        while (queue.length > 0) {
            const blob = queue.shift();
            if (!blob) break;

            const content = typeof blob.content === 'string'
                ? blob.content
                : blob.content?.toString('utf-8');

            if (!content || content.length < 30) {
                skipped++;
                continue;
            }

            // Skip binary-looking content
            if (/[\x00-\x08\x0e-\x1f]/.test(content.substring(0, 200))) {
                skipped++;
                continue;
            }

            try {
                const outcome = await generateTags(content, blob.file_name || 'unknown', { verifier });
                const classification = classifyTagOutcome(outcome);
                if (classification === 'processed') {
                    const taggedSummary = `${outcome.result.summary} [${outcome.result.tags.join(', ')}]`;
                    const updRes = await pool.query(
                        `UPDATE blobs SET summary = $1 WHERE id = $2 AND summary IS NULL`,
                        [taggedSummary, blob.id]
                    );
                    if ((updRes?.rowCount ?? updRes?.rows?.length ?? 0) > 0) {
                        processed++;
                    } else {
                        skipped++;
                    }
                } else if (classification === 'denied') {
                    denied++;
                    if (denied <= 5) {
                        const v = outcome.verification || {};
                        console.warn(`Denied ${blob.file_name}: reason=${v.reason} approve=${Number(v.approveProb || 0).toFixed(2)} grounded=${Number(v.groundedProb || 0).toFixed(2)}`);
                    }
                } else {
                    failed++;
                    if (failed <= 5) {
                        const v = outcome?.verification || {};
                        console.warn(`Failed ${blob.file_name}: reason=${outcome?.reason || outcome?.errorReason || v.reason || v.errorReason || outcome?.status}`);
                    }
                }
            } catch (e) {
                failed++;
                if (failed <= 5) console.warn(`Error on ${blob.file_name}: ${e.message}`);
            }
        }
    });

    try {
        await Promise.all(workers);
    } finally {
        clearInterval(logInterval);
    }

    const totalTime = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`\nDone: ${processed} tagged, ${denied} denied, ${skipped} skipped, ${failed} failed (${totalTime}s)`);
    return { processed, denied, skipped, failed };
}

async function main() {
    const args = process.argv.slice(2);
    const projectFlag = args.find(a => a.startsWith('--project='));
    const projectFilter = projectFlag ? projectFlag.split('=')[1] : null;
    const allExternal = args.includes('--all-external');
    const noVerify = args.includes('--no-verify');
    const noSecondChair = args.includes('--no-second-chair');
    const limitFlag = args.find(a => a.startsWith('--limit='));
    let limit = null;
    if (limitFlag !== undefined) {
        const rawLimit = limitFlag.slice('--limit='.length).trim();
        if (!/^\d+$/.test(rawLimit) || parseInt(rawLimit, 10) <= 0) {
            console.error(`Invalid --limit value "${rawLimit}": expected a positive integer.`);
            await pool.end();
            process.exit(1);
        }
        limit = parseInt(rawLimit, 10);
    }

    if (!projectFilter && !allExternal) {
        console.log('\nUsage: --project=NAME or --all-external [--limit=N] [--no-verify] [--no-second-chair]');
        console.log('Available:', [...EXTERNAL_REPOS].join(', '));
        await pool.end();
        return;
    }

    console.log('PG-Git Tag Generator');
    console.log('====================');
    console.log(`Model: ${MODEL} @ ${OLLAMA_HOST}`);
    console.log(`Concurrency: ${CONCURRENCY}`);

    // Verify Ollama connectivity and model availability
    const ollamaProbe = await probeOllamaModel(OLLAMA_HOST, MODEL);
    if (!ollamaProbe.reachable) {
        console.error(`Cannot reach Ollama at ${OLLAMA_HOST}: ${ollamaProbe.error}`);
        process.exit(1);
    }
    if (!ollamaProbe.hasModel) {
        console.error(`Model '${MODEL}' not installed on Ollama at ${OLLAMA_HOST}. Available: ${ollamaProbe.models.join(', ') || 'none'}`);
        process.exit(1);
    }
    console.log(`Ollama: connected ✓ (${MODEL})`);

    // Configure optional 1st Chair System-1 + idle-aware 2nd Chair Qwen4 verifier pool
    const sysOne = resolveSystemOneConfig();
    const secondChair = resolveSecondChairConfig();
    const effectiveMode = noVerify ? 'off' : sysOne.mode;
    let systemOneCfg = { enabled: false };
    let secondChairCfg = { enabled: false };
    if (effectiveMode !== 'off') {
        const sysOneProbe = await probeSystemOne(sysOne.endpoint, sysOne.model);
        if (sysOneProbe.reachable && sysOneProbe.hasModel) {
            systemOneCfg = {
                enabled: true,
                endpoint: sysOne.endpoint,
                model: sysOne.model,
                minApproveProb: sysOne.minApproveProb,
                minGroundedProb: sysOne.minGroundedProb
            };
            console.log(`System-1 Classifier: ${sysOne.model} @ ${sysOne.endpoint} ✓ (mode=${effectiveMode})`);
        } else {
            const detail = !sysOneProbe.reachable
                ? sysOneProbe.error
                : `model '${sysOne.model}' not loaded (found: ${sysOneProbe.models.join(', ') || 'none'})`;
            if (effectiveMode === 'strict') {
                console.error(`System-1 classifier required (TAG_VERIFY_SYSTEM_ONE=strict) but unavailable at ${sysOne.endpoint}: ${detail}`);
                process.exit(1);
            }
            console.warn(`System-1 classifier unavailable at ${sysOne.endpoint} (${detail}); continuing without D3.`);
        }

        if (!noSecondChair && secondChair.mode !== 'off') {
            const q4Probe = await probeSystemOne(secondChair.endpoint, secondChair.model);
            if (q4Probe.reachable && q4Probe.hasModel) {
                secondChairCfg = {
                    enabled: true,
                    endpoint: secondChair.endpoint,
                    model: secondChair.model,
                    minGroundedProb: secondChair.minGroundedProb
                };
                console.log(`2nd Chair Verifier: ${secondChair.model} @ ${secondChair.endpoint} ✓ (idle-aware)`);
            } else {
                const detail = !q4Probe.reachable
                    ? q4Probe.error
                    : `model '${secondChair.model}' not loaded (found: ${q4Probe.models.join(', ') || 'none'})`;
                console.warn(`2nd Chair verifier unavailable at ${secondChair.endpoint} (${detail}); ${systemOneCfg.enabled ? 'continuing with D3 only.' : 'continuing unverified.'}`);
            }
        }
    } else {
        console.log('System-1 Classifier: DISABLED');
    }

    const verifier = (systemOneCfg.enabled || secondChairCfg.enabled)
        ? createChairVerifierPool({ systemOne: systemOneCfg, secondChair: secondChairCfg })
        : { enabled: false };

    if (projectFilter) console.log(`Filter: project=${projectFilter}`);
    else if (allExternal) console.log('Filter: all external repos');
    if (limit) console.log(`Limit: ${limit}`);

    const useRepoFiles = await detectRepoFilesTable((sql, p) => pool.query(sql, p));
    const { queryText, params } = buildExternalTagQuery({
        projectFilter,
        allExternal,
        limit,
        useRepoFiles
    });

    const result = await pool.query(queryText, params);
    console.log(`Found ${result.rows.length} blobs to tag.\n`);

    if (result.rows.length === 0) {
        console.log('Nothing to tag!');
        await pool.end();
        return;
    }

    const stats = await processBatch(result.rows, verifier);
    await pool.end();
    if (stats.failed > 0) {
        process.exitCode = 1;
    }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
    main().catch(e => {
        console.error('Fatal:', e);
        process.exit(1);
    });
}
