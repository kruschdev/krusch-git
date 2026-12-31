import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from '../config.js';
import * as git from './git-engine.js';
import { pool } from '../db/pool.js';
import dotenv from 'dotenv';

import { ollamaQueue, getEmbeddingCacheStats } from '../lib/embedding.js';
import { isHydraGitEnabled, searchHydraCodeBlobs } from '../lib/hydradb-bridge.js';

dotenv.config({ quiet: true });

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();

const allowedOriginsEnv = process.env.CORS_ORIGINS || process.env.CORS_ORIGIN;
const explicitOrigins = allowedOriginsEnv
    ? allowedOriginsEnv.split(',').map(o => o.trim()).filter(Boolean)
    : null;

const MAX_INT4 = 2147483647;
const VALID_SEARCH_TYPES = new Set(['hybrid', 'semantic', 'keyword']);
const SYMBOL_SNAPSHOT_MEMBERSHIP_SQL = `(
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
)`;

function isMissingSchemaError(err) {
    return Boolean(err && (err.code === '42P01' || err.code === '42703'));
}

function isSensitiveRow(row) {
    if (!row || typeof row !== 'object') return false;
    return (
        (row.file_path && git.isSensitiveRepoPath(row.file_path)) ||
        (row.file_name && git.isSensitiveRepoPath(row.file_name))
    );
}

function firstQueryScalar(value) {
    if (Array.isArray(value)) return value[0];
    return value;
}

function parsePositiveInt4(value) {
    const str = String(firstQueryScalar(value) ?? '').trim();
    if (!/^\d+$/.test(str)) return null;
    const num = Number(str);
    if (!Number.isSafeInteger(num) || num < 1 || num > MAX_INT4) return null;
    return num;
}

function isAllowedOrigin(origin) {
    if (!origin) return true;
    if (explicitOrigins) {
        return explicitOrigins.includes('*') || explicitOrigins.includes(origin);
    }
    if (process.env.NODE_ENV === 'production') {
        return false;
    }
    return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|192\.168\.1\.\d{1,3}|10\.0\.0\.\d{1,3}|10\.10\.10\.\d{1,3}|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|([a-z0-9-]+\.)*krusch\.dev)(:\d+)?$/i.test(origin);
}

function isLoopbackAddress(addr) {
    if (!addr) return false;
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isAuthorizedRequest(req) {
    const configuredKey = process.env.KRUSCH_GIT_API_KEY || process.env.API_KEY;
    const rawApiKeyHeader = req.headers['x-api-key'];
    const rawAuthHeader = req.headers.authorization;
    const bearerMatch = typeof rawAuthHeader === 'string'
        ? rawAuthHeader.match(/^Bearer\s+(.+)$/i)
        : null;
    const providedKey = typeof rawApiKeyHeader === 'string'
        ? rawApiKeyHeader
        : (bearerMatch ? bearerMatch[1].trim() : null);

    if (configuredKey && providedKey) {
        if (typeof providedKey !== 'string' || !providedKey) return false;
        const hashA = crypto.createHash('sha256').update(providedKey, 'utf8').digest();
        const hashB = crypto.createHash('sha256').update(String(configuredKey), 'utf8').digest();
        return crypto.timingSafeEqual(hashA, hashB);
    }
    if (configuredKey && process.env.REQUIRE_API_KEY_LOCAL === 'true') {
        return false;
    }
    // Check actual socket peer FIRST so remote clients cannot spoof X-Forwarded-For: 127.0.0.1
    const remoteAddr = req.socket?.remoteAddress || '';
    if (!isLoopbackAddress(remoteAddr)) {
        return false;
    }
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) {
        const hops = String(Array.isArray(forwarded) ? forwarded.join(',') : forwarded)
            .split(',')
            .map(h => h.trim())
            .filter(Boolean);
        if (hops.length === 0) return false;
        return hops.every(isLoopbackAddress);
    }
    return true;
}

