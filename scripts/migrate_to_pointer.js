#!/usr/bin/env node

/**
 * @module migrate_to_pointer
 * Safely migrates eligible local project blobs from full-content storage to pointer-based storage.
 *
 * Safeguards (P0-01):
 * - Defaults to --dry-run (pass --apply to mutate rows).
 * - Never touches imported Git history (`storage_mode = 'direct'`) or HF dataset repos.
 * - Requires an existing regular local file inside PROJECTS_ROOT/<repo> (or allowlisted monorepo dir)
 *   whose SHA-1 content hash exactly matches the blob row's `id`.
 * - Wraps updates in BEGIN/COMMIT/ROLLBACK transactions.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { query, pool } from '../db/pool.js';
import { hashContent } from '../lib/hash.js';
import { isSensitiveRepoPath } from '../server/git-engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECTS_ROOT = path.resolve(__dirname, '..', '..');
const MONOREPO_ROOT = path.resolve(PROJECTS_ROOT, '..');
const MONOREPO_ROOT_ALLOWLIST = new Set(['lib', 'lib-py', 'scripts', 'docs', '.agent']);
const HF_REPO_PATTERNS = ['SWE-bench%', 'commitpackft%', 'glaive%', 'arcee%', 'code_search_net%'];
const HEX_SHA_RE = /^[0-9a-f]{40}$/i;

function escapesRoot(relPath) {
    return relPath === '..' || relPath.startsWith('..' + path.sep) || path.isAbsolute(relPath);
}

async function resolveAndHashLocalFile(repoName, filePath, { projectsRoot = PROJECTS_ROOT, monorepoRoot = MONOREPO_ROOT } = {}) {
    const rawRepo = String(repoName || '').trim();
    const cleanRel = String(filePath || '').trim().replace(/^[/\\]+/, '');
    if (!rawRepo || rawRepo.includes('/') || rawRepo.includes('\\') || rawRepo === '.' || rawRepo === '..' || !cleanRel) {
        return null;
    }
    if (cleanRel.includes('\0') || rawRepo.includes('\0') || isSensitiveRepoPath(cleanRel)) {
        return null;
    }

    const candidates = [{ base: path.resolve(projectsRoot, rawRepo) }];
    if (MONOREPO_ROOT_ALLOWLIST.has(rawRepo)) {
        candidates.push({ base: path.resolve(monorepoRoot, rawRepo) });
    }

    for (const { base } of candidates) {
        const target = path.resolve(base, cleanRel);
        const rel = path.relative(base, target);
        if (escapesRoot(rel) || rel === '') continue;
        try {
            const realBase = await fs.realpath(base);
            const realTarget = await fs.realpath(target);
            const relReal = path.relative(realBase, realTarget);
            if (escapesRoot(relReal) || relReal === '' || isSensitiveRepoPath(relReal)) {
                continue;
            }
            const stat = await fs.stat(realTarget);
            if (!stat.isFile()) continue;
            const diskBytes = await fs.readFile(realTarget);
            return { sha: hashContent(diskBytes), size: diskBytes.length, path: realTarget };
        } catch {
            // Try next candidate or report missing
        }
    }
    return null;
}

export async function selectPointerCandidates(queryFn = query) {
    const res = await queryFn(`
        SELECT b.id, b.repository_id, r.name AS repo_name, b.file_path, b.file_name, b.storage_mode,
               b.summary, octet_length(b.content) AS content_size
        FROM blobs b
        JOIN repositories r ON b.repository_id = r.id
        WHERE b.content IS NOT NULL
          AND b.file_path IS NOT NULL
          AND (b.storage_mode = 'full' OR b.storage_mode IS NULL)
          AND r.name NOT LIKE 'SWE-bench%'
          AND r.name NOT LIKE 'commitpackft%'
          AND r.name NOT LIKE 'glaive%'
          AND r.name NOT LIKE 'arcee%'
          AND r.name NOT LIKE 'code_search_net%'
    `);
    return res.rows;
}

export async function migrateEligibleBlobs({
    queryFn = query,
    connectFn = () => pool.connect(),
    apply = false,
    projectsRoot = PROJECTS_ROOT,
    monorepoRoot = MONOREPO_ROOT,
    batchSize = 100
} = {}) {
    const candidates = await selectPointerCandidates(queryFn);
    const verified = [];
    let skippedMissing = 0;
    let skippedMismatch = 0;
    let skippedSensitive = 0;
    let skippedIneligible = 0;

    for (const row of candidates) {
        if (row.storage_mode !== 'full' && row.storage_mode !== null && row.storage_mode !== undefined) {
            skippedIneligible++;
            continue;
        }
        if (HF_REPO_PATTERNS.some((p) => String(row.repo_name || '').startsWith(p.replace(/%$/, '')))) {
            skippedIneligible++;
            continue;
        }
        if (!HEX_SHA_RE.test(String(row.id || ''))) {
            skippedIneligible++;
            continue;
        }
        if (isSensitiveRepoPath(row.file_path) || isSensitiveRepoPath(row.file_name)) {
            skippedSensitive++;
            continue;
        }
        const local = await resolveAndHashLocalFile(row.repo_name, row.file_path, { projectsRoot, monorepoRoot });
        if (!local) {
            skippedMissing++;
            continue;
        }
        if (local.sha !== row.id) {
            skippedMismatch++;
            continue;
        }
        verified.push({ id: row.id, contentSize: Number(row.content_size || local.size || 0) });
    }

    let migrated = 0;
    let freedBytes = 0;

    if (apply && verified.length > 0) {
        const client = await connectFn();
        try {
            await client.query('BEGIN');
            for (let i = 0; i < verified.length; i += batchSize) {
                const batch = verified.slice(i, i + batchSize);
                const ids = batch.map((b) => b.id);
                const upd = await client.query(`
                    UPDATE blobs
                    SET summary = COALESCE(summary, substring(convert_from(content, 'UTF8') FROM 1 FOR 500)),
                        storage_mode = 'pointer',
                        content = NULL
                    WHERE id = ANY($1)
                      AND (storage_mode = 'full' OR storage_mode IS NULL)
                      AND content IS NOT NULL
                `, [ids]);
                migrated += upd.rowCount ?? batch.length;
                freedBytes += batch.reduce((sum, b) => sum + b.contentSize, 0);
            }
            await client.query('COMMIT');
        } catch (err) {
            try {
                await client.query('ROLLBACK');
            } catch (rbErr) {
                console.error('[migrate_to_pointer] Rollback failed:', rbErr.message);
            }
            throw err;
        } finally {
            client.release();
        }
    }

    return {
        apply,
        totalCandidates: candidates.length,
        verifiedCount: verified.length,
        migrated,
        freedBytes,
        skippedMissing,
        skippedMismatch,
        skippedSensitive,
        skippedIneligible
    };
}

async function main(cliArgs = process.argv.slice(2)) {
    const apply = cliArgs.includes('--apply');
    console.log(`Starting Pointer Migration (${apply ? 'APPLY' : 'DRY-RUN — pass --apply to mutate'})...\n`);

    const summary = await migrateEligibleBlobs({ apply });
    console.log('=== Pointer Migration Summary ===');
    console.log(`  Mode:             ${summary.apply ? 'APPLY' : 'DRY-RUN'}`);
    console.log(`  Candidates:       ${summary.totalCandidates}`);
    console.log(`  Hash-verified:    ${summary.verifiedCount}`);
    console.log(`  Migrated:         ${summary.migrated}`);
    console.log(`  Freed:            ${(summary.freedBytes / 1024 / 1024).toFixed(1)} MB`);
    console.log(`  Skipped missing:  ${summary.skippedMissing}`);
    console.log(`  Skipped mismatch: ${summary.skippedMismatch}`);
    console.log(`  Skipped sensitive:${summary.skippedSensitive}`);

    await pool.end();
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
    main().catch((err) => {
        console.error('Fatal Error:', err);
        process.exit(1);
    });
}
