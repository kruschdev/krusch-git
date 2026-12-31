#!/usr/bin/env node
/**
 * Advanced Homelab Tag & Summary Optimizer.
 * Reads pointer-based local monorepo files on the fly and generates rich semantic summaries
 * and developer tags using 3rd Chair gemma4:e2b with a 1st Chair vllm-d3:q4_k_m System-1
 * approve/deny verification gate.
 *
 * Usage:
 *   node scripts/generate_homelab_tags.js --repo=berean
 *   node scripts/generate_homelab_tags.js --all
 *   node scripts/generate_homelab_tags.js --repo=krusch-git --limit=25
 *   node scripts/generate_homelab_tags.js --repo=krusch-git --no-verify
 */

import 'dotenv/config';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { pool } from '../db/pool.js';
import { readPrefixAndHashHandle } from '../lib/hash.js';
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const OLLAMA_HOST = resolveTagHost();
export const MODEL = resolveTagModel();
const CONCURRENCY = Math.max(1, parseInt(process.env.TAG_CONCURRENCY || '2', 10) || 2);
const MONOREPO_ROOT = process.env.MONOREPO_ROOT || path.resolve(__dirname, '../../..');

export const CORE_PRIORITY_REPOS = [
    'krusch-git',
    'lib',
    'krusch-context-mcp',
    'krusch-stack',
    'jean-sre',
    'hydrascope',
    'krusch-grounded-harness',
    'krusch-cascade-router',
    'scripts',
    'krusch-companion',
    'roughin-platform'
];

export const EXCLUDED_ALL_REPOS = [
    'homelab',
    'vllm', 'vllm-hermes', 'cult-ui', 'express', 'dbos-worker',
    'TheAgentCompany', 'BitNet', 'NeoVertex1', 'tabbyAPI', 'Brain3',
    'searxng', 'LEANN', 'agent-toolkit-for-aws',
    'langchainjs', 'ai', 'typescript-sdk', 'mcp-servers', 'mastra', 'langgraphjs',
    'openai-node', 'generative-ai-js', 'LlamaIndexTS', 'voltagent', 'langchain',
    'agent-framework', 'ai-agents-for-beginners', 'goose-repo', 'generative-ai',
    'openai-cookbook', 'beeai-framework', 'GenAI_Agents'
];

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
        console.error(`[Tagger] Failed probing public.repo_files: ${err.message}`);
        throw err;
    }
}

