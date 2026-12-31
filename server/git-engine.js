import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { pool } from '../db/pool.js';
import { getEmbedding, getActiveEmbedModel, calibrateQuerySimilarity, PRIORITY, EMBEDDING_DIM } from '../lib/embedding.js';
import { computeSymbolHash } from '../lib/ast-chunker.js';
import { hashContent as _hashContent } from '../lib/hash.js';
import { createRepository as _createRepository, getRepositories, getRepository } from '../db/repository-service.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECTS_ROOT = path.resolve(__dirname, '..', '..');
export function hashContent(buffer) {
    // Delegates crypto.createHash('sha1') to ../lib/hash.js
    return _hashContent(buffer);
}

export async function createRepository(name, description) {
    return _createRepository(name, description);
}
export { getRepositories, getRepository };
const query = (text, params) => pool.query(text, params);
import { buildExpandedEnglishQuery, expandCodeGraphBridges } from '../lib/graph-bridge.js';
import {
    isHydraGitEnabled,
    searchHydraCodeBlobs,
    getHydraSymbolGraph
} from '../lib/hydradb-bridge.js';

const MONOREPO_ROOT_ALLOWLIST = new Set(['lib', 'lib-py', 'scripts', 'docs', '.agent']);
export const MAX_BLOB_READ_BYTES = 10 * 1024 * 1024;
const MAX_INT4 = 2147483647;

function isMissingSchemaError(err) {
    return Boolean(err && (err.code === '42P01' || err.code === '42703'));
}

async function getRepoSnapshotState(scopedRepoId, queryFn = query) {
    if (scopedRepoId === null || scopedRepoId === undefined) return 'legacy';
    try {
        const res = await queryFn(
            `SELECT r.active_snapshot_id,
                    EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id) AS has_snapshots
               FROM repositories r
              WHERE r.id = $1
              LIMIT 1`,
            [scopedRepoId]
        );
        const row = res?.rows?.[0];
        if (!row) return 'legacy';
        if (row.active_snapshot_id != null) return 'active';
        if (row.has_snapshots === true) return 'managed_empty';
        return 'legacy';
    } catch (err) {
        if (isMissingSchemaError(err)) return 'legacy';
        throw err;
    }
}

function isMissingTableError(err) {
    return Boolean(err && err.code === '42P01');
}

function inlineMissingFtsColumns(sqlText, { includeSymbolSpine = true } = {}) {
    const contentExpr = includeSymbolSpine
        ? `(setweight(to_tsvector('english', translate(regexp_replace(coalesce(b.symbol_spine, ''), '([a-z0-9])([A-Z])', '\\1 \\2', 'g'), '_/.-', '    ')), 'A') || setweight(to_tsvector('simple', coalesce(b.symbol_spine, '')), 'B') || setweight(to_tsvector('english', coalesce(b.summary, '')), 'C'))`
        : `(setweight(to_tsvector('english', coalesce(b.summary, '')), 'C'))`;
    const pathExpr = `(setweight(to_tsvector('simple', coalesce(rf.file_name, '') || ' ' || coalesce(rf.file_path, '')), 'A') || setweight(to_tsvector('english', translate(regexp_replace(coalesce(rf.file_name, '') || ' ' || coalesce(rf.file_path, ''), '([a-z0-9])([A-Z])', '\\1 \\2', 'g'), '_/.-', '    ')), 'A'))`;
    return sqlText
        .replace(/b\.content_tsv/g, contentExpr)
        .replace(/rf\.path_tsv/g, pathExpr);
}

function buildDisjunctiveTsQueryExpr(rawParam, expandedParam) {
    return `(
        COALESCE(
            (SELECT string_agg('''' || replace(replace(lex, E'\\\\', E'\\\\\\\\'), '''', '''''') || '''', ' | ')
               FROM unnest(tsvector_to_array(to_tsvector('simple', ${rawParam}))) AS lex)::tsquery,
            ''::tsquery
        )
        ||
        COALESCE(
            (SELECT string_agg('''' || replace(replace(lex, E'\\\\', E'\\\\\\\\'), '''', '''''') || '''', ' | ')
               FROM unnest(tsvector_to_array(to_tsvector('english', ${rawParam}))) AS lex)::tsquery,
            ''::tsquery
        )
        ||
        CASE WHEN ${expandedParam} <> ''
             THEN (websearch_to_tsquery('simple', ${expandedParam}) || websearch_to_tsquery('english', ${expandedParam}))
             ELSE ''::tsquery END
    )`;
}

function buildPositiveDisjunctionClause(tsqAlias = 'tsq_any') {
    return `(b.content_tsv @@ ${tsqAlias}.q OR rf.path_tsv @@ ${tsqAlias}.q)`;
}

async function querySnapshotFtsWithTargetedFallback(
    sql,
    params,
    legacySql,
    buildNoModelSqlAndParams,
    buildNoSpineOnly = null,
    buildNoModelKeepSpine = null
) {
    try {
        return await query(sql, params);
    } catch (err) {
        if (sql !== legacySql && isMissingTableError(err)) {
            return await querySnapshotFtsWithTargetedFallback(
                legacySql,
                params,
                legacySql,
                buildNoModelSqlAndParams,
                buildNoSpineOnly,
                buildNoModelKeepSpine
            );
        }
        if (err && err.code === '42703') {
            const hasFtsRefs = /b\.content_tsv|rf\.path_tsv/.test(sql);
            if (hasFtsRefs) {
                const spineInlined = inlineMissingFtsColumns(sql, { includeSymbolSpine: true });
                try {
                    return await query(spineInlined, params);
                } catch (err2) {
                    if (!err2 || err2.code !== '42703') throw err2;
                    const noSpineInlined = inlineMissingFtsColumns(sql, { includeSymbolSpine: false });
                    if (typeof buildNoSpineOnly === 'function') {
                        try {
                            return await query(buildNoSpineOnly(noSpineInlined), params);
                        } catch (err3) {
                            if (!err3 || err3.code !== '42703') throw err3;
                        }
                    }
                    if (typeof buildNoModelKeepSpine === 'function') {
                        try {
                            const noModelKeepSpine = buildNoModelKeepSpine(spineInlined);
                            return await query(noModelKeepSpine.sql, noModelKeepSpine.params);
                        } catch (err3) {
                            if (!err3 || err3.code !== '42703') throw err3;
                        }
                    }
                    const downgraded = buildNoModelSqlAndParams(noSpineInlined);
                    return await query(downgraded.sql, downgraded.params);
                }
            }
            if (typeof buildNoSpineOnly === 'function') {
                try {
                    return await query(buildNoSpineOnly(sql), params);
                } catch (err2) {
                    if (!err2 || err2.code !== '42703') throw err2;
                }
            }
            if (typeof buildNoModelKeepSpine === 'function') {
                try {
                    const noModelKeepSpine = buildNoModelKeepSpine(sql);
                    return await query(noModelKeepSpine.sql, noModelKeepSpine.params);
                } catch (err2) {
                    if (!err2 || err2.code !== '42703') throw err2;
                }
            }
            const downgraded = buildNoModelSqlAndParams(sql);
            return await query(downgraded.sql, downgraded.params);
        }
        throw err;
    }
}

function escapesRoot(relPath) {
    return relPath === '..' || relPath.startsWith('..' + path.sep) || path.isAbsolute(relPath);
}

export function isSensitiveRepoPath(filePath) {
    const normalized = String(filePath || '').replace(/\\/g, '/');
    const segments = normalized.split('/').filter(Boolean);
    for (const seg of segments) {
        const lower = seg.toLowerCase();
        if (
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
        ) {
            return true;
        }
    }
    return false;
}

function escapeIlike(value) {
    return String(value).replace(/[\\%_]/g, '\\$&');
}

async function readFileBoundedWithMeta(realTarget, maxBytes = MAX_BLOB_READ_BYTES) {
    const stat = await fs.stat(realTarget);
    if (!stat.isFile()) {
        return { buffer: null, truncated: false };
    }
    const truncated = stat.size > maxBytes;
    const bytesToRead = Math.min(stat.size, maxBytes);
    const handle = await fs.open(realTarget, 'r');
    try {
        const buffer = Buffer.allocUnsafe(bytesToRead);
        if (bytesToRead === 0) return { buffer, truncated };
        const { bytesRead } = await handle.read(buffer, 0, bytesToRead, 0);
        return {
            buffer: bytesRead < bytesToRead ? buffer.subarray(0, bytesRead) : buffer,
            truncated
        };
    } finally {
        await handle.close();
    }
}
// Minimal placeholder for inserting a blob
export async function insertBlob(repoId, buffer) {
    const sha = hashContent(buffer);
    await query(
        `INSERT INTO blobs (id, repository_id, content, size) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`,
        [sha, repoId, buffer, buffer.length]
    );
    return sha;
}

export async function getTreeEntries(treeId, repositoryId = null) {
    if (repositoryId !== undefined && repositoryId !== null) {
        try {
            const res = await query(`
                SELECT te.*
                FROM tree_entries te
                JOIN trees t ON te.tree_id = t.id
                JOIN repositories r ON r.id = $2
                WHERE te.tree_id = $1
                  AND (
                      EXISTS (
                          SELECT 1 FROM repo_trees rt
                          WHERE rt.repository_id = $2
                            AND rt.tree_id = te.tree_id
                            AND r.active_snapshot_id IS NOT NULL
                            AND rt.snapshot_id = r.active_snapshot_id
                      )
                      OR (
                          r.active_snapshot_id IS NULL
                          AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                          AND t.repository_id = $2
                      )
                  )
            `, [treeId, repositoryId]);
            return res.rows;
        } catch (err) {
            if (!isMissingSchemaError(err)) throw err;
            const res = await query(`
                SELECT te.*
                FROM tree_entries te
                JOIN trees t ON te.tree_id = t.id
                WHERE te.tree_id = $1 AND t.repository_id = $2
            `, [treeId, repositoryId]);
            return res.rows;
        }
    }
    const res = await query(`SELECT * FROM tree_entries WHERE tree_id = $1`, [treeId]);
    return res.rows;
}

export async function getBlob(blobId, queryFn = query, repositoryId = null, filePath = null) {
    const rawFilePath = typeof filePath === 'string' && filePath.trim() ? filePath.trim() : null;
    const cleanFilePath = rawFilePath ? rawFilePath.replace(/^[/\\]+/, '') : null;
    try {
        if (repositoryId !== undefined && repositoryId !== null) {
            try {
                const res = cleanFilePath
                    ? await queryFn(`
                        SELECT b.*,
                               COALESCE(rf.repository_id, b.repository_id) AS repository_id,
                               COALESCE(rf.file_path, b.file_path) AS file_path,
                               COALESCE(rf.file_name, b.file_name) AS file_name,
                               COALESCE(rf.last_seen_at, b.last_seen_at) AS last_seen_at,
                               r.name AS project
                        FROM blobs b
                        JOIN repositories r ON r.id = $2
                        LEFT JOIN repo_files rf
                          ON rf.blob_id = b.id
                         AND rf.repository_id = $2
                         AND r.active_snapshot_id IS NOT NULL
                         AND rf.snapshot_id = r.active_snapshot_id
                         AND (rf.file_path = $3 OR rf.file_path = $4)
                        WHERE b.id = $1
                          AND (
                              rf.blob_id IS NOT NULL
                              OR (
                                  r.active_snapshot_id IS NULL
                                  AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                                  AND b.repository_id = $2
                                  AND (b.file_path = $3 OR b.file_path = $4)
                              )
                          )
                        ORDER BY rf.last_seen_at DESC NULLS LAST, rf.file_path ASC
                        LIMIT 1
                    `, [blobId, repositoryId, cleanFilePath, rawFilePath])
                    : await queryFn(`
                        SELECT b.*,
                               COALESCE(rf.repository_id, b.repository_id) AS repository_id,
                               COALESCE(rf.file_path, b.file_path) AS file_path,
                               COALESCE(rf.file_name, b.file_name) AS file_name,
                               COALESCE(rf.last_seen_at, b.last_seen_at) AS last_seen_at,
                               r.name AS project
                        FROM blobs b
                        JOIN repositories r ON r.id = $2
                        LEFT JOIN repo_files rf
                          ON rf.blob_id = b.id
                         AND rf.repository_id = $2
                         AND r.active_snapshot_id IS NOT NULL
                         AND rf.snapshot_id = r.active_snapshot_id
                        WHERE b.id = $1
                          AND (
                              rf.blob_id IS NOT NULL
                              OR (
                                  r.active_snapshot_id IS NULL
                                  AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                                  AND b.repository_id = $2
                              )
                          )
                        ORDER BY rf.last_seen_at DESC NULLS LAST, rf.file_path ASC
                        LIMIT 1
                    `, [blobId, repositoryId]);
                if (!res || !Array.isArray(res.rows) || !res.rows.length) {
                    return null;
                }
                return res.rows[0];
            } catch (schemaErr) {
                if (!isMissingSchemaError(schemaErr)) throw schemaErr;
                const legacyRes = cleanFilePath
                    ? await queryFn(`
                        SELECT b.*, r.name AS project
                        FROM blobs b
                        JOIN repositories r ON b.repository_id = r.id
                        WHERE b.id = $1 AND b.repository_id = $2 AND (b.file_path = $3 OR b.file_path = $4)
                        LIMIT 1
                    `, [blobId, repositoryId, cleanFilePath, rawFilePath])
                    : await queryFn(`
                        SELECT b.*, r.name AS project
                        FROM blobs b
                        JOIN repositories r ON b.repository_id = r.id
                        WHERE b.id = $1 AND b.repository_id = $2
                        LIMIT 1
                    `, [blobId, repositoryId]);
                if (!legacyRes || !Array.isArray(legacyRes.rows) || !legacyRes.rows.length) {
                    return null;
                }
                return legacyRes.rows[0];
            }
        }
        try {
            const rfRes = cleanFilePath
                ? await queryFn(`
                    SELECT b.*,
                           rf.repository_id,
                           rf.file_path,
                           rf.file_name,
                           rf.last_seen_at,
                           r.name AS project
                    FROM repo_files rf
                    JOIN blobs b ON b.id = rf.blob_id
                    JOIN repositories r ON r.id = rf.repository_id
                    WHERE rf.blob_id = $1
                      AND r.active_snapshot_id IS NOT NULL
                      AND rf.snapshot_id = r.active_snapshot_id
                      AND (rf.file_path = $2 OR rf.file_path = $3)
                    ORDER BY rf.last_seen_at DESC, rf.repository_id ASC, rf.file_path ASC
                    LIMIT 1
                `, [blobId, cleanFilePath, rawFilePath])
                : await queryFn(`
                    SELECT b.*,
                           rf.repository_id,
                           rf.file_path,
                           rf.file_name,
                           rf.last_seen_at,
                           r.name AS project
                    FROM repo_files rf
                    JOIN blobs b ON b.id = rf.blob_id
                    JOIN repositories r ON r.id = rf.repository_id
                    WHERE rf.blob_id = $1
                      AND r.active_snapshot_id IS NOT NULL
                      AND rf.snapshot_id = r.active_snapshot_id
                    ORDER BY rf.last_seen_at DESC, rf.repository_id ASC, rf.file_path ASC
                    LIMIT 1
                `, [blobId]);
            if (rfRes && Array.isArray(rfRes.rows) && rfRes.rows.length > 0) {
                return rfRes.rows[0];
            }
            const legacyScopedRes = cleanFilePath
                ? await queryFn(`
                    SELECT b.*, r.name AS project
                    FROM blobs b
                    JOIN repositories r ON b.repository_id = r.id
                    WHERE b.id = $1
                      AND r.active_snapshot_id IS NULL
                      AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                      AND (b.file_path = $2 OR b.file_path = $3)
                    LIMIT 1
                `, [blobId, cleanFilePath, rawFilePath])
                : await queryFn(`
                    SELECT b.*, r.name AS project
                    FROM blobs b
                    JOIN repositories r ON b.repository_id = r.id
                    WHERE b.id = $1
                      AND r.active_snapshot_id IS NULL
                      AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                    LIMIT 1
                `, [blobId]);
            if (!legacyScopedRes || !Array.isArray(legacyScopedRes.rows) || !legacyScopedRes.rows.length) {
                return null;
            }
            return legacyScopedRes.rows[0];
        } catch (schemaErr) {
            if (!isMissingSchemaError(schemaErr)) throw schemaErr;
            const res = cleanFilePath
                ? await queryFn(`
                    SELECT b.*, r.name AS project
                    FROM blobs b
                    JOIN repositories r ON b.repository_id = r.id
                    WHERE b.id = $1 AND (b.file_path = $2 OR b.file_path = $3)
                `, [blobId, cleanFilePath, rawFilePath])
                : await queryFn(`
                    SELECT b.*, r.name AS project
                    FROM blobs b
                    JOIN repositories r ON b.repository_id = r.id
                    WHERE b.id = $1
                `, [blobId]);
            if (!res || !Array.isArray(res.rows) || !res.rows.length) {
                return null;
            }
            return res.rows[0];
        }
    } catch (err) {
        console.error('[krusch-git] getBlob query failed:', err?.message || 'unknown error');
        throw new Error('Database query failed');
    }
}