async function resolveRepoParam(rawRepo) {
    const trimmed = String(firstQueryScalar(rawRepo) || '').trim();
    if (!trimmed || trimmed.length > 128 || trimmed.includes('\0') || !/^[a-zA-Z0-9._-]+$/.test(trimmed)) {
        return null;
    }
    if (/^\d+$/.test(trimmed)) {
        const id = parsePositiveInt4(trimmed);
        if (!id) return null;
        const idRes = await pool.query('SELECT id FROM repositories WHERE id = $1 LIMIT 1', [id]);
        return idRes.rows[0]?.id ?? null;
    }
    const repoRes = await pool.query(
        'SELECT id FROM repositories WHERE name = $1 OR name = $2 OR name = $3 ORDER BY (name = $1) DESC, id ASC LIMIT 1',
        [trimmed, trimmed === 'krusch-git' ? 'pg-git' : trimmed, trimmed.replace(/^krusch-/, '')]
    );
    return repoRes.rows[0]?.id ?? null;
}

// ── Middleware ─────────────────────────────────────────────────────────────────
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
});
app.use(cors({
    origin: (origin, callback) => {
        callback(null, isAllowedOrigin(origin));
    }
}));
app.use(express.json({ limit: '1mb' }));

// Serve client static assets in production
const clientDist = path.join(__dirname, '..', 'client', 'dist');
app.use(express.static(clientDist));

// ── API Routes ────────────────────────────────────────────────────────────────
app.get('/api/health', async (req, res) => {
    try {
        await pool.query('SELECT 1');
        res.json({
            status: 'ok',
            database: true,
            queue: ollamaQueue.health(),
            embeddingCache: getEmbeddingCacheStats()
        });
    } catch (err) {
        console.error('[pg-git] Health check failed:', err?.message || err);
        res.status(503).json({
            status: 'degraded',
            database: false,
            error: 'Database unavailable'
        });
    }
});

app.get('/api/config', (req, res) => {
    res.json({ ai: { embedModel: config.ai.embedModel } });
});

// Protect all other /api endpoints (reads and writes) behind loopback or API key auth
app.use('/api', (req, res, next) => {
    if (req.path === '/health' || req.path === '/config') {
        return next();
    }
    if (!isAuthorizedRequest(req)) {
        return res.status(403).json({ error: 'Forbidden: loopback connection or valid API key required' });
    }
    return next();
});

app.get('/api/repos', async (req, res, next) => {
    try {
        const repos = await git.getRepositories();
        res.json(repos);
    } catch (err) {
        next(err);
    }
});

app.post('/api/repos', async (req, res, next) => {
    try {
        if (!isAuthorizedRequest(req)) {
            return res.status(403).json({ error: 'Forbidden: loopback connection or valid API key required' });
        }
        const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
        const description = typeof req.body?.description === 'string' ? req.body.description.trim().slice(0, 2000) : '';
        if (!rawName || rawName.length > 128 || !/^[a-zA-Z0-9._-]+$/.test(rawName) || rawName === '.' || rawName === '..') {
            return res.status(400).json({ error: 'Invalid repository name. Use 1-128 alphanumeric, dot, underscore, or hyphen characters.' });
        }
        const repo = await git.createRepository(rawName, description);
        res.json(repo);
    } catch (err) {
        next(err);
    }
});

app.get('/api/repos/:id/tree', async (req, res, next) => {
    try {
        const repoId = parsePositiveInt4(req.params.id);
        if (!repoId) {
            return res.status(400).json({ error: 'Invalid repository ID' });
        }

        // Get root tree for the main branch
        const rootTreeId = await git.getRepoRootTree(repoId);
        if (!rootTreeId) {
            return res.json([]);
        }

        const entries = await git.getTreeEntries(rootTreeId, repoId);
        res.json(entries || []);
    } catch (err) {
        next(err);
    }
});

app.get('/api/repos/:id/tree/:treeId', async (req, res, next) => {
    try {
        const repoId = parsePositiveInt4(req.params.id);
        if (!repoId) {
            return res.status(400).json({ error: 'Invalid repository ID' });
        }
        const treeId = String(req.params.treeId || '').trim();
        if (!treeId || treeId.includes('\0') || treeId.length > 64) {
            return res.status(400).json({ error: 'Invalid tree ID' });
        }
        const entries = await git.getTreeEntries(treeId, repoId);
        res.json(entries || []);
    } catch (err) {
        next(err);
    }
});