export function buildHomelabTagQuery({ repoFilter = null, limit = null, useRepoFiles = false } = {}) {
    const params = [];
    let repoClause = '';
    let orderClause = '';
    let priorityRankExpr = '0';
    let rowPriorityOrder = 'b.size ASC, b.repo_name ASC, b.file_path ASC';

    if (repoFilter) {
        params.push(repoFilter);
        repoClause = ` AND r.name = $${params.length}`;
        orderClause = `ORDER BY b.size ASC, b.id ASC, b.repo_name ASC, b.file_path ASC`;
    } else {
        params.push(EXCLUDED_ALL_REPOS);
        repoClause = ` AND r.name != ALL($${params.length})`;
        params.push(CORE_PRIORITY_REPOS);
        const priorityIdx = params.length;
        priorityRankExpr = `MIN(CASE WHEN b.repo_name = ANY($${priorityIdx}) THEN 0 ELSE 1 END)`;
        rowPriorityOrder = `CASE WHEN b.repo_name = ANY($${priorityIdx}) THEN 0 ELSE 1 END, b.size ASC, b.repo_name ASC, b.file_path ASC`;
        orderClause = `ORDER BY ${rowPriorityOrder}, b.id ASC`;
    }

    const latestCteBody = useRepoFiles
        ? `
            SELECT rf.blob_id AS id,
                   rf.file_name,
                   rf.file_path,
                   b.size,
                   b.summary,
                   r.name AS repo_name
            FROM repo_files rf
            JOIN blobs b ON b.id = rf.blob_id
            JOIN repositories r ON r.id = rf.repository_id
            WHERE r.active_snapshot_id IS NOT NULL
              AND rf.snapshot_id = r.active_snapshot_id
              AND rf.file_name ~ '\\.(js|ts|jsx|tsx|py|sql|sh)$'${repoClause}
            UNION ALL
            (SELECT DISTINCT ON (b.repository_id, b.file_path)
                   b.id,
                   b.file_name,
                   b.file_path,
                   b.size,
                   b.summary,
                   r.name AS repo_name
            FROM blobs b
            JOIN repositories r ON r.id = b.repository_id
            WHERE r.active_snapshot_id IS NULL
              AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
              AND b.file_path IS NOT NULL
              AND b.file_name ~ '\\.(js|ts|jsx|tsx|py|sql|sh)$'${repoClause}
            ORDER BY b.repository_id, b.file_path, COALESCE(b.last_seen_at, b.created_at) DESC NULLS LAST, b.id DESC)
        `
        : `
            SELECT DISTINCT ON (b.repository_id, b.file_path)
                b.id,
                b.file_name,
                b.file_path,
                b.size,
                b.summary,
                r.name AS repo_name
            FROM blobs b
            JOIN repositories r ON b.repository_id = r.id
            WHERE b.file_path IS NOT NULL
              AND b.file_name ~ '\\.(js|ts|jsx|tsx|py|sql|sh)$'${repoClause}
            ORDER BY b.repository_id, b.file_path, COALESCE(b.last_seen_at, b.created_at) DESC NULLS LAST, b.id DESC
        `;

    const parsedLimit = Number(limit);
    const hasLimit = Number.isInteger(parsedLimit) && parsedLimit > 0;
    let queryText;
    if (hasLimit) {
        params.push(parsedLimit);
        const limitIdx = params.length;
        queryText = `
        WITH latest_blobs AS (
            ${latestCteBody}
        ),
        eligible_blobs AS (
            SELECT b.id, b.file_name, b.file_path, b.size, b.summary, b.repo_name
            FROM latest_blobs b
            WHERE b.size >= 40
              AND b.size < 50000
              AND (
                b.summary IS NULL
                OR b.summary LIKE E'%\\n%'
                OR b.summary ~ '^(#!/|import |export |const |let |var |function |class |from |def |//|/\\*|#|\\{|\\[)'
                OR b.summary !~ ' \\[[a-z0-9_.+-]+(,\\s*[a-z0-9_.+-]+)*\\]$'
            )
        ),
        selected_blobs AS (
            SELECT b.id,
                   ${priorityRankExpr} AS priority_rank,
                   MIN(b.size) AS sort_size
            FROM eligible_blobs b
            GROUP BY b.id
            ORDER BY priority_rank ASC, sort_size ASC, b.id ASC
            LIMIT $${limitIdx}
        )
        SELECT b.id, b.file_name, b.file_path, b.size, b.summary, b.repo_name
        FROM eligible_blobs b
        JOIN selected_blobs sb ON sb.id = b.id
        ORDER BY sb.priority_rank ASC, sb.sort_size ASC, b.id ASC, ${rowPriorityOrder}
    `;
    } else {
        queryText = `
        WITH latest_blobs AS (
            ${latestCteBody}
        ),
        eligible_blobs AS (
            SELECT b.id, b.file_name, b.file_path, b.size, b.summary, b.repo_name
            FROM latest_blobs b
            WHERE b.size >= 40
              AND b.size < 50000
              AND (
                b.summary IS NULL
                OR b.summary LIKE E'%\\n%'
                OR b.summary ~ '^(#!/|import |export |const |let |var |function |class |from |def |//|/\\*|#|\\{|\\[)'
                OR b.summary !~ ' \\[[a-z0-9_.+-]+(,\\s*[a-z0-9_.+-]+)*\\]$'
            )
        )
        SELECT b.id, b.file_name, b.file_path, b.size, b.summary, b.repo_name
        FROM eligible_blobs b
        ${orderClause}
    `;
    }

    return { queryText, params };
}