export async function resolveBlobContentWithMeta(blob, options = {}) {
    if (!blob) return { buffer: null, contentSource: null, contentDrifted: false, contentUnverified: false };

    if (
        (blob.file_path && isSensitiveRepoPath(blob.file_path)) ||
        (blob.file_name && isSensitiveRepoPath(blob.file_name))
    ) {
        console.error(`[resolveBlobContent] Blocked sensitive file path for blob ${blob.id}`);
        return { buffer: null, contentSource: null, contentDrifted: false, contentUnverified: false };
    }

    const isSha1Id = /^[0-9a-f]{40}$/i.test(String(blob.id || ''));

    if (blob.storage_mode !== 'pointer') {
        if (blob.content != null) {
            const buf = Buffer.isBuffer(blob.content) ? blob.content : Buffer.from(blob.content);
            const contentDrifted = isSha1Id && hashContent(buf) !== String(blob.id).toLowerCase();
            if (options?.verifyHash === true && contentDrifted) {
                console.error(`[resolveBlobContent] Hash mismatch for inline blob ${blob.id}`);
                return { buffer: null, contentSource: 'inline', contentDrifted: true, contentUnverified: false };
            }
            return { buffer: blob.content, contentSource: 'inline', contentDrifted, contentUnverified: false };
        }
        return { buffer: blob.content ?? null, contentSource: null, contentDrifted: false, contentUnverified: false };
    }

    let hashMismatchDetected = false;
    try {
        let projectName = blob.project;
        if (!projectName) {
            const repoRes = await query(`SELECT name FROM repositories WHERE id = $1`, [blob.repository_id]);
            if (repoRes.rows.length > 0) {
                projectName = repoRes.rows[0].name;
            }
        }
        
        const rawProject = String(projectName || '').trim();
        if (!rawProject || rawProject.includes('/') || rawProject.includes('\\') || rawProject === '.' || rawProject === '..') {
            return { buffer: null, contentSource: 'pointer', contentDrifted: false };
        }
        const safeProject = path.basename(rawProject);
        const cleanFilePath = String(blob.file_path || '').trim().replace(/^[/\\]+/, '');
        if (!safeProject || safeProject === '.' || safeProject === '..' || !cleanFilePath) {
            return { buffer: null, contentSource: 'pointer', contentDrifted: false };
        }

        if (cleanFilePath.includes('\0') || safeProject.includes('\0')) {
            throw new Error(`Path traversal / invalid characters detected in ${cleanFilePath}`);
        }

        // Primary: look inside PROJECTS_ROOT/<project>/<file_path>
        const projectDir = path.resolve(PROJECTS_ROOT, safeProject);
        const absolutePath = path.resolve(projectDir, cleanFilePath);
        const relToProject = path.relative(projectDir, absolutePath);

        // Strict containment: must remain strictly inside this specific project directory
        if (escapesRoot(relToProject) || relToProject === '') {
            throw new Error(`Path traversal detected: ${absolutePath} is outside repository root ${projectDir}`);
        }

        // Secondary fallback: only allow explicitly allowlisted root-level homelab directories
        const MONOREPO_ROOT = path.resolve(PROJECTS_ROOT, '..');
        const allowAltDir = MONOREPO_ROOT_ALLOWLIST.has(safeProject);
        const altProjectDir = allowAltDir ? path.resolve(MONOREPO_ROOT, safeProject) : null;
        const altPath = altProjectDir ? path.resolve(altProjectDir, cleanFilePath) : null;
        const relToAlt = altProjectDir ? path.relative(altProjectDir, altPath) : null;

        let targetPath = absolutePath;
        let baseDir = projectDir;

        // Check if primary path exists; if not, check secondary allowlisted altPath if valid
        let stat = null;
        try {
            stat = await fs.stat(absolutePath);
        } catch (e) {
            if (e.code === 'ENOENT' && allowAltDir && relToAlt !== null && !escapesRoot(relToAlt) && relToAlt !== '') {
                try {
                    stat = await fs.stat(altPath);
                    targetPath = altPath;
                    baseDir = altProjectDir;
                } catch {
                    // Neither exists
                }
            }
        }

        if (!stat || !stat.isFile()) {
            return { buffer: null, contentSource: 'pointer', contentDrifted: false };
        }

        // Symlink dereference verification: realpath must also remain strictly inside realBaseDir and non-sensitive
        const realBaseDir = await fs.realpath(baseDir);
        const realTarget = await fs.realpath(targetPath);
        const relReal = path.relative(realBaseDir, realTarget);
        if (escapesRoot(relReal) || relReal === '') {
            throw new Error(`Symlink traversal detected: ${realTarget} points outside ${realBaseDir}`);
        }
        if (isSensitiveRepoPath(relReal)) {
            throw new Error(`Symlink resolves to sensitive file path: ${relReal}`);
        }

        const { buffer: diskBuf, truncated } = await readFileBoundedWithMeta(realTarget, MAX_BLOB_READ_BYTES);
        if (!diskBuf) {
            return { buffer: null, contentSource: 'pointer', contentDrifted: false, contentUnverified: false };
        }
        const contentUnverified = Boolean(truncated && isSha1Id);
        if (contentUnverified && options?.verifyHash === true) {
            console.error(`[resolveBlobContent] Truncated pointer file cannot verify SHA-1 hash for blob ${blob.id}`);
            return { buffer: null, contentSource: 'pointer', contentDrifted: false, contentUnverified: true };
        }
        const contentDrifted = !truncated && isSha1Id && hashContent(diskBuf) !== String(blob.id).toLowerCase();
        if (contentDrifted && options?.verifyHash === true) {
            hashMismatchDetected = true;
            throw new Error(`Content hash mismatch for blob ${blob.id}`);
        }
        return { buffer: diskBuf, contentSource: 'pointer', contentDrifted, contentUnverified };
    } catch (e) {
        console.error(`[resolveBlobContent] Failed to read pointer file for blob ${blob.id}: ${e.message}`);
        return { buffer: null, contentSource: 'pointer', contentDrifted: hashMismatchDetected, contentUnverified: false };
    }
}

export async function resolveBlobContent(blob, options = {}) {
    const { buffer } = await resolveBlobContentWithMeta(blob, options);
    return buffer;
}


export async function getRepoRootTree(repoId) {
    const res = await query(`
        SELECT c.tree_id 
        FROM branches b
        JOIN commits c ON b.commit_id = c.id
        WHERE b.repository_id = $1 AND b.name = 'main'
        LIMIT 1
    `, [repoId]);
    return res.rows[0]?.tree_id || null;
}

async function queryWithLegacySchemaFallback(modernSql, modernParams, buildLegacy) {
    try {
        return await query(modernSql, modernParams);
    } catch (err) {
        if (err && err.code === '42703' && typeof buildLegacy === 'function') {
            const { sql: legacySql, params: legacyParams } = buildLegacy();
            return await query(legacySql, legacyParams);
        }
        throw err;
    }
}

function isSensitiveRow(row) {
    if (!row || typeof row !== 'object') return false;
    return (
        (row.file_path && isSensitiveRepoPath(row.file_path)) ||
        (row.file_name && isSensitiveRepoPath(row.file_name)) ||
        (row.source_path && isSensitiveRepoPath(row.source_path)) ||
        (row.target_path && isSensitiveRepoPath(row.target_path))
    );
}

const NON_SPACED_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script_Extensions=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
const NON_SPACED_SCRIPT_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script_Extensions=Katakana}\p{Script=Hangul}\p{Script=Thai}]+|[^\p{Script=Han}\p{Script=Hiragana}\p{Script_Extensions=Katakana}\p{Script=Hangul}\p{Script=Thai}]+/gu;
const UNICODE_TOKEN_RE = /[\p{L}\p{N}\p{M}_-]+/gu;
const UNICODE_ALNUM_RE = /[\p{L}\p{N}]/u;

function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildMixedScriptBoundaryRe(term) {
    const runs = term.match(NON_SPACED_SCRIPT_RUN_RE);
    if (!runs || runs.length === 0) return null;
    let pattern = '';
    for (let i = 0; i < runs.length; i++) {
        const run = runs[i];
        if (NON_SPACED_SCRIPT_RE.test(run)) {
            pattern += escapeRegExp(run);
        } else {
            const prevIsNonSpaced = i > 0 && NON_SPACED_SCRIPT_RE.test(runs[i - 1]);
            const nextIsNonSpaced = i < runs.length - 1 && NON_SPACED_SCRIPT_RE.test(runs[i + 1]);
            if (!prevIsNonSpaced && /^[\p{L}\p{N}\p{M}]/u.test(run)) {
                pattern += '(?<![\\p{L}\\p{N}\\p{M}])';
            }
            pattern += escapeRegExp(run);
            if (!nextIsNonSpaced && /[\p{L}\p{N}\p{M}]$/u.test(run)) {
                pattern += '(?![\\p{L}\\p{N}\\p{M}])';
            }
        }
    }
    return new RegExp(pattern, 'u');
}

export function filterHydraRowsForSearchType(rows, queryText, searchType = 'hybrid') {
    const safeRows = Array.isArray(rows) ? rows : [];
    if (searchType !== 'keyword') return safeRows;
    const rawLower = String(queryText || '').normalize('NFC').trim().toLowerCase();
    if (!rawLower) return safeRows;
    const tokens = rawLower.match(UNICODE_TOKEN_RE) || [];
    const useRawFallback = tokens.length === 0 || !tokens.some(tok => UNICODE_ALNUM_RE.test(tok));
    const terms = useRawFallback ? [rawLower] : tokens;
    const termMatchers = useRawFallback
        ? null
        : terms.map((term) => ({
            term,
            mixedRe: NON_SPACED_SCRIPT_RE.test(term) ? buildMixedScriptBoundaryRe(term) : null
        }));
    return safeRows.filter((row) => {
        const haystack = [
            row?.file_path,
            row?.file_name,
            row?.summary,
            row?.symbol_spine
        ].filter(Boolean).join(' ').normalize('NFC').toLowerCase();
        if (useRawFallback) {
            return terms.every(term => haystack.includes(term));
        }
        const haystackTokens = new Set();
        for (const tok of haystack.match(UNICODE_TOKEN_RE) || []) {
            haystackTokens.add(tok);
            if (tok.includes('_') || tok.includes('-')) {
                for (const part of tok.split(/[_-]+/)) {
                    if (part) haystackTokens.add(part);
                }
            }
        }
        return termMatchers.every(({ term, mixedRe }) => {
            if (haystackTokens.has(term)) return true;
            if (mixedRe) {
                return mixedRe.test(haystack);
            }
            return false;
        });
    });
}