app.get('/api/blobs/:id', async (req, res, next) => {
    try {
        const blobId = String(req.params.id || '').trim();
        if (!blobId || blobId.includes('\0')) {
            return res.status(400).json({ error: 'Invalid blob ID' });
        }
        let repoId = null;
        const rawRepo = firstQueryScalar(req.query.repo ?? req.query.repository_id);
        if (rawRepo !== undefined && String(rawRepo).trim() !== '') {
            repoId = await resolveRepoParam(rawRepo);
            if (!repoId) {
                const safeRepoLabel = String(rawRepo).replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
                return res.status(404).json({ error: `Repository '${safeRepoLabel}' not found` });
            }
        }
        const rawPath = firstQueryScalar(req.query.path ?? req.query.file_path);
        if (typeof rawPath === 'string' && rawPath.includes('\0')) {
            return res.status(400).json({ error: 'Invalid file path' });
        }
        const filePath = (rawPath !== undefined && String(rawPath).trim() !== '')
            ? String(rawPath).trim().replace(/^[/\\]+/, '').slice(0, 512)
            : null;
        if (filePath && git.isSensitiveRepoPath(filePath)) {
            return res.status(403).json({ error: 'Forbidden: sensitive file path' });
        }

        const blob = await git.getBlob(blobId, undefined, repoId, filePath);
        if (!blob) {
            return res.status(404).json({ error: 'Blob not found' });
        }
        if ((blob.file_path && git.isSensitiveRepoPath(blob.file_path)) || (blob.file_name && git.isSensitiveRepoPath(blob.file_name))) {
            return res.status(403).json({ error: 'Forbidden: sensitive file path' });
        }
        const { buffer, contentSource, contentDrifted } = await git.resolveBlobContentWithMeta(blob);
        let isBinary = false;
        let content = '';
        let resolvedSource = 'inline';
        if (buffer) {
            resolvedSource = contentSource || (blob.storage_mode === 'pointer' ? 'pointer' : 'inline');
            isBinary = buffer.subarray(0, 1024).includes(0);
            if (isBinary) {
                content = `[Binary file: ${blob.file_name || blob.id} (${buffer.length} bytes)]`;
            } else {
                content = buffer.toString('utf-8');
                if (content.length > 500000) {
                    content = content.slice(0, 500000) + `\n\n... [Content truncated: file size (${buffer.length} bytes) exceeds limit]`;
                }
            }
        } else if (blob.summary) {
            content = blob.summary;
            resolvedSource = 'summary';
        } else {
            return res.status(404).json({ error: 'Blob content unavailable on disk' });
        }
        res.json({
            id: blob.id,
            size: blob.size,
            file_name: blob.file_name,
            file_path: blob.file_path,
            is_binary: isBinary,
            content,
            content_source: resolvedSource,
            content_drifted: Boolean(contentDrifted)
        });
    } catch (err) {
        next(err);
    }
});

app.get('/api/blobs/:id/symbols', async (req, res, next) => {
    try {
        const blobId = String(req.params.id || '').trim();
        if (!blobId || blobId.includes('\0')) {
            return res.status(400).json({ error: 'Invalid blob ID' });
        }
        let repoId = null;
        const rawRepo = firstQueryScalar(req.query.repo ?? req.query.repository_id);
        if (rawRepo !== undefined && String(rawRepo).trim() !== '') {
            repoId = await resolveRepoParam(rawRepo);
            if (!repoId) {
                const safeRepoLabel = String(rawRepo).replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
                return res.status(404).json({ error: `Repository '${safeRepoLabel}' not found` });
            }
        }
        const rawPath = firstQueryScalar(req.query.path ?? req.query.file_path);
        if (typeof rawPath === 'string' && rawPath.includes('\0')) {
            return res.status(400).json({ error: 'Invalid file path' });
        }
        const filePath = (rawPath !== undefined && String(rawPath).trim() !== '')
            ? String(rawPath).trim().replace(/^[/\\]+/, '').slice(0, 512)
            : null;
        if (filePath && git.isSensitiveRepoPath(filePath)) {
            return res.status(403).json({ error: 'Forbidden: sensitive file path' });
        }
        const symbols = await git.getSymbolsForBlob(blobId, repoId, filePath);
        res.json(symbols || []);
    } catch (err) {
        next(err);
    }
});