const SYSTEM_PROMPT = `You are an elite code architect and librarian. Given a source code file, output a JSON object with:
- "summary": A highly precise 1-sentence description (max 140 chars) of what this file implements/does. Be specific about the domain, design pattern, or technologies used.
- "tags": An array of exactly 4-5 lowercase tags categorizing the file (e.g. "auth", "db-pool", "vector-search", "workflow", "mcp-server", "state-machine", "middleware").

Rules:
- Never use generic placeholder phrases like "This file contains..." or "Code to implement..."
- Output ONLY valid raw JSON. No markdown backticks, no markdown fence block, no conversational text.

Example output:
{"summary":"Connection pool initialization and transaction helper wrapper for PostgreSQL database","tags":["database","postgres","pool","transactions","sql"]}`;

/**
 * Request structured tags and summary from Ollama (with optional System-1 approve/deny gate).
 */
export async function generateTags(content, fileName, options = {}) {
    return generateVerifiedTags({
        content,
        fileName,
        systemPrompt: SYSTEM_PROMPT,
        host: options.host || OLLAMA_HOST,
        model: options.model || MODEL,
        maxChars: 2500,
        maxTags: 6,
        numPredict: 250,
        timeoutMs: options.timeoutMs ?? 60_000,
        verifier: options.verifier || null,
        maxRetries: options.maxRetries ?? 1,
        fetchImpl: options.fetchImpl || globalThis.fetch
    });
}

export function groupBlobsById(blobs = []) {
    const groups = new Map();
    for (const blob of blobs) {
        if (!blob || blob.id == null) continue;
        const key = String(blob.id);
        let list = groups.get(key);
        if (!list) {
            list = [];
            groups.set(key, list);
        }
        list.push(blob);
    }
    return groups;
}

const isSensitiveTagPath = (p) => String(p || '').replace(/\\/g, '/').split('/').some((seg) => {
    const lower = seg.toLowerCase();
    return (
        lower === '.env' ||
        lower.startsWith('.env.') ||
        lower.endsWith('.env') ||
        lower === '.git' ||
        lower === '.credentials' ||
        lower === '.secrets' ||
        lower === 'id_rsa' ||
        lower === 'id_ed25519' ||
        lower.endsWith('.pem') ||
        lower.endsWith('.key')
    );
});

export async function readEligibleBlobCandidate(candidates = [], { monorepoRoot = MONOREPO_ROOT } = {}) {
    const rootDirs = ['scripts', 'lib', 'lib-py', '.agent'];
    const MAX_TAG_READ_BYTES = 128 * 1024;
    for (const blob of candidates) {
        if (!blob) continue;
        const rawRepoName = String(blob.repo_name || '').trim();
        const safeRepoName = path.basename(rawRepoName);
        const cleanRel = String(blob.file_path || '').replace(/^[/\\]+/, '');
        if (
            !rawRepoName ||
            rawRepoName !== safeRepoName ||
            /[/\\]/.test(rawRepoName) ||
            safeRepoName === '.' ||
            safeRepoName === '..' ||
            !cleanRel ||
            cleanRel.includes('\0') ||
            rawRepoName.includes('\0') ||
            isSensitiveTagPath(cleanRel)
        ) {
            continue;
        }
        const baseDir = rootDirs.includes(safeRepoName)
            ? path.resolve(monorepoRoot, safeRepoName)
            : path.resolve(monorepoRoot, 'projects', safeRepoName);
        const fullPath = path.resolve(baseDir, cleanRel);
        const relToBase = path.relative(baseDir, fullPath);
        if (relToBase === '..' || relToBase.startsWith('..' + path.sep) || path.isAbsolute(relToBase) || relToBase === '') {
            continue;
        }
        let content = '';
        try {
            const realBaseDir = await fs.realpath(baseDir);
            const realFullPath = await fs.realpath(fullPath);
            const relReal = path.relative(realBaseDir, realFullPath);
            if (relReal === '..' || relReal.startsWith('..' + path.sep) || path.isAbsolute(relReal) || relReal === '' || isSensitiveTagPath(relReal)) {
                continue;
            }
            const stat = await fs.stat(realFullPath);
            if (!stat.isFile()) {
                continue;
            }
            const handle = await fs.open(realFullPath, 'r');
            try {
                if (stat.size === 0) {
                    content = '';
                } else {
                    const { prefix, sha } = await readPrefixAndHashHandle(handle, stat.size, MAX_TAG_READ_BYTES);
                    if (/^[0-9a-f]{40}$/i.test(String(blob.id || '')) && sha !== String(blob.id).toLowerCase()) {
                        console.warn(`[Tagger] Skipping stale blob ${blob.repo_name}/${blob.file_path}: disk SHA-1 mismatch`);
                        continue;
                    }
                    content = prefix.toString('utf-8');
                }
            } finally {
                await handle.close();
            }
        } catch (err) {
            console.warn(`[Tagger] Skipping unreadable file ${blob.repo_name}/${blob.file_path}: ${err.message}`);
            continue;
        }

        if (!content || content.length < 40) {
            continue;
        }
        // Skip binary lookalikes
        if (/[\x00-\x08\x0e-\x1f]/.test(content.substring(0, 200))) {
            continue;
        }
        return { blob, content };
    }
    return null;
}