async function resolveRepoNameForHydra(scopedRepoId, explicitName = null) {
    if (explicitName && String(explicitName).trim()) {
        return String(explicitName).trim();
    }
    if (scopedRepoId === null || scopedRepoId === undefined) return null;
    if (typeof scopedRepoId === 'string' && !/^\d+$/.test(scopedRepoId.trim())) {
        return scopedRepoId.trim();
    }
    try {
        const res = await query('SELECT name FROM repositories WHERE id = $1 LIMIT 1', [Number(scopedRepoId)]);
        return res.rows[0]?.name || scopedRepoId;
    } catch {
        return scopedRepoId;
    }
}

/**
 * Hybrid search (BM25 + Dense Semantic Vector via Reciprocal Rank Fusion / RRF)
 * with exponential temporal decay, latest-blob deduplication per (repository_id, file_path),
 * embed_model space isolation, isotropic cosine calibration, and gated 2-hop graph bridging.
 * 
 * Supports:
 * 1. queryOrVector: number[] (legacy vector) or string (text query).
 * 2. options: string ('hybrid' | 'semantic' | 'keyword') OR {
 *      search_type?: 'hybrid' | 'semantic' | 'keyword',
 *      query?: string,
 *      vector?: number[],
 *      embeddingAttempted?: boolean,
 *      include_bridges?: boolean
 *    }
 * 
 * Backward compatible with existing callers in krusch-context-mcp and REST API.
 */