app.get('/api/search', async (req, res, next) => {
    try {
        const rawQ = firstQueryScalar(req.query.q);
        const queryText = String(rawQ || '').replace(/\0/g, '').trim().slice(0, 1000);
        if (!queryText) {
            return res.status(400).json({ error: "Query parameter 'q' is required" });
        }
        const rawType = firstQueryScalar(req.query.type);
        const searchType = rawType ? String(rawType).trim().toLowerCase() : 'hybrid';
        if (!VALID_SEARCH_TYPES.has(searchType)) {
            return res.status(400).json({ error: "Invalid search type. Use 'hybrid', 'semantic', or 'keyword'." });
        }
        const rawLimit = firstQueryScalar(req.query.limit);
        const limit = Math.max(1, Math.min(Math.trunc(Number(rawLimit)) || 10, 100));

        let repoId = null;
        const rawRepo = firstQueryScalar(req.query.repo ?? req.query.project);
        const preservedRepoName = (rawRepo !== undefined && String(rawRepo).trim() !== '')
            ? String(rawRepo).trim()
            : null;
        if (preservedRepoName !== null) {
            try {
                repoId = await resolveRepoParam(preservedRepoName);
            } catch (pgErr) {
                if (isHydraGitEnabled()) {
                    const hydraResults = await searchHydraCodeBlobs(queryText, limit, preservedRepoName, { search_type: searchType });
                    return res.json(git.filterHydraRowsForSearchType(hydraResults.filter(r => !isSensitiveRow(r)), queryText, searchType));
                }
                throw pgErr;
            }
            if (!repoId) {
                const safeRepoLabel = preservedRepoName.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
                return res.status(404).json({ error: `Repository '${safeRepoLabel}' not found` });
            }
        }

        const results = await git.searchBlobs(queryText, limit, repoId, { search_type: searchType });
        res.json(results || []);
    } catch (err) {
        next(err);
    }
});

app.get('/api/symbols', async (req, res, next) => {
    try {
        const rawQ = firstQueryScalar(req.query.q);
        const queryText = String(rawQ || '').replace(/\0/g, '').trim().slice(0, 1000);
        if (!queryText) {
            return res.status(400).json({ error: "Query parameter 'q' is required" });
        }
        const rawLimit = firstQueryScalar(req.query.limit);
        const limit = Math.max(1, Math.min(Math.trunc(Number(rawLimit)) || 10, 100));
        const rawSymType = firstQueryScalar(req.query.type ?? req.query.symbol_type);
        const symbolType = rawSymType ? String(rawSymType).trim() : null;

        let repoId = null;
        const rawRepo = firstQueryScalar(req.query.repo ?? req.query.project);
        if (rawRepo !== undefined && String(rawRepo).trim() !== '') {
            repoId = await resolveRepoParam(rawRepo);
            if (!repoId) {
                const safeRepoLabel = String(rawRepo).replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
                return res.status(404).json({ error: `Repository '${safeRepoLabel}' not found` });
            }
        }

        const results = await git.searchSymbols(queryText, limit, repoId, { symbol_type: symbolType });
        res.json(results || []);
    } catch (err) {
        next(err);
    }
});