async function processBlobs(blobs, verifier, concurrency = CONCURRENCY) {
    let processed = 0;
    let skipped = 0;
    let denied = 0;
    let failed = 0;
    const startTime = Date.now();
    const formatChairStats = () => {
        if (typeof verifier?.stats !== 'function') return '';
        const s = verifier.stats();
        return ` | D3: ${s.firstChair} | Q4: ${s.secondChair} | Q4-yield: ${s.secondChairYielded} | Q4-fb: ${s.secondChairFallbacks} | Q4-rescue: ${s.secondChairRescues}/${s.secondChairEscalations}`;
    };

    const queue = Array.from(groupBlobsById(blobs).values());
    const totalBlobs = Math.max(1, queue.length);
    console.log(`[Tagger] Spawning ${concurrency} parallel workers to optimize ${queue.length} unique blobs (${blobs.length} candidate rows)...\n`);

    const logInterval = setInterval(() => {
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        const rate = processed > 0 ? (processed / (Date.now() - startTime) * 1000).toFixed(2) : '0';
        const pct = ((processed + skipped + denied + failed) / totalBlobs * 100).toFixed(1);
        console.log(`[${elapsed}s] Optimized: ${processed} | Denied: ${denied} | Skipped: ${skipped} | Failed: ${failed} | Progress: ${pct}% | Rate: ${rate}/s${formatChairStats()}`);
    }, 15_000);
    logInterval.unref?.();

    const workers = Array.from({ length: concurrency }, async () => {
        while (queue.length > 0) {
            const candidateGroup = queue.shift();
            if (!candidateGroup) break;

            const resolved = await readEligibleBlobCandidate(candidateGroup, { monorepoRoot: MONOREPO_ROOT });
            if (!resolved) {
                skipped++;
                continue;
            }
            const { blob, content } = resolved;

            try {
                const outcome = await generateTags(content, blob.file_name || 'unknown', { verifier });
                const classification = classifyTagOutcome(outcome);
                if (classification === 'processed') {
                    const taggedSummary = `${outcome.result.summary} [${outcome.result.tags.join(', ')}]`;
                    const updRes = await pool.query(
                        `UPDATE blobs SET summary = $1 WHERE id = $2 AND summary IS NOT DISTINCT FROM $3`,
                        [taggedSummary, blob.id, blob.summary ?? null]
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
                        console.warn(`[Tagger] Denied ${blob.repo_name}/${blob.file_path}: reason=${v.reason} approve=${Number(v.approveProb || 0).toFixed(2)} grounded=${Number(v.groundedProb || 0).toFixed(2)}`);
                    }
                } else {
                    failed++;
                    if (failed <= 5) {
                        const v = outcome?.verification || {};
                        console.warn(`[Tagger] Failed ${blob.repo_name}/${blob.file_path}: reason=${outcome?.reason || outcome?.errorReason || v.reason || v.errorReason || outcome?.status}`);
                    }
                }
            } catch (e) {
                failed++;
                if (failed <= 5) console.warn(`[Tagger] Error on ${blob.repo_name}/${blob.file_path}: ${e.message}`);
            }
        }
    });

    try {
        await Promise.all(workers);
    } finally {
        clearInterval(logInterval);
    }

    const totalTime = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`\n🎉 Tag & Summary Optimization Complete!`);
    console.log(`   - Optimized: ${processed}`);
    console.log(`   - Denied:    ${denied}`);
    console.log(`   - Skipped:   ${skipped}`);
    console.log(`   - Failed:    ${failed}`);
    if (typeof verifier?.stats === 'function') {
        const s = verifier.stats();
        console.log(`   - Verifiers: D3=${s.firstChair}, Q4=${s.secondChair}, Q4-yield=${s.secondChairYielded}, Q4-fallback=${s.secondChairFallbacks}, Q4-esc=${s.secondChairEscalations}, Q4-rescue=${s.secondChairRescues}`);
    }
    console.log(`   - Total Time: ${totalTime}s`);
    return { processed, denied, skipped, failed };
}