export async function searchBlobs(queryOrVector, limit = 5, repositoryId = null, options = {}) {
    if (typeof queryOrVector !== 'string' && !Array.isArray(queryOrVector)) {
        throw new TypeError('queryOrVector must be a string or number[]');
    }
    if (!Number.isInteger(limit) || limit <= 0) {
        throw new TypeError('limit must be a positive integer');
    }
    if (
        repositoryId !== undefined &&
        repositoryId !== null &&
        typeof repositoryId !== 'string' &&
        typeof repositoryId !== 'number'
    ) {
        throw new TypeError('repositoryId must be a string or number');
    }
    if (options !== undefined && options !== null && typeof options !== 'string' && (typeof options !== 'object' || Array.isArray(options))) {
        throw new TypeError('options must be an object or a recognized string');
    }
    const normalizedOptions = typeof options === 'string'
        ? { search_type: options }
        : (options || {});
    const allowedOptionKeys = ['search_type', 'query', 'vector', 'embeddingAttempted', 'include_bridges'];
    const invalidKeys = Object.keys(normalizedOptions).filter(k => !allowedOptionKeys.includes(k));
    if (invalidKeys.length) {
        throw new TypeError(`Invalid option keys: ${invalidKeys.join(', ')}`);
    }

    let vector = null;
    let textQuery = null;
    const requestedSearchType = normalizedOptions.search_type || 'hybrid';
    let searchType = requestedSearchType;
    const hasExplicitVectorOption = Object.prototype.hasOwnProperty.call(normalizedOptions, 'vector') || normalizedOptions.embeddingAttempted === true;

    if (Array.isArray(queryOrVector)) {
        vector = queryOrVector;
        textQuery = normalizedOptions.query || null;
        if (!textQuery) {
            searchType = 'semantic';
        }
    } else if (typeof queryOrVector === 'string') {
        textQuery = queryOrVector;
        vector = normalizedOptions.vector || null;
    }

    // Attempt to obtain vector at HIGH priority if doing hybrid or semantic search and vector was not already attempted
    if (!vector && !hasExplicitVectorOption && textQuery && searchType !== 'keyword') {
        try {
            vector = await getEmbedding(textQuery, PRIORITY.HIGH, { mode: 'query' });
        } catch (e) {
            console.warn(`[searchBlobs] Embedding retrieval failed, falling back to keyword BM25: ${e.message}`);
        }
    }

    // Fallback: If vector could not be generated in hybrid mode, fall back to keyword BM25 search.
    // Explicit semantic mode must NOT silently fall back to lexical search.
    if (!vector && searchType === 'hybrid') {
        searchType = 'keyword';
    }
    if (!vector && searchType === 'semantic') {
        return [];
    }

    if (vector !== null) {
        if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIM || !vector.every(v => typeof v === 'number' && Number.isFinite(v))) {
            throw new TypeError(`vector must be a finite number[] of length ${EMBEDDING_DIM}`);
        }
    }

    const safeLimit = Math.max(1, Math.min(Number(limit) || 5, 100));
    let scopedRepoId = null;
    if (repositoryId !== undefined && repositoryId !== null && String(repositoryId).trim() !== '') {
        const repoStr = String(repositoryId).trim();
        if (!/^\d+$/.test(repoStr)) {
            throw new TypeError('repositoryId must be a positive integer');
        }
        const parsedRepoId = Number(repoStr);
        if (!Number.isSafeInteger(parsedRepoId) || parsedRepoId < 1 || parsedRepoId > MAX_INT4) {
            throw new TypeError('repositoryId must be within positive INT4 range');
        }
        scopedRepoId = parsedRepoId;
    }
    const activeModel = getActiveEmbedModel();
    const expandedQuery = textQuery ? buildExpandedEnglishQuery(textQuery) : '';
    const shouldBridge = (
        (requestedSearchType === 'hybrid' || normalizedOptions.include_bridges === true) &&
        normalizedOptions.include_bridges !== false &&
        Boolean(textQuery)
    );

    const repoFilterParam2 = scopedRepoId !== null ? 'AND b.repository_id = $2' : 'AND ($2::integer IS NULL)';
    const repoFilterParam4 = scopedRepoId !== null ? 'AND b.repository_id = $4' : 'AND ($4::integer IS NULL)';

    let snapshotState;
    try {
        snapshotState = scopedRepoId !== null ? await getRepoSnapshotState(scopedRepoId) : 'legacy';
    } catch (pgErr) {
        if (isHydraGitEnabled() && textQuery) {
            const hydraRepo = await resolveRepoNameForHydra(scopedRepoId);
            const hydraRows = (await searchHydraCodeBlobs(textQuery, safeLimit, hydraRepo, { search_type: requestedSearchType }))
                .filter(r => !isSensitiveRow(r));
            return filterHydraRowsForSearchType(hydraRows, textQuery, requestedSearchType);
        }
        throw pgErr;
    }
    if (snapshotState === 'managed_empty') {
        return [];
    }
    const useScopedRepoFiles = snapshotState === 'active';

    // 1. HYBRID SEARCH (RRF — HNSW + single-tsquery GIN + repo_files snapshot membership)
    if (searchType === 'hybrid' && vector && textQuery) {
        const vectorStr = `[${vector.join(',')}]`;
        const legacySql = `
            WITH tsq AS MATERIALIZED (
                SELECT (
                    plainto_tsquery('simple', $4)
                    || plainto_tsquery('english', $4)
                    || CASE WHEN $5 <> '' THEN websearch_to_tsquery('english', $5) ELSE ''::tsquery END
                ) AS q
            ),
            dense_raw AS MATERIALIZED (
                SELECT
                    b.id,
                    b.repository_id,
                    b.file_path,
                    b.last_seen_at,
                    b.created_at,
                    (1 - (b.embedding <=> $1::vector)) AS dense_sim
                FROM blobs b
                WHERE b.embedding IS NOT NULL
                  AND (b.embed_model IS NULL OR b.embed_model = $6)
                  ${repoFilterParam2}
                  AND (b.file_path IS NULL OR NOT EXISTS (
                      SELECT 1 FROM blobs b2
                      WHERE b2.repository_id = b.repository_id
                        AND b2.file_path = b.file_path
                        AND (
                            COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) > COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                            OR (
                                COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) = COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                                AND b2.id > b.id
                            )
                        )
                  ))
                ORDER BY b.embedding <=> $1::vector ASC
                LIMIT GREATEST(150, $3 * 20)
            ),
            dense_matches AS (
                SELECT
                    d.id,
                    d.dense_sim,
                    ROW_NUMBER() OVER (ORDER BY d.dense_sim DESC) AS dense_rank
                FROM dense_raw d
                ORDER BY d.dense_sim DESC
                LIMIT GREATEST(60, $3 * 10)
            ),
            lexical_raw AS MATERIALIZED (
                SELECT
                    b.id,
                    b.repository_id,
                    b.file_path,
                    b.last_seen_at,
                    b.created_at,
                    (
                        COALESCE(ts_rank_cd(b.tsv, plainto_tsquery('simple', $4)), 0.0) * 1.5 +
                        COALESCE(ts_rank_cd(b.tsv, plainto_tsquery('english', $4)), 0.0) * 1.25 +
                        CASE
                            WHEN $5 <> '' THEN COALESCE(ts_rank_cd(b.tsv, websearch_to_tsquery('english', $5)), 0.0)
                            ELSE 0.0
                        END
                    ) AS bm25_score
                FROM blobs b, tsq
                WHERE tsq.q <> ''::tsquery
                  AND b.tsv @@ tsq.q
                  ${repoFilterParam2}
                  AND (b.file_path IS NULL OR NOT EXISTS (
                      SELECT 1 FROM blobs b2
                      WHERE b2.repository_id = b.repository_id
                        AND b2.file_path = b.file_path
                        AND (
                            COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) > COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                            OR (
                                COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) = COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                                AND b2.id > b.id
                            )
                        )
                  ))
                ORDER BY bm25_score DESC
                LIMIT GREATEST(150, $3 * 20)
            ),
            lexical_matches AS (
                SELECT
                    l.id,
                    l.bm25_score,
                    ROW_NUMBER() OVER (ORDER BY l.bm25_score DESC) AS bm25_rank
                FROM lexical_raw l
                ORDER BY l.bm25_score DESC
                LIMIT GREATEST(60, $3 * 10)
            ),
            fused AS (
                SELECT 
                    COALESCE(d.id, l.id) AS id,
                    (
                        COALESCE(1.0 / (60.0 + d.dense_rank), 0.0) +
                        COALESCE(1.0 / (60.0 + l.bm25_rank), 0.0)
                    ) AS rrf_score,
                    COALESCE(d.dense_sim, 0.0) AS dense_sim,
                    COALESCE(l.bm25_score, 0.0) AS bm25_score
                FROM dense_matches d
                FULL OUTER JOIN lexical_matches l ON d.id = l.id
            )
            SELECT 
                b.id,
                b.repository_id,
                r.name AS project,
                COALESCE(b.summary, substring(encode(b.content, 'escape') from 1 for 500)) AS summary,
                b.symbol_spine,
                b.storage_mode,
                b.last_seen_at,
                COALESCE(b.file_name, b.id) AS file_name,
                b.file_path,
                (f.rrf_score * exp(-0.01 * GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - COALESCE(b.last_seen_at, b.created_at)))) / 86400.0)) AS similarity,
                f.dense_sim,
                f.bm25_score
            FROM fused f
            JOIN blobs b ON b.id = f.id
            JOIN repositories r ON r.id = b.repository_id
            ORDER BY similarity DESC NULLS LAST
            LIMIT $3;
        `;
        const scopedRepoFilesSql = `
            WITH tsq AS MATERIALIZED (
                SELECT (
                    plainto_tsquery('simple', $4)
                    || plainto_tsquery('english', $4)
                    || CASE WHEN $5 <> '' THEN websearch_to_tsquery('english', $5) ELSE ''::tsquery END
                ) AS q
            ),
            tsq_any AS MATERIALIZED (
                SELECT ${buildDisjunctiveTsQueryExpr('$4', '$5')} AS q
            ),
            dense_matches AS (
                SELECT
                    b.id,
                    rf.repository_id,
                    rf.file_path,
                    rf.file_name,
                    rf.last_seen_at,
                    b.created_at,
                    (1 - (b.embedding <=> $1::vector)) AS dense_sim,
                    ROW_NUMBER() OVER (ORDER BY b.embedding <=> $1::vector ASC) AS dense_rank
                FROM repo_files rf
                JOIN repositories r ON r.id = rf.repository_id
                JOIN blobs b ON b.id = rf.blob_id
                WHERE rf.repository_id = $2
                  AND r.active_snapshot_id IS NOT NULL
                  AND rf.snapshot_id = r.active_snapshot_id
                  AND b.embedding IS NOT NULL
                  AND (b.embed_model IS NULL OR b.embed_model = $6)
                ORDER BY b.embedding <=> $1::vector ASC
                LIMIT GREATEST(60, $3 * 10)
            ),
            lexical_matches AS (
                SELECT
                    b.id,
                    rf.repository_id,
                    rf.file_path,
                    rf.file_name,
                    rf.last_seen_at,
                    b.created_at,
                    (
                        COALESCE(ts_rank_cd((b.content_tsv || rf.path_tsv), plainto_tsquery('simple', $4)), 0.0) * 1.5 +
                        COALESCE(ts_rank_cd((b.content_tsv || rf.path_tsv), plainto_tsquery('english', $4)), 0.0) * 1.25 +
                        CASE
                            WHEN $5 <> '' THEN COALESCE(ts_rank_cd((b.content_tsv || rf.path_tsv), websearch_to_tsquery('english', $5)), 0.0)
                            ELSE 0.0
                        END
                    ) AS bm25_score,
                    ROW_NUMBER() OVER (ORDER BY (
                        COALESCE(ts_rank_cd((b.content_tsv || rf.path_tsv), plainto_tsquery('simple', $4)), 0.0) * 1.5 +
                        COALESCE(ts_rank_cd((b.content_tsv || rf.path_tsv), plainto_tsquery('english', $4)), 0.0) * 1.25 +
                        CASE
                            WHEN $5 <> '' THEN COALESCE(ts_rank_cd((b.content_tsv || rf.path_tsv), websearch_to_tsquery('english', $5)), 0.0)
                            ELSE 0.0
                        END
                    ) DESC) AS bm25_rank
                FROM repo_files rf
                JOIN repositories r ON r.id = rf.repository_id
                JOIN blobs b ON b.id = rf.blob_id, tsq, tsq_any
                WHERE rf.repository_id = $2
                  AND r.active_snapshot_id IS NOT NULL
                  AND rf.snapshot_id = r.active_snapshot_id
                  AND tsq.q <> ''::tsquery
                  AND ${buildPositiveDisjunctionClause('tsq_any')}
                  AND (b.content_tsv || rf.path_tsv) @@ tsq.q
                ORDER BY bm25_score DESC
                LIMIT GREATEST(60, $3 * 10)
            ),
            fused AS (
                SELECT
                    COALESCE(d.id, l.id) AS id,
                    COALESCE(d.repository_id, l.repository_id) AS repository_id,
                    COALESCE(d.file_path, l.file_path) AS file_path,
                    COALESCE(d.file_name, l.file_name) AS file_name,
                    COALESCE(d.last_seen_at, l.last_seen_at) AS last_seen_at,
                    COALESCE(d.created_at, l.created_at) AS created_at,
                    (
                        COALESCE(1.0 / (60.0 + d.dense_rank), 0.0) +
                        COALESCE(1.0 / (60.0 + l.bm25_rank), 0.0)
                    ) AS rrf_score,
                    COALESCE(d.dense_sim, 0.0) AS dense_sim,
                    COALESCE(l.bm25_score, 0.0) AS bm25_score
                FROM dense_matches d
                FULL OUTER JOIN lexical_matches l
                  ON d.repository_id = l.repository_id
                 AND d.file_path = l.file_path
            )
            SELECT
                b.id,
                f.repository_id,
                r.name AS project,
                COALESCE(b.summary, substring(encode(b.content, 'escape') from 1 for 500)) AS summary,
                b.symbol_spine,
                b.storage_mode,
                f.last_seen_at,
                COALESCE(f.file_name, b.id) AS file_name,
                f.file_path,
                (f.rrf_score * exp(-0.01 * GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - COALESCE(f.last_seen_at, f.created_at)))) / 86400.0)) AS similarity,
                f.dense_sim,
                f.bm25_score
            FROM fused f
            JOIN blobs b ON b.id = f.id
            JOIN repositories r ON r.id = f.repository_id
            ORDER BY similarity DESC NULLS LAST
            LIMIT $3;
        `;
        const crossRepoSnapshotSql = `
            WITH tsq AS MATERIALIZED (
                SELECT (
                    plainto_tsquery('simple', $4)
                    || plainto_tsquery('english', $4)
                    || CASE WHEN $5 <> '' THEN websearch_to_tsquery('english', $5) ELSE ''::tsquery END
                ) AS q
            ),
            tsq_any AS MATERIALIZED (
                SELECT ${buildDisjunctiveTsQueryExpr('$4', '$5')} AS q
            ),
            dense_hnsw AS MATERIALIZED (
                SELECT
                    b.id,
                    (1 - (b.embedding <=> $1::vector)) AS dense_sim
                FROM blobs b
                WHERE b.embedding IS NOT NULL
                  AND (b.embed_model IS NULL OR b.embed_model = $6)
                  AND ($2::integer IS NULL)
                  AND (
                      EXISTS (
                          SELECT 1 FROM repo_files rf
                          JOIN repositories r ON r.id = rf.repository_id
                          WHERE rf.blob_id = b.id
                            AND r.active_snapshot_id IS NOT NULL
                            AND rf.snapshot_id = r.active_snapshot_id
                      )
                      OR (
                          EXISTS (
                              SELECT 1 FROM repositories r
                              WHERE r.id = b.repository_id
                                AND r.active_snapshot_id IS NULL
                                AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                          )
                          AND (b.file_path IS NULL OR NOT EXISTS (
                              SELECT 1 FROM blobs b2
                              WHERE b2.repository_id = b.repository_id
                                AND b2.file_path = b.file_path
                                AND (
                                    COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) > COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                                    OR (
                                        COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) = COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                                        AND b2.id > b.id
                                    )
                                )
                          ))
                      )
                  )
                ORDER BY b.embedding <=> $1::vector ASC
                LIMIT GREATEST(150, $3 * 20)
            ),
            dense_expanded AS (
                SELECT
                    dh.id,
                    rf.repository_id,
                    rf.file_path,
                    rf.file_name,
                    rf.last_seen_at,
                    b.created_at,
                    dh.dense_sim
                FROM dense_hnsw dh
                JOIN repo_files rf ON rf.blob_id = dh.id
                JOIN blobs b ON b.id = dh.id
                JOIN repositories r ON r.id = rf.repository_id
                WHERE r.active_snapshot_id IS NOT NULL
                  AND rf.snapshot_id = r.active_snapshot_id
                UNION ALL
                SELECT
                    dh.id,
                    b.repository_id,
                    b.file_path,
                    COALESCE(b.file_name, b.id) AS file_name,
                    b.last_seen_at,
                    b.created_at,
                    dh.dense_sim
                FROM dense_hnsw dh
                JOIN blobs b ON b.id = dh.id
                JOIN repositories r ON r.id = b.repository_id
                WHERE r.active_snapshot_id IS NULL
                  AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                  AND (b.file_path IS NULL OR NOT EXISTS (
                      SELECT 1 FROM blobs b2
                      WHERE b2.repository_id = b.repository_id
                        AND b2.file_path = b.file_path
                        AND (
                            COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) > COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                            OR (
                                COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) = COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                                AND b2.id > b.id
                            )
                        )
                  ))
            ),
            dense_matches AS (
                SELECT
                    d.*,
                    ROW_NUMBER() OVER (ORDER BY d.dense_sim DESC) AS dense_rank
                FROM dense_expanded d
                ORDER BY d.dense_sim DESC
                LIMIT GREATEST(60, $3 * 10)
            ),
            lexical_expanded AS (
                SELECT
                    b.id,
                    rf.repository_id,
                    rf.file_path,
                    rf.file_name,
                    rf.last_seen_at,
                    b.created_at,
                    (
                        COALESCE(ts_rank_cd((b.content_tsv || rf.path_tsv), plainto_tsquery('simple', $4)), 0.0) * 1.5 +
                        COALESCE(ts_rank_cd((b.content_tsv || rf.path_tsv), plainto_tsquery('english', $4)), 0.0) * 1.25 +
                        CASE
                            WHEN $5 <> '' THEN COALESCE(ts_rank_cd((b.content_tsv || rf.path_tsv), websearch_to_tsquery('english', $5)), 0.0)
                            ELSE 0.0
                        END
                    ) AS bm25_score
                FROM repo_files rf
                JOIN blobs b ON b.id = rf.blob_id
                JOIN repositories r ON r.id = rf.repository_id, tsq, tsq_any
                WHERE r.active_snapshot_id IS NOT NULL
                  AND rf.snapshot_id = r.active_snapshot_id
                  AND ($2::integer IS NULL)
                  AND tsq.q <> ''::tsquery
                  AND ${buildPositiveDisjunctionClause('tsq_any')}
                  AND (b.content_tsv || rf.path_tsv) @@ tsq.q
                UNION ALL
                SELECT
                    b.id,
                    b.repository_id,
                    b.file_path,
                    COALESCE(b.file_name, b.id) AS file_name,
                    b.last_seen_at,
                    b.created_at,
                    (
                        COALESCE(ts_rank_cd(b.tsv, plainto_tsquery('simple', $4)), 0.0) * 1.5 +
                        COALESCE(ts_rank_cd(b.tsv, plainto_tsquery('english', $4)), 0.0) * 1.25 +
                        CASE
                            WHEN $5 <> '' THEN COALESCE(ts_rank_cd(b.tsv, websearch_to_tsquery('english', $5)), 0.0)
                            ELSE 0.0
                        END
                    ) AS bm25_score
                FROM blobs b
                JOIN repositories r ON r.id = b.repository_id, tsq
                WHERE r.active_snapshot_id IS NULL
                  AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                  AND ($2::integer IS NULL)
                  AND tsq.q <> ''::tsquery
                  AND b.tsv @@ tsq.q
                  AND (b.file_path IS NULL OR NOT EXISTS (
                      SELECT 1 FROM blobs b2
                      WHERE b2.repository_id = b.repository_id
                        AND b2.file_path = b.file_path
                        AND (
                            COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) > COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                            OR (
                                COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) = COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                                AND b2.id > b.id
                            )
                        )
                  ))
            ),
            lexical_matches AS (
                SELECT
                    l.*,
                    ROW_NUMBER() OVER (ORDER BY l.bm25_score DESC) AS bm25_rank
                FROM lexical_expanded l
                ORDER BY l.bm25_score DESC
                LIMIT GREATEST(60, $3 * 10)
            ),
            fused AS (
                SELECT
                    COALESCE(d.id, l.id) AS id,
                    COALESCE(d.repository_id, l.repository_id) AS repository_id,
                    COALESCE(d.file_path, l.file_path) AS file_path,
                    COALESCE(d.file_name, l.file_name) AS file_name,
                    COALESCE(d.last_seen_at, l.last_seen_at) AS last_seen_at,
                    COALESCE(d.created_at, l.created_at) AS created_at,
                    (
                        COALESCE(1.0 / (60.0 + d.dense_rank), 0.0) +
                        COALESCE(1.0 / (60.0 + l.bm25_rank), 0.0)
                    ) AS rrf_score,
                    COALESCE(d.dense_sim, 0.0) AS dense_sim,
                    COALESCE(l.bm25_score, 0.0) AS bm25_score
                FROM dense_matches d
                FULL OUTER JOIN lexical_matches l
                  ON d.repository_id = l.repository_id
                 AND COALESCE(d.file_path, d.id) = COALESCE(l.file_path, l.id)
            )
            SELECT
                b.id,
                f.repository_id,
                r.name AS project,
                COALESCE(b.summary, substring(encode(b.content, 'escape') from 1 for 500)) AS summary,
                b.symbol_spine,
                b.storage_mode,
                f.last_seen_at,
                COALESCE(f.file_name, b.id) AS file_name,
                f.file_path,
                (f.rrf_score * exp(-0.01 * GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - COALESCE(f.last_seen_at, f.created_at)))) / 86400.0)) AS similarity,
                f.dense_sim,
                f.bm25_score
            FROM fused f
            JOIN blobs b ON b.id = f.id
            JOIN repositories r ON r.id = f.repository_id
            ORDER BY similarity DESC NULLS LAST
            LIMIT $3;
        `;
        const sql = scopedRepoId !== null
            ? (useScopedRepoFiles ? scopedRepoFilesSql : legacySql)
            : crossRepoSnapshotSql;
        const params = [vectorStr, scopedRepoId, safeLimit, textQuery, expandedQuery, activeModel];
        let res;
        try {
            const stripHybridModel = (targetSql) => targetSql.replace(/\s*AND \(b\.embed_model IS NULL OR b\.embed_model = \$6\)/g, '');
            const stripHybridSpine = (targetSql) => targetSql.replace(/b\.symbol_spine,/g, 'NULL::text AS symbol_spine,');
            res = await querySnapshotFtsWithTargetedFallback(
                sql,
                params,
                legacySql,
                (targetSql) => ({
                    sql: stripHybridSpine(stripHybridModel(targetSql)),
                    params: [vectorStr, scopedRepoId, safeLimit, textQuery, expandedQuery]
                }),
                stripHybridSpine,
                (targetSql) => ({
                    sql: stripHybridModel(targetSql),
                    params: [vectorStr, scopedRepoId, safeLimit, textQuery, expandedQuery]
                })
            );
        } catch (pgErr) {
            if (isHydraGitEnabled()) {
                const hydraRepo = await resolveRepoNameForHydra(scopedRepoId);
                const hydraRows = (await searchHydraCodeBlobs(textQuery, safeLimit, hydraRepo, { search_type: requestedSearchType }))
                    .filter(r => !isSensitiveRow(r));
                return filterHydraRowsForSearchType(hydraRows, textQuery, requestedSearchType);
            }
            throw pgErr;
        }
        const safeRows = res.rows.filter(r => !isSensitiveRow(r));
        if (safeRows.length > 0) {
            const calibratedRows = safeRows.map((row) => ({
                ...row,
                dense_sim: Number(row.dense_sim) > 0
                    ? calibrateQuerySimilarity(Number(row.dense_sim), { model: activeModel, queryVec: vector })
                    : 0
            }));
            if (shouldBridge) {
                const bridged = await expandCodeGraphBridges(calibratedRows, textQuery, {
                    queryFn: query,
                    repositoryId: scopedRepoId,
                    limit: safeLimit
                });
                return bridged.filter(r => !isSensitiveRow(r));
            }
            return calibratedRows;
        }
        // If hybrid yielded 0 rows, fall through to dense search
    }

    // 2. DENSE SEMANTIC SEARCH (Pure vector — HNSW + repo_files snapshot membership)
    if (vector) {
        const vectorStr = `[${vector.join(',')}]`;
        const legacySql = `
            WITH ann_raw AS MATERIALIZED (
                SELECT 
                    b.id,
                    b.repository_id,
                    b.summary,
                    b.symbol_spine,
                    b.storage_mode,
                    b.last_seen_at,
                    b.created_at,
                    b.file_name,
                    b.file_path,
                    (b.embedding <=> $1::vector) AS cosine_dist
                FROM blobs b
                WHERE b.embedding IS NOT NULL
                  AND (b.embed_model IS NULL OR b.embed_model = $4)
                  ${repoFilterParam2}
                  AND (b.file_path IS NULL OR NOT EXISTS (
                      SELECT 1 FROM blobs b2
                      WHERE b2.repository_id = b.repository_id
                        AND b2.file_path = b.file_path
                        AND (
                            COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) > COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                            OR (
                                COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) = COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                                AND b2.id > b.id
                            )
                        )
                  ))
                ORDER BY b.embedding <=> $1::vector ASC
                LIMIT GREATEST(150, $3 * 20)
            ),
            ann_candidates AS (
                SELECT *
                FROM ann_raw a
                ORDER BY a.cosine_dist ASC
                LIMIT GREATEST(60, $3 * 10)
            )
            SELECT 
                c.id,
                c.repository_id,
                r.name AS project,
                COALESCE(c.summary, substring(encode(full_b.content, 'escape') from 1 for 500)) AS summary,
                c.symbol_spine,
                c.storage_mode,
                c.last_seen_at,
                COALESCE(c.file_name, c.id) AS file_name,
                c.file_path,
                (1 - c.cosine_dist) AS raw_dense_sim,
                exp(-0.01 * GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - COALESCE(c.last_seen_at, c.created_at)))) / 86400.0) AS decay_factor,
                (1 - c.cosine_dist) 
                    * exp(-0.01 * GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - COALESCE(c.last_seen_at, c.created_at)))) / 86400.0)
                AS similarity
            FROM ann_candidates c
            JOIN blobs full_b ON full_b.id = c.id
            JOIN repositories r ON r.id = c.repository_id
            ORDER BY similarity DESC NULLS LAST
            LIMIT $3;
        `;
        const scopedRepoFilesSql = `
            WITH ann_candidates AS (
                SELECT
                    b.id,
                    rf.repository_id,
                    b.summary,
                    b.symbol_spine,
                    b.storage_mode,
                    rf.last_seen_at,
                    b.created_at,
                    rf.file_name,
                    rf.file_path,
                    (b.embedding <=> $1::vector) AS cosine_dist
                FROM repo_files rf
                JOIN repositories r ON r.id = rf.repository_id
                JOIN blobs b ON b.id = rf.blob_id
                WHERE rf.repository_id = $2
                  AND r.active_snapshot_id IS NOT NULL
                  AND rf.snapshot_id = r.active_snapshot_id
                  AND b.embedding IS NOT NULL
                  AND (b.embed_model IS NULL OR b.embed_model = $4)
                ORDER BY b.embedding <=> $1::vector ASC
                LIMIT GREATEST(60, $3 * 10)
            )
            SELECT
                c.id,
                c.repository_id,
                r.name AS project,
                COALESCE(c.summary, substring(encode(full_b.content, 'escape') from 1 for 500)) AS summary,
                c.symbol_spine,
                c.storage_mode,
                c.last_seen_at,
                COALESCE(c.file_name, c.id) AS file_name,
                c.file_path,
                (1 - c.cosine_dist) AS raw_dense_sim,
                exp(-0.01 * GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - COALESCE(c.last_seen_at, c.created_at)))) / 86400.0) AS decay_factor,
                (1 - c.cosine_dist)
                    * exp(-0.01 * GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - COALESCE(c.last_seen_at, c.created_at)))) / 86400.0)
                AS similarity
            FROM ann_candidates c
            JOIN blobs full_b ON full_b.id = c.id
            JOIN repositories r ON r.id = c.repository_id
            ORDER BY similarity DESC NULLS LAST
            LIMIT $3;
        `;
        const crossRepoSnapshotSql = `
            WITH ann_hnsw AS MATERIALIZED (
                SELECT
                    b.id,
                    (b.embedding <=> $1::vector) AS cosine_dist
                FROM blobs b
                WHERE b.embedding IS NOT NULL
                  AND (b.embed_model IS NULL OR b.embed_model = $4)
                  AND ($2::integer IS NULL)
                  AND (
                      EXISTS (
                          SELECT 1 FROM repo_files rf
                          JOIN repositories r ON r.id = rf.repository_id
                          WHERE rf.blob_id = b.id
                            AND r.active_snapshot_id IS NOT NULL
                            AND rf.snapshot_id = r.active_snapshot_id
                      )
                      OR (
                          EXISTS (
                              SELECT 1 FROM repositories r
                              WHERE r.id = b.repository_id
                                AND r.active_snapshot_id IS NULL
                                AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                          )
                          AND (b.file_path IS NULL OR NOT EXISTS (
                              SELECT 1 FROM blobs b2
                              WHERE b2.repository_id = b.repository_id
                                AND b2.file_path = b.file_path
                                AND (
                                    COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) > COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                                    OR (
                                        COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) = COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                                        AND b2.id > b.id
                                    )
                                )
                          ))
                      )
                  )
                ORDER BY b.embedding <=> $1::vector ASC
                LIMIT GREATEST(150, $3 * 20)
            ),
            ann_expanded AS (
                SELECT
                    ah.id,
                    rf.repository_id,
                    b.summary,
                    b.symbol_spine,
                    b.storage_mode,
                    rf.last_seen_at,
                    b.created_at,
                    rf.file_name,
                    rf.file_path,
                    ah.cosine_dist
                FROM ann_hnsw ah
                JOIN repo_files rf ON rf.blob_id = ah.id
                JOIN blobs b ON b.id = ah.id
                JOIN repositories r ON r.id = rf.repository_id
                WHERE r.active_snapshot_id IS NOT NULL
                  AND rf.snapshot_id = r.active_snapshot_id
                UNION ALL
                SELECT
                    ah.id,
                    b.repository_id,
                    b.summary,
                    b.symbol_spine,
                    b.storage_mode,
                    b.last_seen_at,
                    b.created_at,
                    b.file_name,
                    b.file_path,
                    ah.cosine_dist
                FROM ann_hnsw ah
                JOIN blobs b ON b.id = ah.id
                JOIN repositories r ON r.id = b.repository_id
                WHERE r.active_snapshot_id IS NULL
                  AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                  AND (b.file_path IS NULL OR NOT EXISTS (
                      SELECT 1 FROM blobs b2
                      WHERE b2.repository_id = b.repository_id
                        AND b2.file_path = b.file_path
                        AND (
                            COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) > COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                            OR (
                                COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) = COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                                AND b2.id > b.id
                            )
                        )
                  ))
            ),
            ann_candidates AS (
                SELECT *
                FROM ann_expanded a
                ORDER BY a.cosine_dist ASC
                LIMIT GREATEST(60, $3 * 10)
            )
            SELECT
                c.id,
                c.repository_id,
                r.name AS project,
                COALESCE(c.summary, substring(encode(full_b.content, 'escape') from 1 for 500)) AS summary,
                c.symbol_spine,
                c.storage_mode,
                c.last_seen_at,
                COALESCE(c.file_name, c.id) AS file_name,
                c.file_path,
                (1 - c.cosine_dist) AS raw_dense_sim,
                exp(-0.01 * GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - COALESCE(c.last_seen_at, c.created_at)))) / 86400.0) AS decay_factor,
                (1 - c.cosine_dist)
                    * exp(-0.01 * GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - COALESCE(c.last_seen_at, c.created_at)))) / 86400.0)
                AS similarity
            FROM ann_candidates c
            JOIN blobs full_b ON full_b.id = c.id
            JOIN repositories r ON r.id = c.repository_id
            ORDER BY similarity DESC NULLS LAST
            LIMIT $3;
        `;
        const denseFetchLimit = Math.max(20, safeLimit * 4);
        const sql = scopedRepoId !== null
            ? (useScopedRepoFiles ? scopedRepoFilesSql : legacySql)
            : crossRepoSnapshotSql;
        const params = [vectorStr, scopedRepoId, denseFetchLimit, activeModel];
        let res;
        try {
            const stripDenseModel = (targetSql) => targetSql.replace(/\s*AND \(b\.embed_model IS NULL OR b\.embed_model = \$4\)/g, '');
            const stripDenseSpine = (targetSql) => targetSql
                .replace(/b\.symbol_spine,/g, 'NULL::text AS symbol_spine,')
                .replace(/c\.symbol_spine,/g, 'NULL::text AS symbol_spine,');
            res = await querySnapshotFtsWithTargetedFallback(
                sql,
                params,
                legacySql,
                (targetSql) => ({
                    sql: stripDenseSpine(stripDenseModel(targetSql)),
                    params: [vectorStr, scopedRepoId, denseFetchLimit]
                }),
                stripDenseSpine,
                (targetSql) => ({
                    sql: stripDenseModel(targetSql),
                    params: [vectorStr, scopedRepoId, denseFetchLimit]
                })
            );
        } catch (pgErr) {
            if (isHydraGitEnabled() && textQuery) {
                const hydraRepo = await resolveRepoNameForHydra(scopedRepoId);
                const hydraRows = (await searchHydraCodeBlobs(textQuery, safeLimit, hydraRepo, { search_type: requestedSearchType }))
                    .filter(r => !isSensitiveRow(r));
                return filterHydraRowsForSearchType(hydraRows, textQuery, requestedSearchType);
            }
            throw pgErr;
        }
        const safeDenseRows = res.rows.filter(r => !isSensitiveRow(r));
        if (safeDenseRows.length > 0 || !textQuery || searchType === 'semantic') {
            const calibratedRows = safeDenseRows.map((row) => {
                const rawDense = row.raw_dense_sim !== undefined
                    ? Number(row.raw_dense_sim)
                    : Number(row.similarity || 0);
                const decay = row.decay_factor !== undefined ? Number(row.decay_factor) : 1.0;
                const calibratedDense = calibrateQuerySimilarity(rawDense, {
                    model: activeModel,
                    queryVec: vector
                });
                const rest = { ...row };
                delete rest.raw_dense_sim;
                delete rest.decay_factor;
                return {
                    ...rest,
                    dense_sim: calibratedDense,
                    similarity: calibratedDense * decay
                };
            });
            calibratedRows.sort((a, b) => (Number(b.similarity) || 0) - (Number(a.similarity) || 0));
            const topCalibratedRows = calibratedRows.slice(0, safeLimit);
            if (shouldBridge && topCalibratedRows.length > 0) {
                const bridged = await expandCodeGraphBridges(topCalibratedRows, textQuery, {
                    queryFn: query,
                    repositoryId: scopedRepoId,
                    limit: safeLimit
                });
                return bridged.filter(r => !isSensitiveRow(r));
            }
            return topCalibratedRows;
        }
    }

    // 3. LEXICAL BM25 SEARCH (Fallback or pure keyword — single combined tsquery + repo_files snapshot membership)
    if (textQuery) {
        const escapedLike = escapeIlike(textQuery);
        const legacySql = `
            WITH tsq AS MATERIALIZED (
                SELECT (
                    plainto_tsquery('simple', $1)
                    || plainto_tsquery('english', $1)
                    || CASE WHEN $3 <> '' THEN websearch_to_tsquery('english', $3) ELSE ''::tsquery END
                ) AS q
            ),
            lexical_raw AS MATERIALIZED (
                SELECT
                    b.id,
                    b.repository_id,
                    b.summary,
                    b.symbol_spine,
                    b.storage_mode,
                    b.last_seen_at,
                    b.created_at,
                    b.file_name,
                    b.file_path,
                    (
                        GREATEST(
                            COALESCE(ts_rank_cd(b.tsv, plainto_tsquery('simple', $1)), 0.0) * 1.5 +
                            COALESCE(ts_rank_cd(b.tsv, plainto_tsquery('english', $1)), 0.0) * 1.25 +
                            CASE
                                WHEN $3 <> '' THEN COALESCE(ts_rank_cd(b.tsv, websearch_to_tsquery('english', $3)), 0.0)
                                ELSE 0.0
                            END,
                            0.1
                        ) * exp(-0.01 * GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - COALESCE(b.last_seen_at, b.created_at)))) / 86400.0)
                    ) AS similarity
                FROM blobs b, tsq
                WHERE (
                    (tsq.q <> ''::tsquery AND b.tsv @@ tsq.q)
                    OR b.file_name ILIKE '%' || $2 || '%'
                    OR b.file_path ILIKE '%' || $2 || '%'
                )
                  ${repoFilterParam4}
                  AND (b.file_path IS NULL OR NOT EXISTS (
                      SELECT 1 FROM blobs b2
                      WHERE b2.repository_id = b.repository_id
                        AND b2.file_path = b.file_path
                        AND (
                            COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) > COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                            OR (
                                COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) = COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                                AND b2.id > b.id
                            )
                        )
                  ))
                ORDER BY similarity DESC NULLS LAST
                LIMIT GREATEST(150, $5 * 20)
            )
            SELECT
                l.id,
                l.repository_id,
                r.name AS project,
                COALESCE(l.summary, substring(encode(full_b.content, 'escape') from 1 for 500)) AS summary,
                l.symbol_spine,
                l.storage_mode,
                l.last_seen_at,
                COALESCE(l.file_name, l.id) AS file_name,
                l.file_path,
                l.similarity
            FROM lexical_raw l
            JOIN blobs full_b ON full_b.id = l.id
            JOIN repositories r ON r.id = l.repository_id
            ORDER BY l.similarity DESC NULLS LAST
            LIMIT $5;
        `;
        const scopedRepoFilesSql = `
            WITH tsq AS MATERIALIZED (
                SELECT (
                    plainto_tsquery('simple', $1)
                    || plainto_tsquery('english', $1)
                    || CASE WHEN $3 <> '' THEN websearch_to_tsquery('english', $3) ELSE ''::tsquery END
                ) AS q
            ),
            lexical_raw AS MATERIALIZED (
                SELECT
                    b.id,
                    rf.repository_id,
                    b.summary,
                    b.symbol_spine,
                    b.storage_mode,
                    rf.last_seen_at,
                    b.created_at,
                    rf.file_name,
                    rf.file_path,
                    (
                        GREATEST(
                            COALESCE(ts_rank_cd((b.content_tsv || rf.path_tsv), plainto_tsquery('simple', $1)), 0.0) * 1.5 +
                            COALESCE(ts_rank_cd((b.content_tsv || rf.path_tsv), plainto_tsquery('english', $1)), 0.0) * 1.25 +
                            CASE
                                WHEN $3 <> '' THEN COALESCE(ts_rank_cd((b.content_tsv || rf.path_tsv), websearch_to_tsquery('english', $3)), 0.0)
                                ELSE 0.0
                            END,
                            0.1
                        ) * exp(-0.01 * GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - COALESCE(rf.last_seen_at, b.created_at)))) / 86400.0)
                    ) AS similarity
                FROM repo_files rf
                JOIN repositories r ON r.id = rf.repository_id
                JOIN blobs b ON b.id = rf.blob_id, tsq
                WHERE rf.repository_id = $4
                  AND r.active_snapshot_id IS NOT NULL
                  AND rf.snapshot_id = r.active_snapshot_id
                  AND (
                      (tsq.q <> ''::tsquery AND (b.content_tsv @@ ${buildDisjunctiveTsQueryExpr('$1', '$3')} OR rf.path_tsv @@ ${buildDisjunctiveTsQueryExpr('$1', '$3')}) AND (b.content_tsv || rf.path_tsv) @@ tsq.q)
                      OR rf.file_name ILIKE '%' || $2 || '%'
                      OR rf.file_path ILIKE '%' || $2 || '%'
                  )
                ORDER BY similarity DESC NULLS LAST
                LIMIT $5
            )
            SELECT
                l.id,
                l.repository_id,
                r.name AS project,
                COALESCE(l.summary, substring(encode(full_b.content, 'escape') from 1 for 500)) AS summary,
                l.symbol_spine,
                l.storage_mode,
                l.last_seen_at,
                COALESCE(l.file_name, l.id) AS file_name,
                l.file_path,
                l.similarity
            FROM lexical_raw l
            JOIN blobs full_b ON full_b.id = l.id
            JOIN repositories r ON r.id = l.repository_id
            ORDER BY l.similarity DESC NULLS LAST
            LIMIT $5;
        `;
        const crossRepoSnapshotSql = `
            WITH tsq AS MATERIALIZED (
                SELECT (
                    plainto_tsquery('simple', $1)
                    || plainto_tsquery('english', $1)
                    || CASE WHEN $3 <> '' THEN websearch_to_tsquery('english', $3) ELSE ''::tsquery END
                ) AS q
            ),
            lexical_raw AS MATERIALIZED (
                SELECT
                    b.id,
                    rf.repository_id,
                    b.summary,
                    b.symbol_spine,
                    b.storage_mode,
                    rf.last_seen_at,
                    b.created_at,
                    rf.file_name,
                    rf.file_path,
                    (
                        GREATEST(
                            COALESCE(ts_rank_cd((b.content_tsv || rf.path_tsv), plainto_tsquery('simple', $1)), 0.0) * 1.5 +
                            COALESCE(ts_rank_cd((b.content_tsv || rf.path_tsv), plainto_tsquery('english', $1)), 0.0) * 1.25 +
                            CASE
                                WHEN $3 <> '' THEN COALESCE(ts_rank_cd((b.content_tsv || rf.path_tsv), websearch_to_tsquery('english', $3)), 0.0)
                                ELSE 0.0
                            END,
                            0.1
                        ) * exp(-0.01 * GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - COALESCE(rf.last_seen_at, b.created_at)))) / 86400.0)
                    ) AS similarity
                FROM repo_files rf
                JOIN blobs b ON b.id = rf.blob_id
                JOIN repositories r ON r.id = rf.repository_id, tsq
                WHERE r.active_snapshot_id IS NOT NULL
                  AND rf.snapshot_id = r.active_snapshot_id
                  AND ($4::integer IS NULL)
                  AND (
                      (tsq.q <> ''::tsquery AND (b.content_tsv @@ ${buildDisjunctiveTsQueryExpr('$1', '$3')} OR rf.path_tsv @@ ${buildDisjunctiveTsQueryExpr('$1', '$3')}) AND (b.content_tsv || rf.path_tsv) @@ tsq.q)
                      OR rf.file_name ILIKE '%' || $2 || '%'
                      OR rf.file_path ILIKE '%' || $2 || '%'
                  )
                UNION ALL
                SELECT
                    b.id,
                    b.repository_id,
                    b.summary,
                    b.symbol_spine,
                    b.storage_mode,
                    b.last_seen_at,
                    b.created_at,
                    b.file_name,
                    b.file_path,
                    (
                        GREATEST(
                            COALESCE(ts_rank_cd(b.tsv, plainto_tsquery('simple', $1)), 0.0) * 1.5 +
                            COALESCE(ts_rank_cd(b.tsv, plainto_tsquery('english', $1)), 0.0) * 1.25 +
                            CASE
                                WHEN $3 <> '' THEN COALESCE(ts_rank_cd(b.tsv, websearch_to_tsquery('english', $3)), 0.0)
                                ELSE 0.0
                            END,
                            0.1
                        ) * exp(-0.01 * GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - COALESCE(b.last_seen_at, b.created_at)))) / 86400.0)
                    ) AS similarity
                FROM blobs b
                JOIN repositories r ON r.id = b.repository_id, tsq
                WHERE r.active_snapshot_id IS NULL
                  AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                  AND ($4::integer IS NULL)
                  AND (
                      (tsq.q <> ''::tsquery AND b.tsv @@ tsq.q)
                      OR b.file_name ILIKE '%' || $2 || '%'
                      OR b.file_path ILIKE '%' || $2 || '%'
                  )
                  AND (b.file_path IS NULL OR NOT EXISTS (
                      SELECT 1 FROM blobs b2
                      WHERE b2.repository_id = b.repository_id
                        AND b2.file_path = b.file_path
                        AND (
                            COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) > COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                            OR (
                                COALESCE(b2.last_seen_at, b2.created_at, '-infinity'::timestamptz) = COALESCE(b.last_seen_at, b.created_at, '-infinity'::timestamptz)
                                AND b2.id > b.id
                            )
                        )
                  ))
            )
            SELECT
                l.id,
                l.repository_id,
                r.name AS project,
                COALESCE(l.summary, substring(encode(full_b.content, 'escape') from 1 for 500)) AS summary,
                l.symbol_spine,
                l.storage_mode,
                l.last_seen_at,
                COALESCE(l.file_name, l.id) AS file_name,
                l.file_path,
                l.similarity
            FROM lexical_raw l
            JOIN blobs full_b ON full_b.id = l.id
            JOIN repositories r ON r.id = l.repository_id
            ORDER BY l.similarity DESC NULLS LAST
            LIMIT $5;
        `;
        const sql = scopedRepoId !== null
            ? (useScopedRepoFiles ? scopedRepoFilesSql : legacySql)
            : crossRepoSnapshotSql;
        const params = [textQuery, escapedLike, expandedQuery, scopedRepoId, safeLimit];
        try {
            const res = await querySnapshotFtsWithTargetedFallback(sql, params, legacySql, (targetSql) => ({
                sql: targetSql
                    .replace(/b\.symbol_spine,/g, 'NULL::text AS symbol_spine,')
                    .replace(/l\.symbol_spine,/g, 'NULL::text AS symbol_spine,'),
                params
            }));
            const safeLexRows = res.rows.filter(r => !isSensitiveRow(r));
            if (shouldBridge && safeLexRows.length > 0) {
                const bridged = await expandCodeGraphBridges(safeLexRows, textQuery, {
                    queryFn: query,
                    repositoryId: scopedRepoId,
                    limit: safeLimit
                });
                return bridged.filter(r => !isSensitiveRow(r));
            }
            return safeLexRows;
        } catch (pgErr) {
            if (isHydraGitEnabled()) {
                const hydraRepo = await resolveRepoNameForHydra(scopedRepoId);
                const hydraRows = (await searchHydraCodeBlobs(textQuery, safeLimit, hydraRepo, { search_type: requestedSearchType }))
                    .filter(r => !isSensitiveRow(r));
                return filterHydraRowsForSearchType(hydraRows, textQuery, requestedSearchType);
            }
            throw pgErr;
        }
    }

    return [];
}