app.get('/api/graph', async (req, res, next) => {
    try {
        const rawFile = firstQueryScalar(req.query.file);
        const rawSymbol = firstQueryScalar(req.query.symbol);
        const fileParam = rawFile ? String(rawFile).replace(/\0/g, '').trim().replace(/^[/\\]+/, '').slice(0, 512) : null;
        const symbolParam = rawSymbol ? String(rawSymbol).replace(/\0/g, '').trim().slice(0, 256) : null;

        if (!fileParam && !symbolParam) {
            return res.status(400).json({ error: "Either 'file' or 'symbol' query parameter is required" });
        }

        let repoId = null;
        const rawRepo = firstQueryScalar(req.query.repo ?? req.query.project);
        if (rawRepo !== undefined && String(rawRepo).trim() !== '') {
            repoId = await resolveRepoParam(rawRepo);
            if (!repoId) {
                const safeRepoLabel = String(rawRepo).replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
                return res.status(404).json({ error: `Repository '${safeRepoLabel}' not found` });
            }
        }

        let targetFilePath = fileParam;
        if (!targetFilePath && symbolParam) {
            let symRes;
            try {
                symRes = await pool.query(
                    `SELECT file_path, repository_id FROM code_symbols s
                     JOIN repositories r ON r.id = s.repository_id
                     WHERE LOWER(s.symbol_name) = LOWER($1)
                       AND ${SYMBOL_SNAPSHOT_MEMBERSHIP_SQL}
                       ${repoId ? 'AND s.repository_id = $2' : ''}
                     ORDER BY (s.symbol_name = $1) DESC, s.id DESC LIMIT 1`,
                    repoId ? [symbolParam, repoId] : [symbolParam]
                );
            } catch (schemaErr) {
                if (!isMissingSchemaError(schemaErr)) throw schemaErr;
                symRes = await pool.query(
                    `SELECT file_path, repository_id FROM code_symbols s
                     WHERE LOWER(s.symbol_name) = LOWER($1) ${repoId ? 'AND s.repository_id = $2' : ''}
                     ORDER BY (s.symbol_name = $1) DESC, s.id DESC LIMIT 1`,
                    repoId ? [symbolParam, repoId] : [symbolParam]
                );
            }
            if (symRes.rows.length > 0) {
                targetFilePath = symRes.rows[0].file_path;
                if (!repoId) repoId = symRes.rows[0].repository_id;
            } else {
                return res.status(404).json({ error: `Symbol '${symbolParam}' not found in indexed repositories` });
            }
        }

        if (!repoId) {
            return res.status(400).json({ error: "Repository context required to resolve dependency graph" });
        }

        const graph = await git.getSymbolGraph(targetFilePath, repoId);
        res.json(graph);
    } catch (err) {
        next(err);
    }
});


// SPA fallback — serve index.html for all non-API routes
app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) {
        return res.status(404).json({ error: 'Not found' });
    }
    res.sendFile(path.join(clientDist, 'index.html'));
});

app.use((err, req, res, _next) => {
    if (err?.type === 'entity.parse.failed') {
        return res.status(400).json({ error: 'Malformed JSON body' });
    }
    if (err?.type === 'entity.too.large') {
        return res.status(413).json({ error: 'Request payload too large' });
    }
    console.error('[pg-git] Internal API error:', err);
    res.status(500).json({ error: 'Internal server error' });
});

// ── Lifecycle ─────────────────────────────────────────────────────────────────
async function verifyDatabase(retries = 3, delayMs = 1000) {
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            await pool.query('SELECT 1');
            console.log('[pg-git] Database connection verified.');
            return true;
        } catch (err) {
            console.warn(`[pg-git] Database connection attempt ${attempt}/${retries} failed: ${err.message}`);
            if (attempt < retries) {
                await new Promise(r => setTimeout(r, delayMs * attempt));
            }
        }
    }
    console.error('[pg-git] WARNING: Cannot reach PostgreSQL on startup. HTTP server will start in degraded mode.');
    return false;
}

let httpServer;
let shuttingDown = false;
const SHUTDOWN_TIMEOUT_MS = 5000;

async function shutdown(timeoutMs = SHUTDOWN_TIMEOUT_MS) {
    if (shuttingDown) return;
    shuttingDown = true;
    const effectiveTimeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : SHUTDOWN_TIMEOUT_MS;
    console.log('[pg-git] Shutting down...');
    let timedOut = false;
    let timer;

    const closeAll = async () => {
        if (httpServer) {
            await new Promise((resolve) => {
                httpServer.close(() => resolve());
            });
        }
        try {
            await pool.end();
        } catch (endErr) {
            console.error('[pg-git] Error closing DB pool:', endErr?.message || endErr);
        }
    };

    try {
        await Promise.race([
            closeAll(),
            new Promise((resolve) => {
                timer = setTimeout(() => {
                    timedOut = true;
                    console.error(`[pg-git] Shutdown timed out after ${effectiveTimeout}ms; forcing exit.`);
                    resolve();
                }, effectiveTimeout);
                timer.unref?.();
            })
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
    process.exit(timedOut ? 1 : 0);
}

async function main() {
    process.on('SIGINT', () => { void shutdown(); });
    process.on('SIGTERM', () => { void shutdown(); });
    await verifyDatabase();
    httpServer = app.listen(config.server.port, config.server.host, () => {
        console.log(`PG-Git API running on http://${config.server.host}:${config.server.port}`);
    });
}

export { app, shutdown };

const isMain = process.argv[1] && (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isMain) {
    main();
}