async function main() {
    const args = process.argv.slice(2);
    const repoFlag = args.find(a => a.startsWith('--repo='));
    const repoFilter = repoFlag ? repoFlag.split('=')[1] : null;
    const allFlag = args.includes('--all');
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

    if (!repoFilter && !allFlag) {
        console.log('Usage: node scripts/generate_homelab_tags.js --repo=NAME or --all [--limit=N] [--no-verify] [--no-second-chair]');
        await pool.end();
        return;
    }

    console.log(`Model: ${MODEL} @ ${OLLAMA_HOST}`);

    // Verify Ollama connection and model availability
    const ollamaProbe = await probeOllamaModel(OLLAMA_HOST, MODEL);
    if (!ollamaProbe.reachable) {
        console.error(`Cannot connect to Ollama at ${OLLAMA_HOST}: ${ollamaProbe.error}`);
        process.exit(1);
    }
    if (!ollamaProbe.hasModel) {
        console.error(`Model '${MODEL}' not installed on Ollama at ${OLLAMA_HOST}. Available: ${ollamaProbe.models.join(', ') || 'none'}`);
        process.exit(1);
    }
    console.log(`Connected to Ollama at ${OLLAMA_HOST} ✓ (${MODEL})`);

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

    const activeConcurrency = process.env.TAG_CONCURRENCY
        ? CONCURRENCY
        : (systemOneCfg.enabled && secondChairCfg.enabled ? 6 : 2);
    console.log(`Concurrency: ${activeConcurrency}`);

    // Detect migration 006 schema so renamed/shared blobs use repo_files membership
    const useRepoFiles = await detectRepoFilesTable((sql, p) => pool.query(sql, p));

    // Query latest unique code files that need optimized tags
    const { queryText, params } = buildHomelabTagQuery({ repoFilter, limit, useRepoFiles });
    if (repoFilter) {
        console.log(`Target Repository: ${repoFilter}`);
    } else {
        console.log('Target: All Custom Homelab Repositories (latest-per-file, excluding umbrella homelab & external repos)');
    }
    if (limit) {
        console.log(`Limit: ${limit}`);
    }

    const result = await pool.query(queryText, params);
    console.log(`Found ${result.rows.length} files requiring semantic tagging.\n`);

    if (result.rows.length === 0) {
        console.log('No files require tagging!');
        await pool.end();
        return;
    }

    const stats = await processBlobs(result.rows, verifier, activeConcurrency);
    await pool.end();
    if (stats.failed > 0) {
        process.exitCode = 1;
    }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
    main().catch(err => {
        console.error('Fatal error:', err);
        process.exit(1);
    });
}