/**
 * Resolve exact code snippet for a symbol on demand from local disk pointer when
 * code_symbols.content is null or stores compact '[POINTER_TOKENS]' FTS index tokens.
 * Supports an optional per-batch fileCache Map to prevent redundant disk reads.
 */
export async function resolveSymbolSnippet(symbol, fileCache = null) {
    if (!symbol) return null;
    const rawContent = symbol.content ? String(symbol.content) : '';
    const isPointerTokens = rawContent.startsWith('[POINTER_TOKENS]');

    if (rawContent && !isPointerTokens) {
        return rawContent;
    }

    if (symbol.file_path && (symbol.project || symbol.repository_id)) {
        const cacheKey = `${symbol.blob_id || ''}::${symbol.repository_id || ''}::${symbol.project || ''}::${symbol.file_path}`;
        let readPromise;
        if (fileCache && fileCache.has(cacheKey)) {
            readPromise = fileCache.get(cacheKey);
        } else {
            readPromise = resolveBlobContentWithMeta({
                id: symbol.blob_id || `sym-${symbol.id || '0'}`,
                repository_id: symbol.repository_id,
                project: symbol.project,
                file_path: symbol.file_path,
                storage_mode: 'pointer'
            });
            if (fileCache) fileCache.set(cacheKey, readPromise);
        }
        const resolved = await readPromise;
        const isMeta = resolved && typeof resolved === 'object' && !Buffer.isBuffer(resolved) && 'buffer' in resolved;
        const buf = isMeta ? resolved.buffer : resolved;
        const contentDrifted = isMeta ? Boolean(resolved.contentDrifted) : false;
        const contentUnverified = isMeta ? Boolean(resolved.contentUnverified) : false;
        if (contentDrifted || contentUnverified) {
            if (isPointerTokens) {
                return symbol.signature || rawContent.replace(/^\[POINTER_TOKENS\]\n?/, '') || '';
            }
            return rawContent || symbol.signature || '';
        }
        if (buf && !buf.subarray(0, 1024).includes(0)) {
            const text = buf.toString('utf-8');
            const lines = text.split('\n');
            const startIdx = Math.max(0, (Number(symbol.start_line) || 1) - 1);
            const rawEnd = Number(symbol.end_line);
            const endIdx = Math.min(lines.length, rawEnd > startIdx ? rawEnd : (startIdx + 25));
            const sliced = lines.slice(startIdx, endIdx).join('\n');
            if (sliced.trim().length > 0) {
                return sliced;
            }
        }
    }

    if (isPointerTokens) {
        return symbol.signature || rawContent.replace(/^\[POINTER_TOKENS\]\n?/, '');
    }
    return symbol.signature || null;
}

/**
 * Search code symbols (functions, classes, methods, routes, sections) across repositories.
 * Matches exact symbol names first, then prefix/substring (pg_trgm), then full-text simple tsv.
 * 
 * @param {string} queryText - The symbol name or query.
 * @param {number} limit - Maximum symbols to return.
 * @param {number|null} repositoryId - Optional repository filter.
 * @param {object} options - Optional filters { symbol_type: 'function'|'class'|'method'|'route'|'section' }.
 * @returns {Promise<Array>}
 */
export async function searchSymbols(queryText, limit = 10, repositoryId = null, options = {}) {
    const rawQuery = String(queryText || '').trim();
    if (!rawQuery) return [];

    const symbolType = options.symbol_type || null;
    const escapedLike = escapeIlike(rawQuery);
    const safeLimit = Math.max(1, Math.min(Number(limit) || 10, 100));
    
    let legacySql = `
        SELECT 
            s.id,
            s.blob_id,
            s.repository_id,
            r.name AS project,
            s.file_path,
            s.symbol_name,
            s.symbol_type,
            s.start_line,
            s.end_line,
            s.signature,
            s.content,
            s.symbol_hash,
            (
                CASE 
                    WHEN LOWER(s.symbol_name) = LOWER($1) THEN 1.0
                    WHEN s.symbol_name ILIKE '%' || $2 || '%' THEN 0.85
                    ELSE COALESCE(ts_rank_cd(s.tsv, plainto_tsquery('simple', $1)), 0.1)
                END
            ) AS similarity
        FROM code_symbols s
        JOIN repositories r ON r.id = s.repository_id
        WHERE (
            LOWER(s.symbol_name) = LOWER($1)
            OR s.symbol_name ILIKE '%' || $2 || '%'
            OR s.tsv @@ plainto_tsquery('simple', $1)
        )
    `;
    let snapshotSql = `
        SELECT 
            s.id,
            s.blob_id,
            s.repository_id,
            r.name AS project,
            s.file_path,
            s.symbol_name,
            s.symbol_type,
            s.start_line,
            s.end_line,
            s.signature,
            s.content,
            s.symbol_hash,
            (
                CASE 
                    WHEN LOWER(s.symbol_name) = LOWER($1) THEN 1.0
                    WHEN s.symbol_name ILIKE '%' || $2 || '%' THEN 0.85
                    ELSE COALESCE(ts_rank_cd(s.tsv, plainto_tsquery('simple', $1)), 0.1)
                END
            ) AS similarity
        FROM code_symbols s
        JOIN repositories r ON r.id = s.repository_id
        WHERE (
            LOWER(s.symbol_name) = LOWER($1)
            OR s.symbol_name ILIKE '%' || $2 || '%'
            OR s.tsv @@ plainto_tsquery('simple', $1)
        )
          AND (
              (
                  r.active_snapshot_id IS NULL
                  AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
              )
              OR EXISTS (
                  SELECT 1 FROM repo_files rf
                  WHERE rf.repository_id = s.repository_id
                    AND rf.file_path = s.file_path
                    AND rf.blob_id = s.blob_id
                    AND r.active_snapshot_id IS NOT NULL
                    AND rf.snapshot_id = r.active_snapshot_id
              )
          )
    `;
    const params = [rawQuery, escapedLike];
    if (repositoryId) {
        params.push(repositoryId);
        legacySql += ` AND s.repository_id = $${params.length}`;
        snapshotSql += ` AND s.repository_id = $${params.length}`;
    }
    if (symbolType) {
        params.push(symbolType);
        legacySql += ` AND s.symbol_type = $${params.length}`;
        snapshotSql += ` AND s.symbol_type = $${params.length}`;
    }
    params.push(safeLimit * 2);
    legacySql += ` ORDER BY similarity DESC, s.id DESC, s.start_line ASC LIMIT $${params.length}`;
    snapshotSql += ` ORDER BY similarity DESC, s.id DESC, s.start_line ASC LIMIT $${params.length}`;

    let res;
    try {
        res = await query(snapshotSql, params);
    } catch (schemaErr) {
        if (!isMissingSchemaError(schemaErr)) throw schemaErr;
        res = await query(legacySql, params);
    }

    // Deduplicate by (repository_id, file_path, symbol_name, symbol_type, start_line) keeping newest
    const seen = new Set();
    const uniqueRows = [];
    for (const row of res.rows) {
        if (isSensitiveRow(row)) continue;
        const key = `${row.repository_id}:${row.file_path}:${row.symbol_name}:${row.symbol_type}:${row.start_line}`;
        if (!seen.has(key)) {
            seen.add(key);
            uniqueRows.push(row);
            if (uniqueRows.length >= safeLimit) break;
        }
    }

    // Supplement with HNSW dense AST symbol search (idx_code_symbols_embedding) when lexical matches are empty or sparse
    if (options.semantic !== false && uniqueRows.length < safeLimit && (uniqueRows.length === 0 || rawQuery.includes(' '))) {
        try {
            const qVec = await getEmbedding(rawQuery, PRIORITY.HIGH, { mode: 'query' });
            if (Array.isArray(qVec) && qVec.length > 0) {
                const activeModel = getActiveEmbedModel();
                const vecLiteral = `[${qVec.join(',')}]`;
                const semParams = [vecLiteral, activeModel];
                let semSql = `
                    SELECT
                        sym.id,
                        sym.blob_id,
                        sym.repository_id,
                        r.name AS project,
                        sym.file_path,
                        sym.symbol_name,
                        sym.symbol_type,
                        sym.start_line,
                        sym.end_line,
                        sym.signature,
                        sym.content,
                        sym.symbol_hash,
                        (1 - (sym.embedding <=> $1::vector)) AS similarity
                    FROM code_symbols sym
                    JOIN repositories r ON r.id = sym.repository_id
                    WHERE sym.embedding IS NOT NULL
                      AND (sym.embed_model IS NULL OR sym.embed_model = $2)
                      AND (
                          (
                              r.active_snapshot_id IS NULL
                              AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                          )
                          OR EXISTS (
                              SELECT 1 FROM repo_files rf
                              WHERE rf.repository_id = sym.repository_id
                                AND rf.file_path = sym.file_path
                                AND rf.blob_id = sym.blob_id
                                AND r.active_snapshot_id IS NOT NULL
                                AND rf.snapshot_id = r.active_snapshot_id
                          )
                      )
                `;
                if (repositoryId) {
                    semParams.push(repositoryId);
                    semSql += ` AND sym.repository_id = $${semParams.length}`;
                }
                if (symbolType) {
                    semParams.push(symbolType);
                    semSql += ` AND sym.symbol_type = $${semParams.length}`;
                }
                semParams.push((safeLimit - uniqueRows.length) * 2);
                semSql += ` ORDER BY sym.embedding <=> $1::vector ASC LIMIT $${semParams.length}`;
                const buildSemLegacy = () => {
                    const legacyParams = [vecLiteral];
                    let legacySql = `
                        SELECT
                            sym.id,
                            sym.blob_id,
                            sym.repository_id,
                            r.name AS project,
                            sym.file_path,
                            sym.symbol_name,
                            sym.symbol_type,
                            sym.start_line,
                            sym.end_line,
                            sym.signature,
                            sym.content,
                            sym.symbol_hash,
                            (1 - (sym.embedding <=> $1::vector)) AS similarity
                        FROM code_symbols sym
                        JOIN repositories r ON r.id = sym.repository_id
                        WHERE sym.embedding IS NOT NULL
                    `;
                    if (repositoryId) {
                        legacyParams.push(repositoryId);
                        legacySql += ` AND sym.repository_id = $${legacyParams.length}`;
                    }
                    if (symbolType) {
                        legacyParams.push(symbolType);
                        legacySql += ` AND sym.symbol_type = $${legacyParams.length}`;
                    }
                    legacyParams.push((safeLimit - uniqueRows.length) * 2);
                    legacySql += ` ORDER BY sym.embedding <=> $1::vector ASC LIMIT $${legacyParams.length}`;
                    return { sql: legacySql, params: legacyParams };
                };
                let semRes;
                try {
                    semRes = await queryWithLegacySchemaFallback(semSql, semParams, buildSemLegacy);
                } catch (schemaErr) {
                    if (!isMissingSchemaError(schemaErr)) throw schemaErr;
                    const leg = buildSemLegacy();
                    semRes = await query(leg.sql, leg.params);
                }
                for (const row of semRes.rows) {
                    if (isSensitiveRow(row)) continue;
                    const rawSim = Number(row.similarity);
                    const calibratedSim = calibrateQuerySimilarity(rawSim, { model: activeModel, queryVec: qVec });
                    if (rawSim < 0.35 && calibratedSim < 0.55) continue;
                    const key = `${row.repository_id}:${row.file_path}:${row.symbol_name}:${row.symbol_type}:${row.start_line}`;
                    if (!seen.has(key)) {
                        seen.add(key);
                        uniqueRows.push({
                            ...row,
                            raw_similarity: rawSim,
                            similarity: calibratedSim
                        });
                        if (uniqueRows.length >= safeLimit) break;
                    }
                }
            }
        } catch (err) {
            console.warn(`[searchSymbols] Semantic symbol fallback skipped: ${err.message}`);
        }
    }

    const fileCache = new Map();
    const hydrated = await Promise.all(
        uniqueRows.map(async (row) => {
            let content = row.content;
            if (!content || String(content).startsWith('[POINTER_TOKENS]')) {
                content = await resolveSymbolSnippet(row, fileCache);
            }
            const symbol_hash = row.symbol_hash || computeSymbolHash(content || row.signature || row.symbol_name);
            return { ...row, content, symbol_hash };
        })
    );
    return hydrated;
}

/**
 * Get all symbols defined in a given blob/file.
 * 
 * @param {string} blobId - The SHA-1 hash of the blob.
 * @returns {Promise<Array>}
 */
export async function getSymbolsForBlob(blobId, repositoryId = null, filePath = null) {
    if (!blobId) return [];
    const rawFilePath = typeof filePath === 'string' && filePath.trim() ? filePath.trim() : null;
    const cleanFilePath = rawFilePath ? rawFilePath.replace(/^[/\\]+/, '') : null;

    const params = [blobId];
    let filterSql = '';
    if (repositoryId !== undefined && repositoryId !== null) {
        params.push(repositoryId);
        filterSql += ` AND s.repository_id = $${params.length}`;
    }
    if (cleanFilePath) {
        params.push(cleanFilePath, rawFilePath);
        filterSql += ` AND (s.file_path = $${params.length - 1} OR s.file_path = $${params.length})`;
    }

    let res;
    try {
        res = await query(`
            SELECT s.*, r.name AS project
            FROM code_symbols s
            JOIN repositories r ON r.id = s.repository_id
            WHERE s.blob_id = $1
              AND (
                  (
                      r.active_snapshot_id IS NULL
                      AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                  )
                  OR EXISTS (
                      SELECT 1 FROM repo_files rf
                      WHERE rf.repository_id = s.repository_id
                        AND rf.file_path = s.file_path
                        AND rf.blob_id = s.blob_id
                        AND r.active_snapshot_id IS NOT NULL
                        AND rf.snapshot_id = r.active_snapshot_id
                  )
              )
              ${filterSql}
            ORDER BY s.start_line ASC, s.symbol_name ASC, s.id DESC
        `, params);
    } catch (schemaErr) {
        if (!isMissingSchemaError(schemaErr)) throw schemaErr;
        res = await query(`
            SELECT s.*, r.name AS project
            FROM code_symbols s
            JOIN repositories r ON r.id = s.repository_id
            WHERE s.blob_id = $1
              ${filterSql}
            ORDER BY s.start_line ASC, s.symbol_name ASC, s.id DESC
        `, params);
    }
    const fileCache = new Map();
    const safeSymRows = res.rows.filter(r => !isSensitiveRow(r));
    return Promise.all(
        safeSymRows.map(async (row) => {
            let content = row.content;
            if (!content || String(content).startsWith('[POINTER_TOKENS]')) {
                content = await resolveSymbolSnippet(row, fileCache);
            }
            const symbol_hash = row.symbol_hash || computeSymbolHash(content || row.signature || row.symbol_name);
            return {
                ...row,
                content,
                symbol_hash
            };
        })
    );
}

const KNOWN_CODE_EXTENSIONS = new Set([
    '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx',
    '.py', '.go', '.rs', '.java', '.rb', '.php', '.c', '.h', '.cpp', '.hpp'
]);

function normalizeEdgeSymbols(symbols) {
    if (Array.isArray(symbols)) {
        return symbols.map(s => String(s ?? '').trim()).filter(Boolean);
    }
    if (typeof symbols === 'string' && symbols.trim()) {
        return [symbols.trim()];
    }
    return [];
}

function mergeEdgeRows(rows, keyFields, outputFields) {
    const grouped = new Map();
    for (const row of rows) {
        const key = keyFields.map(f => String(row?.[f] ?? '')).join('\0');
        let entry = grouped.get(key);
        if (!entry) {
            entry = {};
            for (const f of outputFields) {
                if (f !== 'symbols') {
                    entry[f] = row[f];
                }
            }
            entry.symbols = [];
            entry._seenSyms = new Set();
            grouped.set(key, entry);
        }
        for (const sym of normalizeEdgeSymbols(row?.symbols)) {
            if (!entry._seenSyms.has(sym)) {
                entry._seenSyms.add(sym);
                entry.symbols.push(sym);
            }
        }
    }
    return Array.from(grouped.values()).map((item) => {
        const clean = { ...item };
        delete clean._seenSyms;
        return clean;
    });
}

function doesEdgeTargetMatchFile(sourcePath, targetPath, targetFilePath) {
    const cleanTargetFile = String(targetFilePath || '').trim().replace(/^[/\\]+/, '').replace(/\\/g, '/');
    const cleanSource = String(sourcePath || '').trim().replace(/^[/\\]+/, '').replace(/\\/g, '/');
    const rawImport = String(targetPath || '').trim().replace(/\\/g, '/').replace(/[?#].*$/, '');
    if (!cleanTargetFile || !rawImport) return false;
    if (rawImport.startsWith('node:')) return false;

    const targetExt = path.posix.extname(cleanTargetFile);
    const hasKnownExt = KNOWN_CODE_EXTENSIONS.has(targetExt.toLowerCase());
    const targetWithoutExt = hasKnownExt ? cleanTargetFile.slice(0, -targetExt.length) : cleanTargetFile;
    const targetDir = path.posix.dirname(cleanTargetFile);
    const targetStem = path.posix.basename(cleanTargetFile, targetExt);
    const isIndexFile = targetStem.toLowerCase() === 'index';

    const matchesExactResolved = (candidate) => {
        const norm = path.posix.normalize(String(candidate || '').replace(/^\/+/, ''));
        if (!norm || norm.startsWith('..')) return false;
        const clean = norm.replace(/^\.\//, '').replace(/\/+$/, '');
        if (clean === cleanTargetFile) return true;
        if (hasKnownExt && clean === targetWithoutExt) return true;
        if (isIndexFile) {
            if (targetDir === '.' && (clean === '.' || clean === '')) return true;
            if (targetDir !== '.' && clean === targetDir) return true;
        }
        return false;
    };

    if (rawImport.startsWith('./') || rawImport.startsWith('../') || rawImport === '.' || rawImport === '..') {
        const srcDir = cleanSource ? path.posix.dirname(cleanSource) : '.';
        const joined = path.posix.normalize(path.posix.join(srcDir === '.' ? '' : srcDir, rawImport));
        if (joined.startsWith('..')) return false;
        return matchesExactResolved(joined);
    }

    if (rawImport.startsWith('@/') || rawImport.startsWith('~/')) {
        const aliasNorm = path.posix.normalize(rawImport.slice(2).replace(/^\/+/, ''));
        if (!aliasNorm || aliasNorm.startsWith('..')) return false;
        const aliasClean = aliasNorm.replace(/^\.\//, '').replace(/\/+$/, '');
        if (matchesExactResolved(aliasClean)) return true;
        if (matchesExactResolved(`src/${aliasClean}`)) return true;
        let hasSrcRoot = cleanTargetFile.startsWith('src/');
        let srcIdx = cleanTargetFile.lastIndexOf('/src/');
        while (srcIdx > 0) {
            hasSrcRoot = true;
            const pkgPrefix = cleanTargetFile.slice(0, srcIdx);
            if (cleanSource.startsWith(`${pkgPrefix}/`) && matchesExactResolved(`${pkgPrefix}/src/${aliasClean}`)) {
                return true;
            }
            srcIdx = cleanTargetFile.lastIndexOf('/src/', srcIdx - 1);
        }
        if (hasSrcRoot) {
            return false;
        }
        if (aliasClean.includes('/')) {
            if (cleanTargetFile.endsWith(`/${aliasClean}`)) return true;
            if (hasKnownExt && targetWithoutExt.endsWith(`/${aliasClean}`)) return true;
            if (isIndexFile && targetDir !== '.' && targetDir.endsWith(`/${aliasClean}`)) return true;
        }
        return false;
    }

    const strippedLead = rawImport.replace(/^\/+/, '');
    if (matchesExactResolved(strippedLead)) {
        return true;
    }
    if (strippedLead.endsWith(`/${cleanTargetFile}`)) {
        return true;
    }
    if (hasKnownExt && strippedLead.endsWith(`/${targetWithoutExt}`)) {
        return true;
    }

    return false;
}

/**
 * Get symbol and import dependency graph for a file.
 * Returns outbound imports, inbound dependents, and internal symbol declarations.
 * 
 * @param {string} filePath - Target file path.
 * @param {number} repositoryId - The repository ID.
 * @returns {Promise<{ filePath: string, repositoryId: number, symbols: Array, imports: Array, dependents: Array }>}
 */
export async function getSymbolGraph(filePath, repositoryId, options = {}) {
    const cleanFilePath = String(filePath || '').trim().replace(/^[/\\]+/, '');
    if (!cleanFilePath) {
        return { filePath: '', repositoryId, symbols: [], imports: [], dependents: [] };
    }

    const queryFn = options.queryFn || query;

    try {
        const snapshotState = await getRepoSnapshotState(repositoryId, queryFn);
        if (snapshotState === 'managed_empty') {
            return { filePath: cleanFilePath, repositoryId, symbols: [], imports: [], dependents: [] };
        }
        const useRepoFiles = snapshotState === 'active';
        const edgeMembershipClause = useRepoFiles
            ? `AND EXISTS (SELECT 1 FROM repo_files rf JOIN repositories r ON r.id = rf.repository_id WHERE rf.repository_id = $1 AND rf.file_path = code_symbol_edges.source_path AND rf.blob_id = code_symbol_edges.source_blob_id AND r.active_snapshot_id IS NOT NULL AND rf.snapshot_id = r.active_snapshot_id)`
            : '';
        const symMembershipClause = useRepoFiles
            ? `AND EXISTS (SELECT 1 FROM repo_files rf JOIN repositories r ON r.id = rf.repository_id WHERE rf.repository_id = $1 AND rf.file_path = code_symbols.file_path AND rf.blob_id = code_symbols.blob_id AND r.active_snapshot_id IS NOT NULL AND rf.snapshot_id = r.active_snapshot_id)`
            : '';

        // Outbound imports (merge distinct imported symbols per target_path + relation)
        const importsRes = await queryFn(`
            SELECT target_path, relation, symbols
            FROM code_symbol_edges
            WHERE repository_id = $1 AND (source_path = $2 OR source_path = $3)
              ${edgeMembershipClause}
            ORDER BY target_path ASC, relation ASC, id DESC
            LIMIT 1000
        `, [repositoryId, cleanFilePath, filePath]);

        // Inbound dependents (files that import this file)
        const fileExt = path.posix.extname(cleanFilePath);
        const fileBase = path.posix.basename(cleanFilePath);
        const baseName = path.posix.basename(cleanFilePath, fileExt);
        const dirName = path.posix.dirname(cleanFilePath);
        const targetWithoutExt = fileExt ? cleanFilePath.slice(0, -fileExt.length) : cleanFilePath;
        const escapedCleanPath = escapeIlike(cleanFilePath);
        const escapedTargetNoExt = escapeIlike(targetWithoutExt);
        const escapedBaseName = escapeIlike(baseName);
        const escapedFileBase = escapeIlike(fileBase);
        const isGeneric = ['index', 'main', 'app', 'utils', 'config', 'test', 'types', 'mod', 'lib'].includes(baseName.toLowerCase());

        let dependentsRes;
        if (isGeneric || !baseName) {
            const sameDirRelCandidates = [`./${fileBase}`, `./${baseName}`];
            const isIndex = baseName.toLowerCase() === 'index';
            if (dirName && dirName !== '.') {
                const escapedDirPrefix = escapeIlike(dirName) + '/%';
                const escapedDirSubPrefix = escapeIlike(dirName) + '/%/%';
                const dirPlusBase = escapeIlike(`${dirName}/${baseName}`);
                const dirBase = path.posix.basename(dirName);
                const escapedDirBase = escapeIlike(dirBase);
                const srcRelPaths = [];
                let srcIdx = cleanFilePath.lastIndexOf('/src/');
                while (srcIdx > 0) {
                    srcRelPaths.push(cleanFilePath.slice(srcIdx + '/src/'.length));
                    srcIdx = cleanFilePath.lastIndexOf('/src/', srcIdx - 1);
                }
                if (cleanFilePath.startsWith('src/')) {
                    srcRelPaths.push(cleanFilePath.slice('src/'.length));
                }
                const aliasCandidatesSet = new Set();
                for (const srcRelPath of srcRelPaths) {
                    if (!srcRelPath) continue;
                    const srcRelNoExt = fileExt ? srcRelPath.slice(0, -fileExt.length) : srcRelPath;
                    const srcRelDir = path.posix.dirname(srcRelPath);
                    aliasCandidatesSet.add(`@/${srcRelPath}`);
                    aliasCandidatesSet.add(`~/${srcRelPath}`);
                    aliasCandidatesSet.add(`@/${srcRelNoExt}`);
                    aliasCandidatesSet.add(`~/${srcRelNoExt}`);
                    if (isIndex) {
                        if (srcRelDir === '.') {
                            aliasCandidatesSet.add('@/');
                            aliasCandidatesSet.add('~/');
                        } else {
                            aliasCandidatesSet.add(`@/${srcRelDir}`);
                            aliasCandidatesSet.add(`@/${srcRelDir}/`);
                            aliasCandidatesSet.add(`~/${srcRelDir}`);
                            aliasCandidatesSet.add(`~/${srcRelDir}/`);
                        }
                    }
                }
                const aliasCandidates = Array.from(aliasCandidatesSet);
                const dirImportClause = isIndex
                    ? `OR target_path = $10
                       OR target_path = $10 || '/'
                       OR target_path ILIKE '%/' || $10 ESCAPE '\\'
                       OR target_path ILIKE '%/' || $10 || '/' ESCAPE '\\'
                       OR target_path IN ('.', './')
                       OR target_path ~ '^(\\.\\./)*\\.\\./?$'`
                    : '';
                const aliasImportClause = aliasCandidates.length > 0
                    ? `OR target_path = ANY($${isIndex ? 11 : 10})`
                    : '';
                const genericSubParams = [
                    repositoryId,
                    cleanFilePath,
                    escapedCleanPath,
                    dirPlusBase,
                    escapedDirPrefix,
                    escapedDirSubPrefix,
                    sameDirRelCandidates,
                    escapedFileBase,
                    escapedBaseName,
                    ...(isIndex ? [escapedDirBase] : []),
                    ...(aliasCandidates.length > 0 ? [aliasCandidates] : [])
                ];
                dependentsRes = await queryFn(`
                    SELECT source_path, target_path, relation, symbols
                    FROM code_symbol_edges
                    WHERE repository_id = $1 
                      ${edgeMembershipClause}
                      AND (
                          target_path = $2
                          OR target_path ILIKE '%/' || $3 ESCAPE '\\'
                          OR target_path = $4
                          OR target_path ILIKE '%/' || $4 ESCAPE '\\'
                          OR target_path ILIKE '%/' || $4 || '.%' ESCAPE '\\'
                          OR (
                              source_path ILIKE $5 ESCAPE '\\'
                              AND source_path NOT LIKE $6 ESCAPE '\\'
                              AND target_path = ANY($7)
                          )
                          OR (
                              (target_path LIKE '../%' OR target_path LIKE './%/%')
                              AND (
                                  target_path ILIKE '%/' || $8 ESCAPE '\\'
                                  OR target_path ILIKE '%/' || $9 ESCAPE '\\'
                                  OR target_path ILIKE '%/' || $9 || '.%' ESCAPE '\\'
                              )
                          )
                          ${aliasImportClause}
                          ${dirImportClause}
                      )
                    ORDER BY source_path ASC, relation ASC, id DESC
                    LIMIT 1000
                `, genericSubParams);
            } else {
                const rootDirImportClause = isIndex
                    ? `OR target_path IN ('.', './')
                       OR target_path ~ '^(\\.\\./)*\\.\\./?$'`
                    : '';
                dependentsRes = await queryFn(`
                    SELECT source_path, target_path, relation, symbols
                    FROM code_symbol_edges
                    WHERE repository_id = $1 
                      ${edgeMembershipClause}
                      AND (
                          target_path = $2
                          OR target_path ILIKE '%/' || $3 ESCAPE '\\'
                          OR target_path = $5
                          OR target_path ILIKE '%/' || $5 ESCAPE '\\'
                          OR (
                              source_path NOT LIKE '%/%'
                              AND target_path = ANY($4)
                          )
                          OR (
                              (target_path LIKE '../%' OR target_path LIKE './%/%')
                              AND (
                                  target_path ILIKE '%/' || $6 ESCAPE '\\'
                                  OR target_path ILIKE '%/' || $5 ESCAPE '\\'
                                  OR target_path ILIKE '%/' || $5 || '.%' ESCAPE '\\'
                              )
                          )
                          ${rootDirImportClause}
                      )
                    ORDER BY source_path ASC, relation ASC, id DESC
                    LIMIT 1000
                `, [
                    repositoryId,
                    cleanFilePath,
                    escapedCleanPath,
                    sameDirRelCandidates,
                    escapedBaseName,
                    escapedFileBase
                ]);
            }
        } else {
            dependentsRes = await queryFn(`
                SELECT source_path, target_path, relation, symbols
                FROM code_symbol_edges
                WHERE repository_id = $1 
                  ${edgeMembershipClause}
                  AND (
                      target_path = $2
                      OR target_path ILIKE '%/' || $3 ESCAPE '\\'
                      OR target_path = $4
                      OR target_path ILIKE '%/' || $4 ESCAPE '\\'
                      OR target_path ILIKE $4 || '.%' ESCAPE '\\'
                      OR target_path ILIKE '%/' || $4 || '.%' ESCAPE '\\'
                      OR target_path = $5
                      OR target_path ILIKE '%/' || $5 ESCAPE '\\'
                      OR target_path ILIKE $5 || '.%' ESCAPE '\\'
                      OR target_path ILIKE '%/' || $5 || '.%' ESCAPE '\\'
                  )
                ORDER BY source_path ASC, relation ASC, id DESC
                LIMIT 1000
            `, [repositoryId, cleanFilePath, escapedCleanPath, escapedTargetNoExt, escapedBaseName]);
        }

        // File's own symbols (deduplicated by symbol_name, symbol_type, start_line)
        const symbolsRes = await queryFn(`
            SELECT DISTINCT ON (start_line, symbol_name, symbol_type)
                symbol_name, symbol_type, start_line, end_line, signature, symbol_hash
            FROM code_symbols
            WHERE repository_id = $1 AND (file_path = $2 OR file_path = $3)
              ${symMembershipClause}
            ORDER BY start_line ASC, symbol_name ASC, symbol_type ASC, id DESC
            LIMIT 200
        `, [repositoryId, cleanFilePath, filePath]);

        if (isSensitiveRepoPath(cleanFilePath)) {
            return { filePath: cleanFilePath, repositoryId, symbols: [], imports: [], dependents: [] };
        }

        const safeImports = mergeEdgeRows(
            importsRes.rows.filter(r => !isSensitiveRow(r)),
            ['target_path', 'relation'],
            ['target_path', 'relation', 'symbols']
        ).slice(0, 200);

        const verifiedDependents = dependentsRes.rows.filter(r =>
            !isSensitiveRow(r) &&
            (r.target_path === undefined || doesEdgeTargetMatchFile(r.source_path, r.target_path, cleanFilePath))
        );
        const safeDependents = mergeEdgeRows(
            verifiedDependents,
            ['source_path', 'relation'],
            ['source_path', 'relation', 'symbols']
        ).slice(0, 200);

        return {
            filePath: cleanFilePath,
            repositoryId,
            symbols: symbolsRes.rows.filter(r => !isSensitiveRow(r)),
            imports: safeImports,
            dependents: safeDependents
        };
    } catch (pgErr) {
        if (isHydraGitEnabled({ hydraClient: options.hydraClient })) {
            const hydraRepo = await resolveRepoNameForHydra(repositoryId, options.repoName);
            return await getHydraSymbolGraph(cleanFilePath, repositoryId, {
                hydraClient: options.hydraClient,
                repoName: hydraRepo
            });
        }
        throw pgErr;
    }
}



