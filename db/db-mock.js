/**
 * Hermetic in-memory database fixture for krusch-git (BUG-01, DX-01 & INV-GIT-SEARCH-03.5).
 * Used automatically when KRUSCH_EPHEMERAL=1 or when PostgreSQL is unreachable /
 * unauthenticated in test/CI environments.
 */

import path from 'node:path';

function splitTopLevelCsv(input) {
    const parts = [];
    let current = '';
    let depthParen = 0;
    let depthBracket = 0;
    let inSingleQuote = false;

    for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if (inSingleQuote) {
            current += ch;
            if (ch === "'") {
                if (input[i + 1] === "'") {
                    current += "'";
                    i++;
                } else {
                    inSingleQuote = false;
                }
            }
            continue;
        }
        if (ch === "'") {
            inSingleQuote = true;
            current += ch;
            continue;
        }
        if (ch === '(') depthParen++;
        else if (ch === ')' && depthParen > 0) depthParen--;
        else if (ch === '[') depthBracket++;
        else if (ch === ']' && depthBracket > 0) depthBracket--;

        if (ch === ',' && depthParen === 0 && depthBracket === 0) {
            parts.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    if (current.trim().length > 0) {
        parts.push(current.trim());
    }
    return parts;
}

function extractValueTuples(valuesClause) {
    const tuples = [];
    let depth = 0;
    let start = -1;
    let inSingleQuote = false;

    for (let i = 0; i < valuesClause.length; i++) {
        const ch = valuesClause[i];
        if (inSingleQuote) {
            if (ch === "'") {
                if (valuesClause[i + 1] === "'") {
                    i++;
                } else {
                    inSingleQuote = false;
                }
            }
            continue;
        }
        if (ch === "'") {
            inSingleQuote = true;
            continue;
        }
        if (ch === '(') {
            if (depth === 0) start = i + 1;
            depth++;
        } else if (ch === ')') {
            depth--;
            if (depth === 0 && start !== -1) {
                tuples.push(valuesClause.slice(start, i));
                start = -1;
            }
        }
    }
    return tuples;
}

function resolveSqlExpr(expr, params) {
    const trimmed = String(expr || '').trim();
    const paramMatch = trimmed.match(/^\$(\d+)(?:::[a-zA-Z0-9_\[\]]+)?$/);
    if (paramMatch) {
        return params[Number(paramMatch[1]) - 1];
    }
    if (/^NULL(?:::[a-zA-Z0-9_\[\]]+)?$/i.test(trimmed)) {
        return null;
    }
    if (/^CURRENT_TIMESTAMP$/i.test(trimmed) || /^NOW\(\)$/i.test(trimmed) || /^CLOCK_TIMESTAMP\(\)$/i.test(trimmed)) {
        return new Date();
    }
    const intervalMatch = trimmed.match(/^(?:NOW\(\)|CURRENT_TIMESTAMP|CLOCK_TIMESTAMP\(\))\s*([+-])\s*INTERVAL\s*'(\d+(?:\.\d+)?)\s*(day|days|hour|hours|minute|minutes|second|seconds)'$/i);
    if (intervalMatch) {
        const sign = intervalMatch[1] === '-' ? -1 : 1;
        const amount = Number(intervalMatch[2]);
        const unit = intervalMatch[3].toLowerCase();
        const unitMs = unit.startsWith('day')
            ? 86400000
            : (unit.startsWith('hour') ? 3600000 : (unit.startsWith('minute') ? 60000 : 1000));
        return new Date(Date.now() + sign * amount * unitMs);
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
        return trimmed.slice(1, -1).replace(/''/g, "'");
    }
    const arrayMatch = trimmed.match(/^ARRAY\[(.*)\]$/i);
    if (arrayMatch) {
        return splitTopLevelCsv(arrayMatch[1]).map((item) => resolveSqlExpr(item, params));
    }
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
        return Number(trimmed);
    }
    return trimmed;
}

function parseInsertTuples(sql, params) {
    const headerMatch = sql.match(/INSERT\s+INTO\s+[a-zA-Z0-9_]+\s*\(([^)]+)\)\s*VALUES\s*([\s\S]+?)(?:\s+ON\s+CONFLICT|\s+RETURNING|;?\s*$)/i);
    if (!headerMatch) return null;
    const cols = splitTopLevelCsv(headerMatch[1]).map((c) => c.trim().toLowerCase());
    const tupleStrings = extractValueTuples(headerMatch[2]);
    return tupleStrings.map((tupleStr) => {
        const exprs = splitTopLevelCsv(tupleStr);
        const mapped = {};
        for (let i = 0; i < cols.length; i++) {
            mapped[cols[i]] = resolveSqlExpr(exprs[i], params);
        }
        return mapped;
    });
}

function tokenizeQueryTerms(textQuery) {
    if (!textQuery) return [];
    const splitCamel = String(textQuery)
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase();
    const rawTokens = splitCamel.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
    const stop = new Set(['the', 'and', 'for', 'with', 'from', 'how', 'what', 'where', 'in', 'on', 'to', 'of', 'is', 'are', 'or']);
    const filtered = rawTokens.filter((t) => !stop.has(t));
    return filtered.length > 0 ? filtered : rawTokens;
}

function stemSimpleEnglish(word) {
    if (!word || word.length < 4) return word;
    if (word.endsWith('ies') && word.length >= 5) return `${word.slice(0, -3)}y`;
    if (word.endsWith('es') && word.length >= 5 && /(?:ches|shes|xes|zes|ses)$/.test(word)) return word.slice(0, -2);
    if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us') && !word.endsWith('is')) return word.slice(0, -1);
    return word;
}

function scoreBlobLexical(blob, rawTextQuery) {
    if (!rawTextQuery) return { matched: true, score: 0.5 };
    const terms = tokenizeQueryTerms(rawTextQuery);
    if (terms.length === 0) return { matched: false, score: 0 };

    const rawHay = [
        blob.file_name || '',
        blob.file_path || '',
        blob.symbol_spine || '',
        blob.summary || '',
        blob.content ? blob.content.toString('utf8') : ''
    ].join(' ');
    const splitHay = rawHay
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase();
    const hayLower = rawHay.toLowerCase();

    let hits = 0;
    for (const term of terms) {
        const stem = stemSimpleEnglish(term);
        if (
            hayLower.includes(term) ||
            splitHay.includes(term) ||
            (stem.length >= 3 && (hayLower.includes(stem) || splitHay.includes(stem)))
        ) {
            hits++;
        }
    }
    if (hits === 0) return { matched: false, score: 0 };
    return { matched: true, score: 0.25 + (hits / terms.length) * 0.75 };
}

function normalizePosixRelPath(p) {
    return String(p || '').trim().replace(/^[/\\]+/, '');
}

const RECOGNIZED_EXT_SET = new Set([
    '.js', '.mjs', '.cjs', '.jsx',
    '.ts', '.mts', '.cts', '.tsx',
    '.py', '.go', '.rs', '.java',
    '.c', '.h', '.cc', '.cpp', '.hpp',
    '.cs', '.php', '.rb', '.kt', '.kts',
    '.json', '.md', '.sql', '.yaml', '.yml', '.map'
]);

const IMPORT_EXT_CANDIDATES = Object.freeze([
    '.js', '.mjs', '.cjs', '.jsx',
    '.ts', '.mts', '.cts', '.tsx',
    '.py', '.go', '.rs', '.java',
    '.c', '.h', '.cc', '.cpp', '.hpp',
    '.cs', '.php', '.rb', '.kt', '.kts',
    '.json'
]);

const DIR_INDEX_CANDIDATES = Object.freeze([
    '/index.js', '/index.mjs', '/index.cjs', '/index.jsx',
    '/index.ts', '/index.mts', '/index.cts', '/index.tsx'
]);

function unescapeIlike(str) {
    return String(str || '').replace(/\\([%_\\])/g, '$1');
}

function edgeResolvesToPath(sourcePath, targetPath, candidateFilePath) {
    const src = normalizePosixRelPath(sourcePath);
    const tgt = String(targetPath || '').trim();
    const cand = normalizePosixRelPath(candidateFilePath);
    if (!src || !tgt || !cand || src === cand) return false;
    if (tgt.startsWith('node:')) return false;

    const hasExplicitExt = (target) => RECOGNIZED_EXT_SET.has(path.posix.extname(path.posix.basename(target)).toLowerCase());

    const matchTarget = (resolved) => {
        const clean = resolved.replace(/^\.\//, '').replace(/\/+$/, '');
        if (!clean) return false;
        if (cand === clean) return true;
        if (hasExplicitExt(clean)) return false;
        return (
            IMPORT_EXT_CANDIDATES.some((ext) => cand === `${clean}${ext}`) ||
            DIR_INDEX_CANDIDATES.some((idx) => cand === `${clean}${idx}`)
        );
    };

    if (tgt.startsWith('./') || tgt.startsWith('../')) {
        const srcDir = path.posix.dirname(src);
        const joined = path.posix.normalize(path.posix.join(srcDir === '.' ? '' : srcDir, tgt));
        if (!joined.startsWith('..')) {
            return matchTarget(joined);
        }
        const stripped = tgt.replace(/^(?:\.\.?\/)+/, '').replace(/\/+$/, '');
        if (cand === stripped || cand.endsWith(`/${stripped}`)) return true;
        if (hasExplicitExt(stripped)) return false;
        return (
            IMPORT_EXT_CANDIDATES.some((ext) => cand === `${stripped}${ext}` || cand.endsWith(`/${stripped}${ext}`)) ||
            DIR_INDEX_CANDIDATES.some((idx) => cand === `${stripped}${idx}` || cand.endsWith(`/${stripped}${idx}`))
        );
    }

    const cleanBare = normalizePosixRelPath(tgt).replace(/\/+$/, '');
    if (matchTarget(cleanBare) || cand.endsWith(`/${cleanBare}`)) return true;
    if (hasExplicitExt(cleanBare)) return false;
    return (
        IMPORT_EXT_CANDIDATES.some((ext) => cand.endsWith(`/${cleanBare}${ext}`)) ||
        DIR_INDEX_CANDIDATES.some((idx) => cand === `${cleanBare}${idx}` || cand.endsWith(`/${cleanBare}${idx}`))
    );
}

export function createMockDbPool() {
    const EXPECTED_VECTOR_DIM = 1024;
    let nextRepoId = 2;
    let nextSnapshotId = 1;
    let nextSymbolId = 2;
    let nextEdgeId = 2;
    let nextBranchId = 1;
    let nextTreeEntryId = 1;

    const repositories = new Map([
        [1, {
            id: 1,
            name: 'krusch-git',
            description: 'Hermetic baseline repository',
            active_snapshot_id: null,
            created_at: new Date()
        }]
    ]);
    const repoSnapshots = new Map();
    const repoStagingObjects = new Map(); // key: `${snapshotId}::${objectType}::${objectId}`
    const repoFiles = new Map(); // key: `${repoId}::${filePath}`
    const repoTrees = new Map(); // key: `${repoId}::${treeId}`
    const commits = new Map();
    const trees = new Map();
    const treeEntries = [];
    const branches = new Map(); // key: `${repoId}::${name}`

    const blobs = new Map([
        ['seed-git-engine-blob-00000000000000000000', {
            id: 'seed-git-engine-blob-00000000000000000000',
            repository_id: 1,
            content: null,
            size: 1024,
            file_name: 'git-engine.js',
            file_path: 'server/git-engine.js',
            summary: 'Core git engine with searchBlobs and symbol graph',
            symbol_spine: 'searchBlobs searchSymbols getSymbolGraph',
            storage_mode: 'pointer',
            embedding: new Array(1024).fill(0.01),
            embed_model: null,
            last_seen_at: new Date(),
            created_at: new Date()
        }]
    ]);

    const codeSymbols = [
        {
            id: 1,
            blob_id: 'seed-git-engine-blob-00000000000000000000',
            repository_id: 1,
            file_path: 'server/git-engine.js',
            symbol_name: 'searchBlobs',
            symbol_type: 'function',
            start_line: 163,
            end_line: 342,
            signature: 'export async function searchBlobs(queryOrVector, limit = 5, repositoryId, options = {})',
            content: 'export async function searchBlobs(queryOrVector, limit = 5, repositoryId, options = {}) {}',
            symbol_hash: '30ea3e3ce9a5',
            embedding: null,
            embed_model: null
        }
    ];

    const codeSymbolEdges = [
        {
            id: 1,
            repository_id: 1,
            source_blob_id: 'seed-git-engine-blob-00000000000000000000',
            source_path: 'server/mcp.js',
            target_path: './git-engine.js',
            relation: 'imports',
            symbols: ['searchBlobs', 'searchSymbols']
        }
    ];

    function makeVectorDimError(msg) {
        const err = new Error(msg);
        err.code = '22000';
        return err;
    }

    function parseVector(vecParam, { validateDim = false } = {}) {
        if (vecParam === null || vecParam === undefined) return null;
        let vec = null;
        if (Array.isArray(vecParam)) {
            vec = vecParam.map(Number);
        } else if (typeof vecParam === 'string') {
            const cleaned = vecParam.trim().replace(/^\[|\]$/g, '');
            if (!cleaned) {
                vec = [];
            } else {
                vec = cleaned.split(',').map(Number);
            }
        } else {
            return null;
        }
        if (validateDim) {
            if (vec.length !== EXPECTED_VECTOR_DIM) {
                throw makeVectorDimError(`expected ${EXPECTED_VECTOR_DIM} dimensions, not ${vec.length}`);
            }
            for (let i = 0; i < vec.length; i++) {
                if (!Number.isFinite(vec[i])) {
                    throw makeVectorDimError(`invalid vector coordinate at index ${i}`);
                }
            }
        }
        return vec;
    }

    function cosineSimilarity(a, b) {
        if (!a || !b || a.length === 0 || b.length === 0) return 0;
        if (a.length !== b.length) {
            throw makeVectorDimError(`different vector dimensions ${a.length} and ${b.length}`);
        }
        let dot = 0;
        let normA = 0;
        let normB = 0;
        for (let i = 0; i < a.length; i++) {
            dot += a[i] * b[i];
            normA += a[i] * a[i];
            normB += b[i] * b[i];
        }
        if (normA === 0 || normB === 0) return 0;
        return dot / (Math.sqrt(normA) * Math.sqrt(normB));
    }

    function parseDoUpdateColumns(sql) {
        const match = sql.match(/ON\s+CONFLICT\s*\([^)]+\)\s*DO\s+UPDATE\s+SET\s+([\s\S]+?)(?:\s+RETURNING\s+|;?\s*$)/i);
        if (!match) return new Map();
        const cols = new Map();
        for (const assign of splitTopLevelCsv(match[1])) {
            const eqIdx = assign.indexOf('=');
            if (eqIdx === -1) continue;
            const colName = assign.slice(0, eqIdx).trim().toLowerCase().replace(/^[a-zA-Z0-9_]+\./, '');
            const expr = assign.slice(eqIdx + 1).trim();
            cols.set(colName, expr);
        }
        return cols;
    }

    function hasAnySnapshot(repoId) {
        const rid = Number(repoId);
        for (const snap of repoSnapshots.values()) {
            if (Number(snap.repository_id) === rid) return true;
        }
        return false;
    }

    function getActiveSnapshotBlobs(repoIdFilter = null) {
        const result = [];
        for (const rf of repoFiles.values()) {
            const rid = Number(rf.repository_id);
            if (repoIdFilter !== null && !Number.isNaN(repoIdFilter) && rid !== repoIdFilter) continue;
            const repo = repositories.get(rid);
            if (!repo || repo.active_snapshot_id == null) continue;
            if (Number(rf.snapshot_id) !== Number(repo.active_snapshot_id)) continue;
            const b = blobs.get(rf.blob_id);
            if (!b) continue;
            result.push({
                ...b,
                repository_id: rid,
                file_path: rf.file_path,
                file_name: rf.file_name,
                last_seen_at: rf.last_seen_at,
                project: repo.name
            });
        }
        return result;
    }

    function getLegacyNeverManagedBlobs(repoIdFilter = null) {
        const legacy = [];
        for (const b of getLatestDeduplicatedBlobs(repoIdFilter)) {
            const rid = Number(b.repository_id);
            if (repoIdFilter !== null && !Number.isNaN(repoIdFilter) && rid !== repoIdFilter) continue;
            const repo = repositories.get(rid);
            if (!repo || repo.active_snapshot_id != null || hasAnySnapshot(rid)) continue;
            legacy.push({
                ...b,
                project: repo.name
            });
        }
        return legacy;
    }

    function getScopedBlobs(repoIdFilter = null) {
        return [
            ...getActiveSnapshotBlobs(repoIdFilter),
            ...getLegacyNeverManagedBlobs(repoIdFilter)
        ];
    }

    function isRecordVisibleInRepo(repoId, filePath, blobId) {
        const rid = Number(repoId);
        const repo = repositories.get(rid);
        if (!repo) return false;
        if (repo.active_snapshot_id != null) {
            const rf = repoFiles.get(`${rid}::${filePath}`);
            if (!rf) return false;
            return Number(rf.snapshot_id) === Number(repo.active_snapshot_id) && rf.blob_id === blobId;
        }
        return !hasAnySnapshot(rid);
    }

    function isSymbolVisible(sym, repoIdFilter = null) {
        const rid = Number(sym.repository_id);
        if (repoIdFilter !== null && !Number.isNaN(repoIdFilter) && rid !== repoIdFilter) return false;
        return isRecordVisibleInRepo(rid, sym.file_path, sym.blob_id);
    }

    function isEdgeVisible(edge, repoIdFilter = null) {
        const rid = Number(edge.repository_id);
        if (repoIdFilter !== null && !Number.isNaN(repoIdFilter) && rid !== repoIdFilter) return false;
        return isRecordVisibleInRepo(rid, edge.source_path, edge.source_blob_id);
    }

    function computeDecayFactor(blob) {
        const ts = blob.last_seen_at || blob.created_at;
        if (!ts) return 1.0;
        const ageDays = Math.max(0, (Date.now() - new Date(ts).getTime()) / 86400000);
        return Math.exp(-0.01 * ageDays);
    }

    function getLatestDeduplicatedBlobs(repoIdFilter = null) {
        const latestByRepoPath = new Map();
        const nullPathBlobs = [];

        for (const b of blobs.values()) {
            if (repoIdFilter !== null && !Number.isNaN(repoIdFilter) && Number(b.repository_id) !== repoIdFilter) {
                continue;
            }
            if (b.file_path === null || b.file_path === undefined || b.file_path === '') {
                nullPathBlobs.push(b);
                continue;
            }
            const key = `${Number(b.repository_id)}::${b.file_path}`;
            const prev = latestByRepoPath.get(key);
            if (!prev) {
                latestByRepoPath.set(key, b);
                continue;
            }
            const curTime = new Date(b.last_seen_at || b.created_at || 0).getTime();
            const prevTime = new Date(prev.last_seen_at || prev.created_at || 0).getTime();
            if (curTime > prevTime || (curTime === prevTime && String(b.id) > String(prev.id))) {
                latestByRepoPath.set(key, b);
            }
        }

        return [...latestByRepoPath.values(), ...nullPathBlobs];
    }

    async function query(sqlText, params = []) {
        const sql = String(sqlText || '').trim();
        const norm = sql.replace(/\s+/g, ' ').toUpperCase();

        if (norm === 'SELECT 1') {
            return { rows: [{ '?column?': 1 }], rowCount: 1 };
        }

        if (norm === 'BEGIN' || norm === 'COMMIT' || norm === 'ROLLBACK' || norm.includes('PG_ADVISORY_XACT_LOCK')) {
            return { rows: [], rowCount: 0 };
        }

        // INSERT INTO repo_snapshots (honors supplied status, lease_expires_at / expires_at, etc.)
        if (norm.startsWith('INSERT INTO REPO_SNAPSHOTS')) {
            const parsed = parseInsertTuples(sql, params);
            const colMap = parsed && parsed[0] ? parsed[0] : {};
            const id = nextSnapshotId++;
            const repoId = Number(colMap.repository_id ?? params[0]);
            const status = colMap.status ? String(colMap.status) : 'staging';
            const rawLease = colMap.lease_expires_at !== undefined
                ? colMap.lease_expires_at
                : colMap.expires_at;
            const leaseExpiresAt = rawLease != null
                ? new Date(rawLease)
                : new Date(Date.now() + 30 * 60 * 1000);
            const publishedAt = colMap.published_at != null
                ? new Date(colMap.published_at)
                : (status === 'published' ? new Date() : null);
            const row = {
                id,
                repository_id: repoId,
                status,
                root_tree_id: colMap.root_tree_id ?? null,
                commit_id: colMap.commit_id ?? null,
                error_message: colMap.error_message ?? null,
                started_at: colMap.started_at != null ? new Date(colMap.started_at) : new Date(),
                lease_expires_at: leaseExpiresAt,
                published_at: publishedAt
            };
            repoSnapshots.set(id, row);
            return { rows: [row], rowCount: 1 };
        }

        // GC expiry CTE: WITH expired AS (UPDATE repo_snapshots SET status = 'aborted' ...) DELETE FROM repo_snapshot_staging_objects
        if (norm.startsWith('WITH EXPIRED AS') && norm.includes('UPDATE REPO_SNAPSHOTS')) {
            const nowMs = Date.now();
            const expiredIds = new Set();
            for (const snap of repoSnapshots.values()) {
                if (snap.status === 'staging' && snap.lease_expires_at && new Date(snap.lease_expires_at).getTime() <= nowMs) {
                    snap.status = 'aborted';
                    snap.error_message = snap.error_message ?? 'Staging lease expired during GC';
                    expiredIds.add(Number(snap.id));
                }
            }
            let deletedPins = 0;
            for (const [k, v] of repoStagingObjects.entries()) {
                const snap = repoSnapshots.get(Number(v.snapshot_id));
                if (expiredIds.has(Number(v.snapshot_id)) || (snap && snap.status === 'aborted')) {
                    repoStagingObjects.delete(k);
                    deletedPins++;
                }
            }
            return { rows: [], rowCount: deletedPins };
        }

        // Atomic abort CTE: WITH aborted AS (UPDATE repo_snapshots SET status = 'aborted' ...) DELETE FROM repo_snapshot_staging_objects
        if (norm.startsWith('WITH ABORTED AS') && norm.includes('UPDATE REPO_SNAPSHOTS')) {
            const id = Number(params[0]);
            const snap = repoSnapshots.get(id);
            if (!snap || snap.status !== 'staging') return { rows: [], rowCount: 0 };
            snap.status = 'aborted';
            snap.error_message = params[1] ?? null;
            let deletedPins = 0;
            for (const [k, v] of repoStagingObjects.entries()) {
                if (Number(v.snapshot_id) === id) {
                    repoStagingObjects.delete(k);
                    deletedPins++;
                }
            }
            return { rows: [], rowCount: deletedPins };
        }

        // UPDATE repo_snapshots (params[0] is always snapshotId; honor conditional staging & lease predicates)
        if (norm.startsWith('UPDATE REPO_SNAPSHOTS')) {
            const id = Number(params[0]);
            const snap = repoSnapshots.get(id);
            if (!snap) return { rows: [], rowCount: 0 };
            if (norm.includes("WHERE ID = $1 AND STATUS = 'STAGING'") && snap.status !== 'staging') {
                return { rows: [], rowCount: 0 };
            }
            if (norm.includes('LEASE_EXPIRES_AT >') && snap.lease_expires_at && new Date(snap.lease_expires_at).getTime() <= Date.now()) {
                return { rows: [], rowCount: 0 };
            }
            if (norm.includes("STATUS = 'ABORTED'")) {
                snap.status = 'aborted';
                snap.error_message = params[1] ?? null;
            } else if (norm.includes("STATUS = 'PUBLISHED'")) {
                snap.status = 'published';
                snap.root_tree_id = params[1] ?? null;
                snap.commit_id = params[2] ?? null;
                snap.published_at = new Date();
            } else if (norm.includes('LEASE_EXPIRES_AT')) {
                snap.lease_expires_at = new Date(Date.now() + 30 * 60 * 1000);
            }
            return { rows: [snap], rowCount: 1 };
        }

        // INSERT / DELETE repo_snapshot_staging_objects (supports literal 'blob'/'tree'/'commit', parseInsertTuples, or 3-param form)
        if (norm.startsWith('INSERT INTO REPO_SNAPSHOT_STAGING_OBJECTS')) {
            const parsed = parseInsertTuples(sql, params);
            if (parsed && parsed.length > 0 && Object.prototype.hasOwnProperty.call(parsed[0], 'snapshot_id')) {
                for (const colMap of parsed) {
                    const snapId = Number(colMap.snapshot_id);
                    const objType = String(colMap.object_type || 'blob');
                    const objId = String(colMap.object_id || '');
                    repoStagingObjects.set(`${snapId}::${objType}::${objId}`, {
                        snapshot_id: snapId,
                        object_type: objType,
                        object_id: objId
                    });
                }
                return { rows: [], rowCount: parsed.length };
            }
            const snapId = Number(params[0]);
            let objType;
            let objId;
            if (norm.includes("'BLOB'")) {
                objType = 'blob';
                objId = String(params[1] || '');
            } else if (norm.includes("'TREE'")) {
                objType = 'tree';
                objId = String(params[1] || '');
            } else if (norm.includes("'COMMIT'")) {
                objType = 'commit';
                objId = String(params[1] || '');
            } else {
                objType = String(params[1] || 'blob');
                objId = String(params[2] || '');
            }
            repoStagingObjects.set(`${snapId}::${objType}::${objId}`, { snapshot_id: snapId, object_type: objType, object_id: objId });
            return { rows: [], rowCount: 1 };
        }
        if (norm.startsWith('DELETE FROM REPO_SNAPSHOT_STAGING_OBJECTS')) {
            const snapId = Number(params[0]);
            let count = 0;
            for (const [k, v] of repoStagingObjects.entries()) {
                if (Number(v.snapshot_id) === snapId) {
                    repoStagingObjects.delete(k);
                    count++;
                }
            }
            return { rows: [], rowCount: count };
        }

        // UPDATE repositories SET active_snapshot_id = ...
        if (norm.startsWith('UPDATE REPOSITORIES SET ACTIVE_SNAPSHOT_ID')) {
            if (norm.includes('ACTIVE_SNAPSHOT_ID = NULL')) {
                const repo = repositories.get(Number(params[0]));
                if (repo) repo.active_snapshot_id = null;
                return { rows: repo ? [repo] : [], rowCount: repo ? 1 : 0 };
            }
            const repo = repositories.get(Number(params[0]));
            const snapId = Number(params[1]);
            if (repo) repo.active_snapshot_id = snapId;
            return { rows: repo ? [repo] : [], rowCount: repo ? 1 : 0 };
        }

        // INSERT INTO repo_files (supports literal or parameterized batched 5-param tuples)
        if (norm.startsWith('INSERT INTO REPO_FILES')) {
            const parsed = parseInsertTuples(sql, params);
            if (parsed && parsed.length > 0 && Object.prototype.hasOwnProperty.call(parsed[0], 'repository_id')) {
                const rows = [];
                for (const colMap of parsed) {
                    const rf = {
                        repository_id: Number(colMap.repository_id),
                        file_path: String(colMap.file_path ?? ''),
                        file_name: String(colMap.file_name ?? ''),
                        blob_id: String(colMap.blob_id ?? ''),
                        snapshot_id: colMap.snapshot_id != null ? Number(colMap.snapshot_id) : null,
                        last_seen_at: colMap.last_seen_at ? new Date(colMap.last_seen_at) : new Date()
                    };
                    repoFiles.set(`${rf.repository_id}::${rf.file_path}`, rf);
                    rows.push(rf);
                }
                return { rows, rowCount: rows.length };
            }
            const rows = [];
            for (let i = 0; i + 4 < params.length; i += 5) {
                const rf = {
                    repository_id: Number(params[i]),
                    file_path: String(params[i + 1]),
                    file_name: String(params[i + 2]),
                    blob_id: String(params[i + 3]),
                    snapshot_id: params[i + 4] != null ? Number(params[i + 4]) : null,
                    last_seen_at: new Date()
                };
                repoFiles.set(`${rf.repository_id}::${rf.file_path}`, rf);
                rows.push(rf);
            }
            return { rows, rowCount: rows.length };
        }

        // INSERT INTO repo_trees (supports literal or parameterized batched 3-param tuples)
        if (norm.startsWith('INSERT INTO REPO_TREES')) {
            const parsed = parseInsertTuples(sql, params);
            if (parsed && parsed.length > 0 && Object.prototype.hasOwnProperty.call(parsed[0], 'repository_id')) {
                const rows = [];
                for (const colMap of parsed) {
                    const rt = {
                        repository_id: Number(colMap.repository_id),
                        tree_id: String(colMap.tree_id ?? ''),
                        snapshot_id: colMap.snapshot_id != null ? Number(colMap.snapshot_id) : null,
                        last_seen_at: colMap.last_seen_at ? new Date(colMap.last_seen_at) : new Date()
                    };
                    repoTrees.set(`${rt.repository_id}::${rt.tree_id}`, rt);
                    rows.push(rt);
                }
                return { rows, rowCount: rows.length };
            }
            const rows = [];
            for (let i = 0; i + 2 < params.length; i += 3) {
                const rt = {
                    repository_id: Number(params[i]),
                    tree_id: String(params[i + 1]),
                    snapshot_id: params[i + 2] != null ? Number(params[i + 2]) : null,
                    last_seen_at: new Date()
                };
                repoTrees.set(`${rt.repository_id}::${rt.tree_id}`, rt);
                rows.push(rt);
            }
            return { rows, rowCount: rows.length };
        }

        // getRepoSnapshotState query: SELECT r.active_snapshot_id, EXISTS (... repo_snapshots ...) AS has_snapshots
        if (norm.includes('ACTIVE_SNAPSHOT_ID') && norm.includes('HAS_SNAPSHOTS')) {
            const repoId = Number(params[0]);
            const repo = repositories.get(repoId);
            if (!repo) return { rows: [], rowCount: 0 };
            let hasSnapshots = false;
            for (const snap of repoSnapshots.values()) {
                if (Number(snap.repository_id) === repoId) {
                    hasSnapshots = true;
                    break;
                }
            }
            return { rows: [{ active_snapshot_id: repo.active_snapshot_id ?? null, has_snapshots: hasSnapshots }], rowCount: 1 };
        }

        // DELETE FROM repo_files / repo_trees
        if (norm.startsWith('DELETE FROM REPO_FILES')) {
            const repoId = Number(params[0]);
            const snapId = Number(params[1]);
            const deleted = [];
            for (const [k, rf] of repoFiles.entries()) {
                if (Number(rf.repository_id) === repoId && Number(rf.snapshot_id) !== snapId) {
                    repoFiles.delete(k);
                    deleted.push({ file_path: rf.file_path });
                }
            }
            return { rows: deleted, rowCount: deleted.length };
        }
        if (norm.startsWith('DELETE FROM REPO_TREES')) {
            const repoId = Number(params[0]);
            const snapId = Number(params[1]);
            let count = 0;
            for (const [k, rt] of repoTrees.entries()) {
                if (Number(rt.repository_id) === repoId && Number(rt.snapshot_id) !== snapId) {
                    repoTrees.delete(k);
                    count++;
                }
            }
            return { rows: [], rowCount: count };
        }

        // INSERT INTO commits / trees / tree_entries / branches
        if (norm.startsWith('INSERT INTO COMMITS')) {
            const parsed = parseInsertTuples(sql, params);
            if (parsed && parsed.length > 0) {
                const inserted = [];
                const isDoNothing = norm.includes('DO NOTHING');
                for (const colMap of parsed) {
                    const id = String(colMap.id ?? params[0]);
                    if (commits.has(id) && isDoNothing) continue;
                    const row = {
                        id,
                        repository_id: colMap.repository_id != null ? Number(colMap.repository_id) : null,
                        tree_id: String(colMap.tree_id ?? ''),
                        parent_id: colMap.parent_id ?? null,
                        message: String(colMap.message ?? ''),
                        author: String(colMap.author ?? ''),
                        created_at: colMap.created_at ? new Date(colMap.created_at) : new Date()
                    };
                    commits.set(id, row);
                    inserted.push(row);
                }
                return { rows: inserted, rowCount: inserted.length };
            }
        }
        if (norm.startsWith('INSERT INTO TREES')) {
            const parsed = parseInsertTuples(sql, params);
            if (parsed && parsed.length > 0) {
                const inserted = [];
                const isDoNothing = norm.includes('DO NOTHING');
                for (const colMap of parsed) {
                    const id = String(colMap.id ?? params[0]);
                    if (trees.has(id) && isDoNothing) continue;
                    const row = {
                        id,
                        repository_id: colMap.repository_id != null ? Number(colMap.repository_id) : null,
                        created_at: colMap.created_at ? new Date(colMap.created_at) : new Date()
                    };
                    trees.set(id, row);
                    inserted.push(row);
                }
                return { rows: inserted, rowCount: inserted.length };
            }
        }
        if (norm.startsWith('INSERT INTO TREE_ENTRIES')) {
            const parsed = parseInsertTuples(sql, params);
            if (parsed && parsed.length > 0) {
                const inserted = [];
                const isDoNothing = norm.includes('DO NOTHING');
                for (const colMap of parsed) {
                    const tree_id = String(colMap.tree_id ?? params[0]);
                    const name = String(colMap.name ?? params[2]);
                    const exists = treeEntries.find((te) => te.tree_id === tree_id && te.name === name);
                    if (exists) {
                        if (isDoNothing) continue;
                        exists.type = String(colMap.type ?? exists.type);
                        exists.object_id = String(colMap.object_id ?? exists.object_id);
                        inserted.push(exists);
                        continue;
                    }
                    const row = {
                        id: nextTreeEntryId++,
                        tree_id,
                        type: String(colMap.type ?? 'blob'),
                        name,
                        object_id: String(colMap.object_id ?? '')
                    };
                    treeEntries.push(row);
                    inserted.push(row);
                }
                return { rows: inserted, rowCount: inserted.length };
            }
        }
        if (norm.startsWith('INSERT INTO BRANCHES')) {
            const parsed = parseInsertTuples(sql, params);
            if (parsed && parsed.length > 0) {
                const inserted = [];
                for (const colMap of parsed) {
                    const repository_id = Number(colMap.repository_id ?? params[0]);
                    const name = String(colMap.name ?? params[1]);
                    const key = `${repository_id}::${name}`;
                    const prev = branches.get(key);
                    const row = {
                        id: prev?.id ?? nextBranchId++,
                        repository_id,
                        name,
                        commit_id: colMap.commit_id !== undefined ? (colMap.commit_id ?? null) : (prev?.commit_id ?? null)
                    };
                    branches.set(key, row);
                    inserted.push(row);
                }
                return { rows: inserted, rowCount: inserted.length };
            }
        }

        // Unscoped getBlob lookup through active repo_files membership (WHERE rf.blob_id = $1)
        if (!norm.startsWith('WITH ') && norm.includes('FROM REPO_FILES RF') && norm.includes('WHERE RF.BLOB_ID = $1')) {
            const blobId = String(params[0] || '');
            const hasFilePathFilter = norm.includes('RF.FILE_PATH = $2') && params.length >= 2;
            const cleanFilePath = hasFilePathFilter ? String(params[1] || '') : null;
            const rawFilePath = hasFilePathFilter ? String(params[2] ?? cleanFilePath) : null;
            const matches = getActiveSnapshotBlobs(null).filter((b) => {
                if (b.id !== blobId) return false;
                if (hasFilePathFilter && b.file_path !== cleanFilePath && b.file_path !== rawFilePath) return false;
                return true;
            });
            matches.sort((a, b) => {
                const dt = new Date(b.last_seen_at || 0).getTime() - new Date(a.last_seen_at || 0).getTime();
                if (dt !== 0) return dt;
                const dr = Number(a.repository_id) - Number(b.repository_id);
                if (dr !== 0) return dr;
                return String(a.file_path || '').localeCompare(String(b.file_path || ''));
            });
            return { rows: matches.slice(0, 1), rowCount: Math.min(1, matches.length) };
        }

        // SELECT ... FROM repo_files rf JOIN blobs b JOIN repositories r (mcp.js read_blob by file_path only — exclude CTE search/bridge queries)
        if (!norm.startsWith('WITH ') && norm.includes('FROM REPO_FILES RF') && norm.includes('JOIN BLOBS B')) {
            const cleanPath = String(params[0] || '');
            const rawPath = String(params[1] || '');
            const repoId = params[2] !== undefined && params[2] !== null ? Number(params[2]) : null;
            const matches = getActiveSnapshotBlobs(repoId).filter(
                (b) => b.file_path === cleanPath || b.file_path === rawPath || b.file_name === cleanPath
            );
            matches.sort((a, b) => new Date(b.last_seen_at || 0).getTime() - new Date(a.last_seen_at || 0).getTime());
            return { rows: matches.slice(0, 1), rowCount: Math.min(1, matches.length) };
        }

        // INSERT INTO repositories (supports ON CONFLICT (name) DO UPDATE)
        if (norm.startsWith('INSERT INTO REPOSITORIES')) {
            const name = String(params[0] ?? '').trim();
            const description = String(params[1] ?? '');
            const upsertOnConflict = norm.includes('ON CONFLICT') && norm.includes('DO UPDATE');
            for (const existing of repositories.values()) {
                if (existing.name === name) {
                    if (upsertOnConflict) {
                        return { rows: [existing], rowCount: 1 };
                    }
                    const dupErr = new Error(`duplicate key value violates unique constraint "repositories_name_key"`);
                    dupErr.code = '23505';
                    throw dupErr;
                }
            }
            const id = nextRepoId++;
            const row = { id, name, description, active_snapshot_id: null, created_at: new Date() };
            repositories.set(id, row);
            return { rows: [row], rowCount: 1 };
        }

        // DELETE FROM repositories WHERE id = $1 (matches ON DELETE SET NULL on blobs/trees/commits; GC collects orphans)
        if (norm.startsWith('DELETE FROM REPOSITORIES')) {
            const repoId = Number(params[0]);
            const existed = repositories.delete(repoId);
            for (const [k, rf] of repoFiles.entries()) {
                if (Number(rf.repository_id) === repoId) repoFiles.delete(k);
            }
            for (const [k, rt] of repoTrees.entries()) {
                if (Number(rt.repository_id) === repoId) repoTrees.delete(k);
            }
            for (const [k, br] of branches.entries()) {
                if (Number(br.repository_id) === repoId) branches.delete(k);
            }
            for (const [k, s] of repoSnapshots.entries()) {
                if (Number(s.repository_id) === repoId) {
                    for (const [sk, so] of repoStagingObjects.entries()) {
                        if (Number(so.snapshot_id) === Number(s.id)) repoStagingObjects.delete(sk);
                    }
                    repoSnapshots.delete(k);
                }
            }
            for (const b of blobs.values()) {
                if (Number(b.repository_id) === repoId) {
                    b.repository_id = null;
                }
            }
            for (const t of trees.values()) {
                if (Number(t.repository_id) === repoId) {
                    t.repository_id = null;
                }
            }
            for (const c of commits.values()) {
                if (Number(c.repository_id) === repoId) {
                    c.repository_id = null;
                }
            }
            for (let i = codeSymbols.length - 1; i >= 0; i--) {
                if (Number(codeSymbols[i].repository_id) === repoId) codeSymbols.splice(i, 1);
            }
            for (let i = codeSymbolEdges.length - 1; i >= 0; i--) {
                if (Number(codeSymbolEdges[i].repository_id) === repoId) codeSymbolEdges.splice(i, 1);
            }
            return { rows: existed ? [{ id: repoId }] : [], rowCount: existed ? 1 : 0 };
        }

        // SELECT 1 FROM repo_snapshots WHERE id = $1 AND status = 'staging' ...
        if (norm.startsWith('SELECT 1 FROM REPO_SNAPSHOTS')) {
            const snap = repoSnapshots.get(Number(params[0]));
            if (!snap || snap.status !== 'staging') return { rows: [], rowCount: 0 };
            if (snap.lease_expires_at && new Date(snap.lease_expires_at).getTime() <= Date.now()) {
                return { rows: [], rowCount: 0 };
            }
            return { rows: [{ '?column?': 1 }], rowCount: 1 };
        }

        // DELETE FROM code_symbols (dispatched by SQL predicate shape)
        if (norm.startsWith('DELETE FROM CODE_SYMBOLS')) {
            let deleted = 0;
            if (norm.includes('FILE_PATH = ANY($2')) {
                const repoId = Number(params[0]);
                const paths = new Set(Array.isArray(params[1]) ? params[1].map(String) : []);
                for (let i = codeSymbols.length - 1; i >= 0; i--) {
                    const s = codeSymbols[i];
                    if (Number(s.repository_id) === repoId && paths.has(String(s.file_path))) {
                        codeSymbols.splice(i, 1);
                        deleted++;
                    }
                }
            } else if (norm.includes('FILE_PATH = $2')) {
                const repoId = Number(params[0]);
                const relPath = String(params[1] ?? '');
                for (let i = codeSymbols.length - 1; i >= 0; i--) {
                    const s = codeSymbols[i];
                    if (Number(s.repository_id) === repoId && s.file_path === relPath) {
                        codeSymbols.splice(i, 1);
                        deleted++;
                    }
                }
            } else if (norm.includes('BLOB_ID = $1') || params.length >= 3) {
                const sha = String(params[0] ?? '');
                const repoId = Number(params[1]);
                const relPath = String(params[2] ?? '');
                for (let i = codeSymbols.length - 1; i >= 0; i--) {
                    const s = codeSymbols[i];
                    if (Number(s.repository_id) === repoId && (s.blob_id === sha || (relPath && s.file_path === relPath))) {
                        codeSymbols.splice(i, 1);
                        deleted++;
                    }
                }
            } else if (norm.includes('WHERE REPOSITORY_ID = $1')) {
                const repoId = Number(params[0]);
                for (let i = codeSymbols.length - 1; i >= 0; i--) {
                    if (Number(codeSymbols[i].repository_id) === repoId) {
                        codeSymbols.splice(i, 1);
                        deleted++;
                    }
                }
            }
            return { rows: [], rowCount: deleted };
        }

        // DELETE FROM code_symbol_edges (dispatched by SQL predicate shape)
        if (norm.startsWith('DELETE FROM CODE_SYMBOL_EDGES')) {
            let deleted = 0;
            if (norm.includes('SOURCE_PATH = ANY($2')) {
                const repoId = Number(params[0]);
                const paths = new Set(Array.isArray(params[1]) ? params[1].map(String) : []);
                for (let i = codeSymbolEdges.length - 1; i >= 0; i--) {
                    const e = codeSymbolEdges[i];
                    if (Number(e.repository_id) === repoId && paths.has(String(e.source_path))) {
                        codeSymbolEdges.splice(i, 1);
                        deleted++;
                    }
                }
            } else if (norm.includes('SOURCE_PATH = $2')) {
                const repoId = Number(params[0]);
                const relPath = String(params[1] ?? '');
                for (let i = codeSymbolEdges.length - 1; i >= 0; i--) {
                    const e = codeSymbolEdges[i];
                    if (Number(e.repository_id) === repoId && e.source_path === relPath) {
                        codeSymbolEdges.splice(i, 1);
                        deleted++;
                    }
                }
            } else if (norm.includes('SOURCE_BLOB_ID = $1') || params.length >= 3) {
                const sha = String(params[0] ?? '');
                const repoId = Number(params[1]);
                const relPath = String(params[2] ?? '');
                for (let i = codeSymbolEdges.length - 1; i >= 0; i--) {
                    const e = codeSymbolEdges[i];
                    if (Number(e.repository_id) === repoId && (e.source_blob_id === sha || (relPath && e.source_path === relPath))) {
                        codeSymbolEdges.splice(i, 1);
                        deleted++;
                    }
                }
            } else if (norm.includes('WHERE REPOSITORY_ID = $1')) {
                const repoId = Number(params[0]);
                for (let i = codeSymbolEdges.length - 1; i >= 0; i--) {
                    if (Number(codeSymbolEdges[i].repository_id) === repoId) {
                        codeSymbolEdges.splice(i, 1);
                        deleted++;
                    }
                }
            }
            return { rows: [], rowCount: deleted };
        }

        // GC handlers: DELETE FROM commits / trees / blobs (enforces staging pins, tree entries, symbols, and edges)
        if (norm.startsWith('DELETE FROM COMMITS') && norm.includes('NOT EXISTS')) {
            const activeStagingCommitIds = new Set();
            for (const so of repoStagingObjects.values()) {
                if (so.object_type !== 'commit') continue;
                const snap = repoSnapshots.get(Number(so.snapshot_id));
                if (snap && snap.status === 'staging') {
                    activeStagingCommitIds.add(so.object_id);
                }
            }
            const refBranchCommits = new Set();
            for (const br of branches.values()) {
                if (br.commit_id) refBranchCommits.add(br.commit_id);
            }
            const refSnapCommits = new Set();
            for (const snap of repoSnapshots.values()) {
                if (snap.commit_id) refSnapCommits.add(snap.commit_id);
            }
            const refParentCommits = new Set();
            for (const c of commits.values()) {
                if (c.parent_id) refParentCommits.add(c.parent_id);
            }
            const deletedIds = [];
            for (const [cId, c] of commits.entries()) {
                if (refBranchCommits.has(cId)) continue;
                if (refSnapCommits.has(cId)) continue;
                if (refParentCommits.has(cId)) continue;
                if (activeStagingCommitIds.has(cId)) continue;
                const isOrphanOwner = c.repository_id === null || c.repository_id === undefined;
                let isManagedOwner = false;
                if (!isOrphanOwner) {
                    const owner = repositories.get(Number(c.repository_id));
                    if (owner && (owner.active_snapshot_id != null || hasAnySnapshot(owner.id))) {
                        isManagedOwner = true;
                    }
                }
                if (isOrphanOwner || isManagedOwner) {
                    commits.delete(cId);
                    deletedIds.push(cId);
                }
            }
            return { rows: deletedIds.map((id) => ({ id })), rowCount: deletedIds.length };
        }
        if (norm.startsWith('DELETE FROM TREES') && norm.includes('NOT EXISTS')) {
            const activeStagingTreeIds = new Set();
            for (const so of repoStagingObjects.values()) {
                if (so.object_type !== 'tree') continue;
                const snap = repoSnapshots.get(Number(so.snapshot_id));
                if (snap && snap.status === 'staging') {
                    activeStagingTreeIds.add(so.object_id);
                }
            }
            const refRepoTreeIds = new Set();
            for (const rt of repoTrees.values()) refRepoTreeIds.add(rt.tree_id);
            const refCommitTreeIds = new Set();
            for (const c of commits.values()) {
                if (c.tree_id) refCommitTreeIds.add(c.tree_id);
            }
            const refChildTreeIds = new Set();
            for (const te of treeEntries) {
                if (te.type === 'tree') refChildTreeIds.add(te.object_id);
            }
            const deletedIds = [];
            for (const [tId, t] of trees.entries()) {
                if (refRepoTreeIds.has(tId)) continue;
                if (refCommitTreeIds.has(tId)) continue;
                if (refChildTreeIds.has(tId)) continue;
                if (activeStagingTreeIds.has(tId)) continue;
                const isOrphanOwner = t.repository_id === null || t.repository_id === undefined;
                let isManagedOwner = false;
                if (!isOrphanOwner) {
                    const owner = repositories.get(Number(t.repository_id));
                    if (owner && (owner.active_snapshot_id != null || hasAnySnapshot(owner.id))) {
                        isManagedOwner = true;
                    }
                }
                if (isOrphanOwner || isManagedOwner) {
                    trees.delete(tId);
                    for (let i = treeEntries.length - 1; i >= 0; i--) {
                        if (treeEntries[i].tree_id === tId) treeEntries.splice(i, 1);
                    }
                    deletedIds.push(tId);
                }
            }
            return { rows: deletedIds.map((id) => ({ id })), rowCount: deletedIds.length };
        }
        if (norm.startsWith('DELETE FROM BLOBS') && norm.includes('NOT EXISTS') && norm.includes('FROM REPO_FILES')) {
            const activeStagingBlobIds = new Set();
            for (const so of repoStagingObjects.values()) {
                if (so.object_type !== 'blob') continue;
                const snap = repoSnapshots.get(Number(so.snapshot_id));
                if (snap && snap.status === 'staging') {
                    activeStagingBlobIds.add(so.object_id);
                }
            }
            const refRepoFileBlobIds = new Set();
            for (const rf of repoFiles.values()) refRepoFileBlobIds.add(rf.blob_id);
            const refTreeEntryBlobIds = new Set();
            for (const te of treeEntries) {
                if (te.type === 'blob') refTreeEntryBlobIds.add(te.object_id);
            }
            const refSymbolBlobIds = new Set(codeSymbols.map(s => s.blob_id));
            const refEdgeBlobIds = new Set(codeSymbolEdges.map(e => e.source_blob_id));

            const deletedIds = [];
            for (const [bId, b] of blobs.entries()) {
                if (refRepoFileBlobIds.has(bId)) continue;
                if (refTreeEntryBlobIds.has(bId)) continue;
                if (refSymbolBlobIds.has(bId)) continue;
                if (refEdgeBlobIds.has(bId)) continue;
                if (activeStagingBlobIds.has(bId)) continue;
                const isOrphanOwner = b.repository_id === null || b.repository_id === undefined;
                let isManagedOwner = false;
                if (!isOrphanOwner && b.file_path !== null && b.file_path !== undefined) {
                    const owner = repositories.get(Number(b.repository_id));
                    if (owner && (owner.active_snapshot_id != null || hasAnySnapshot(owner.id))) {
                        isManagedOwner = true;
                    }
                }
                if (isOrphanOwner || isManagedOwner) {
                    blobs.delete(bId);
                    deletedIds.push(bId);
                }
            }
            return { rows: deletedIds.map(id => ({ id })), rowCount: deletedIds.length };
        }

        // SELECT ... FROM repositories
        if (norm.startsWith('SELECT ') && norm.includes('FROM REPOSITORIES') && !norm.includes('JOIN REPOSITORIES')) {
            if (norm.includes("IN ('KRUSCH-GIT', 'PG-GIT', 'GIT')")) {
                const found = Array.from(repositories.values()).filter(r =>
                    ['krusch-git', 'pg-git', 'git'].includes(r.name)
                );
                return { rows: found, rowCount: found.length };
            }
            if (norm.includes('WHERE NAME = $1 OR NAME = $2 OR NAME = $3')) {
                const names = new Set(params.map(p => String(p || '')));
                const found = Array.from(repositories.values()).filter(r => names.has(r.name));
                return { rows: found.slice(0, 1), rowCount: Math.min(1, found.length) };
            }
            if (norm.includes('WHERE NAME = $1')) {
                const found = Array.from(repositories.values()).filter(r => r.name === String(params[0] ?? ''));
                return { rows: found.slice(0, 1), rowCount: Math.min(1, found.length) };
            }
            if (norm.includes('WHERE ID = $1')) {
                const repo = repositories.get(Number(params[0]));
                return { rows: repo ? [repo] : [], rowCount: repo ? 1 : 0 };
            }
            const all = Array.from(repositories.values()).sort((a, b) => b.id - a.id);
            return { rows: all, rowCount: all.length };
        }

        // INSERT INTO blobs (preserves repository_id/file_path/file_name on DO UPDATE; never synthesizes fake vectors)
        if (norm.startsWith('INSERT INTO BLOBS')) {
            const parsed = parseInsertTuples(sql, params);
            if (parsed && parsed.length > 0) {
                const insertedRows = [];
                const isUpsert = norm.includes('ON CONFLICT');
                const isDoNothing = norm.includes('DO NOTHING');
                const isDoUpdate = isUpsert && norm.includes('DO UPDATE');
                const doUpdateCols = isDoUpdate ? parseDoUpdateColumns(sql) : new Map();

                for (const colMap of parsed) {
                    const id = String(colMap.id ?? params[0]);
                    const prev = blobs.get(id);
                    if (prev && isDoNothing) {
                        continue;
                    }

                    const hasExplicitEmbedding = Object.prototype.hasOwnProperty.call(colMap, 'embedding');
                    const parsedIncomingEmbedding = hasExplicitEmbedding && colMap.embedding != null
                        ? parseVector(colMap.embedding, { validateDim: true })
                        : null;

                    if (prev && isDoUpdate) {
                        const updated = { ...prev };
                        for (const [col, expr] of doUpdateCols.entries()) {
                            const exprUpper = expr.toUpperCase();
                            if (col === 'last_seen_at') {
                                updated.last_seen_at = colMap.last_seen_at ? new Date(colMap.last_seen_at) : new Date();
                            } else if (col === 'created_at' && colMap.created_at) {
                                updated.created_at = new Date(colMap.created_at);
                            } else if (col === 'embedding') {
                                if (/COALESCE\(\s*BLOBS\.EMBEDDING\s*,\s*EXCLUDED\.EMBEDDING\s*\)/.test(exprUpper)) {
                                    updated.embedding = prev.embedding ?? parsedIncomingEmbedding;
                                } else if (/COALESCE\(\s*EXCLUDED\.EMBEDDING\s*,\s*BLOBS\.EMBEDDING\s*\)/.test(exprUpper)) {
                                    updated.embedding = parsedIncomingEmbedding ?? prev.embedding;
                                } else if (hasExplicitEmbedding) {
                                    updated.embedding = parsedIncomingEmbedding;
                                }
                            } else if (col === 'repository_id') {
                                if (colMap.repository_id !== undefined) {
                                    updated.repository_id = colMap.repository_id != null ? Number(colMap.repository_id) : null;
                                }
                            } else if (col === 'size') {
                                if (colMap.size !== undefined) updated.size = Number(colMap.size);
                            } else if (Object.prototype.hasOwnProperty.call(colMap, col)) {
                                const incomingVal = colMap[col];
                                if (exprUpper.startsWith(`COALESCE(BLOBS.${col.toUpperCase()}`)) {
                                    updated[col] = prev[col] ?? incomingVal ?? null;
                                } else if (exprUpper.startsWith(`COALESCE(EXCLUDED.${col.toUpperCase()}`)) {
                                    updated[col] = incomingVal ?? prev[col] ?? null;
                                } else {
                                    updated[col] = incomingVal;
                                }
                            }
                        }
                        blobs.set(id, updated);
                        insertedRows.push(updated);
                        continue;
                    }

                    const rawRepoId = colMap.repository_id ?? prev?.repository_id ?? params[1];
                    const repository_id = rawRepoId != null ? Number(rawRepoId) : null;
                    const hasFileMeta = colMap.file_name !== undefined || colMap.file_path !== undefined;
                    const storage_mode = colMap.storage_mode || prev?.storage_mode || (hasFileMeta ? 'pointer' : 'direct');
                    const embedding = hasExplicitEmbedding
                        ? parsedIncomingEmbedding
                        : (prev?.embedding ?? null);

                    const row = {
                        id,
                        repository_id,
                        content: colMap.content !== undefined ? colMap.content : (prev?.content ?? null),
                        size: Number(colMap.size ?? prev?.size ?? 0),
                        storage_mode,
                        file_name: colMap.file_name ?? prev?.file_name ?? id,
                        file_path: colMap.file_path !== undefined ? colMap.file_path : (prev?.file_path ?? null),
                        summary: colMap.summary !== undefined ? (colMap.summary ?? prev?.summary ?? null) : (prev?.summary ?? null),
                        symbol_spine: colMap.symbol_spine !== undefined ? colMap.symbol_spine : (prev?.symbol_spine ?? null),
                        embedding,
                        embed_model: colMap.embed_model !== undefined ? colMap.embed_model : (prev?.embed_model ?? null),
                        last_seen_at: colMap.last_seen_at ? new Date(colMap.last_seen_at) : new Date(),
                        created_at: colMap.created_at ? new Date(colMap.created_at) : (prev?.created_at ?? new Date())
                    };
                    blobs.set(id, row);
                    insertedRows.push(row);
                }
                return { rows: insertedRows, rowCount: insertedRows.length };
            }
        }

        // UPDATE blobs
        if (norm.startsWith('UPDATE BLOBS SET')) {
            if (norm.includes("SYMBOL_SPINE = COALESCE(NULLIF($2, ''), SYMBOL_SPINE) WHERE ID = $1")) {
                const b = blobs.get(String(params[0]));
                if (!b) return { rows: [], rowCount: 0 };
                const incoming = params[1];
                if (incoming !== null && incoming !== undefined && String(incoming) !== '') {
                    b.symbol_spine = incoming;
                }
                return { rows: [b], rowCount: 1 };
            }
            if (norm.includes('SYMBOL_SPINE = $2 WHERE ID = $1')) {
                const b = blobs.get(String(params[0]));
                if (!b) return { rows: [], rowCount: 0 };
                b.symbol_spine = params[1] ?? null;
                return { rows: [b], rowCount: 1 };
            }
            if (norm.includes('EMBEDDING = $1::VECTOR') && norm.includes('EMBED_MODEL = $2') && norm.includes('WHERE ID = $3')) {
                const b = blobs.get(String(params[2]));
                if (!b) return { rows: [], rowCount: 0 };
                b.embedding = parseVector(params[0], { validateDim: true });
                b.embed_model = params[1] ?? null;
                return { rows: [b], rowCount: 1 };
            }
            if (norm.includes('LAST_SEEN_AT = CURRENT_TIMESTAMP') && norm.includes('WHERE ID = $1')) {
                const b = blobs.get(String(params[0]));
                if (!b) return { rows: [], rowCount: 0 };
                b.last_seen_at = new Date();
                if (!b.file_name && params[1]) b.file_name = params[1];
                if (!b.file_path && params[2]) b.file_path = params[2];
                return { rows: [b], rowCount: 1 };
            }
        }

        // Direct SELECT from blobs by ID (sync_to_pg.js insertBlob)
        if (norm.startsWith('SELECT ') && norm.includes('FROM BLOBS') && !norm.includes('JOIN REPOSITORIES') && norm.includes('WHERE ID = $1')) {
            const b = blobs.get(String(params[0]));
            return { rows: b ? [{ ...b }] : [], rowCount: b ? 1 : 0 };
        }

        // INSERT INTO code_symbols
        if (norm.startsWith('INSERT INTO CODE_SYMBOLS')) {
            const parsed = parseInsertTuples(sql, params);
            if (parsed && parsed.length > 0) {
                const inserted = [];
                for (const colMap of parsed) {
                    const sym = {
                        id: nextSymbolId++,
                        blob_id: colMap.blob_id ?? params[0],
                        repository_id: Number(colMap.repository_id ?? params[1]),
                        file_path: colMap.file_path ?? 'lib/test.js',
                        symbol_name: colMap.symbol_name ?? 'hermeticTestFunction',
                        symbol_type: colMap.symbol_type ?? 'function',
                        start_line: Number(colMap.start_line ?? 1),
                        end_line: Number(colMap.end_line ?? 10),
                        signature: colMap.signature ?? null,
                        content: colMap.content ?? null,
                        symbol_hash: colMap.symbol_hash ?? null,
                        embedding: colMap.embedding != null ? parseVector(colMap.embedding, { validateDim: true }) : null,
                        embed_model: colMap.embed_model ?? null
                    };
                    codeSymbols.push(sym);
                    inserted.push(sym);
                }
                return { rows: inserted, rowCount: inserted.length };
            }
        }

        // INSERT INTO code_symbol_edges
        if (norm.startsWith('INSERT INTO CODE_SYMBOL_EDGES')) {
            const parsed = parseInsertTuples(sql, params);
            if (parsed && parsed.length > 0) {
                const inserted = [];
                for (const colMap of parsed) {
                    const rawSyms = colMap.symbols;
                    const edge = {
                        id: nextEdgeId++,
                        repository_id: Number(colMap.repository_id ?? params[0]),
                        source_blob_id: colMap.source_blob_id ?? params[1],
                        source_path: colMap.source_path ?? 'lib/test.js',
                        target_path: colMap.target_path ?? 'lib/dep.js',
                        relation: colMap.relation || 'imports',
                        symbols: Array.isArray(rawSyms) ? rawSyms : (rawSyms != null ? [String(rawSyms)] : [])
                    };
                    codeSymbolEdges.push(edge);
                    inserted.push(edge);
                }
                return { rows: inserted, rowCount: inserted.length };
            }
        }

        // Symbol staleness count check in sync_to_pg.js
        if (norm.includes('COUNT(*)::INT AS CNT') && norm.includes('FROM CODE_SYMBOLS')) {
            const blobId = String(params[0] ?? '');
            const repoId = Number(params[1]);
            const filePath = String(params[2] ?? '');
            const activeModel = params[3] ? String(params[3]) : null;
            const matching = codeSymbols.filter(
                (s) => s.blob_id === blobId && Number(s.repository_id) === repoId && s.file_path === filePath
            );
            const staleCnt = matching.filter((s) => {
                if (!s.symbol_hash) return true;
                if (activeModel && (!s.embedding || s.embed_model !== activeModel)) return true;
                if (['function', 'class', 'method'].includes(s.symbol_type) && s.start_line === s.end_line) return true;
                return false;
            }).length;
            return { rows: [{ cnt: matching.length, stale_cnt: staleCnt }], rowCount: 1 };
        }

        // 2-Hop Graph Bridge query (supports paired unnest($1::int[], $2::text[]) arrays)
        if (norm.includes('WITH BRIDGE_NEIGHBORS') || norm.includes('BRIDGE_NEIGHBORS AS (')) {
            const repoIds = Array.isArray(params[0]) ? params[0].map(Number) : [];
            const seedPaths = Array.isArray(params[1]) ? params[1].map(normalizePosixRelPath) : [];
            const isPaired = norm.includes('UNNEST($1::INT[], $2::TEXT[])') && repoIds.length === seedPaths.length;
            const pairedSeedKeys = new Set();
            if (isPaired) {
                for (let i = 0; i < repoIds.length; i++) {
                    pairedSeedKeys.add(`${repoIds[i]}::${seedPaths[i]}`);
                }
            }
            const maxRows = Number(params[2]) || 60;

            const latestBlobs = getScopedBlobs(null).filter(
                (b) => repoIds.includes(Number(b.repository_id)) && b.file_path
            );
            const activeSourceKey = new Set(
                latestBlobs.map((b) => `${Number(b.repository_id)}::${normalizePosixRelPath(b.file_path)}::${b.id}`)
            );

            const candidates = [];
            const seenTriples = new Set();

            for (const edge of codeSymbolEdges) {
                const edgeRepoId = Number(edge.repository_id);
                if (!repoIds.includes(edgeRepoId)) continue;
                const cleanEdgeSrc = normalizePosixRelPath(edge.source_path);
                if (edge.source_blob_id && !activeSourceKey.has(`${edgeRepoId}::${cleanEdgeSrc}::${edge.source_blob_id}`)) {
                    continue;
                }

                // Outbound: seed imports neighbor
                const outboundMatch = isPaired
                    ? pairedSeedKeys.has(`${edgeRepoId}::${cleanEdgeSrc}`)
                    : seedPaths.includes(cleanEdgeSrc);
                if (outboundMatch) {
                    for (const b of latestBlobs) {
                        if (Number(b.repository_id) !== edgeRepoId) continue;
                        const cleanCandPath = normalizePosixRelPath(b.file_path);
                        if (edgeResolvesToPath(cleanEdgeSrc, edge.target_path, cleanCandPath)) {
                            const triple = `${edgeRepoId}::${cleanCandPath}::${cleanEdgeSrc}::${edge.id}`;
                            if (!seenTriples.has(triple)) {
                                seenTriples.add(triple);
                                const repo = repositories.get(edgeRepoId);
                                candidates.push({
                                    id: b.id,
                                    repository_id: b.repository_id,
                                    project: repo?.name || 'krusch-git',
                                    summary: b.summary || (b.content ? b.content.toString('utf8').slice(0, 500) : ''),
                                    symbol_spine: b.symbol_spine ?? null,
                                    storage_mode: b.storage_mode,
                                    last_seen_at: b.last_seen_at,
                                    file_name: b.file_name || b.id,
                                    file_path: b.file_path,
                                    seed_path: cleanEdgeSrc,
                                    edge_source_path: edge.source_path,
                                    target_path: edge.target_path,
                                    relation: edge.relation,
                                    edge_symbols: edge.symbols || []
                                });
                            }
                        }
                    }
                }

                // Inbound: neighbor imports seed
                for (let sIdx = 0; sIdx < seedPaths.length; sIdx++) {
                    const seedPath = seedPaths[sIdx];
                    if (isPaired && repoIds[sIdx] !== edgeRepoId) continue;
                    if (cleanEdgeSrc === seedPath) continue;
                    if (edgeResolvesToPath(cleanEdgeSrc, edge.target_path, seedPath)) {
                        const b = latestBlobs.find(
                            (cand) => Number(cand.repository_id) === edgeRepoId && normalizePosixRelPath(cand.file_path) === cleanEdgeSrc
                        );
                        if (b) {
                            const triple = `${edgeRepoId}::${cleanEdgeSrc}::${seedPath}::${edge.id}`;
                            if (!seenTriples.has(triple)) {
                                seenTriples.add(triple);
                                const repo = repositories.get(edgeRepoId);
                                candidates.push({
                                    id: b.id,
                                    repository_id: b.repository_id,
                                    project: repo?.name || 'krusch-git',
                                    summary: b.summary || (b.content ? b.content.toString('utf8').slice(0, 500) : ''),
                                    symbol_spine: b.symbol_spine ?? null,
                                    storage_mode: b.storage_mode,
                                    last_seen_at: b.last_seen_at,
                                    file_name: b.file_name || b.id,
                                    file_path: b.file_path,
                                    seed_path: seedPath,
                                    edge_source_path: edge.source_path,
                                    target_path: edge.target_path,
                                    relation: edge.relation,
                                    edge_symbols: edge.symbols || []
                                });
                            }
                        }
                    }
                }
            }

            const sliced = candidates.slice(0, maxRows);
            return { rows: sliced, rowCount: sliced.length };
        }

        // getBlob / read_blob query on blobs JOIN repositories (uses centralized active-snapshot + legacy helper)
        if (norm.includes('FROM BLOBS B JOIN REPOSITORIES R') && (norm.includes('WHERE B.ID = $1') || norm.includes('B.ID = $1'))) {
            const blobId = String(params[0]);
            const b = blobs.get(blobId);
            if (!b) return { rows: [], rowCount: 0 };

            const hasRepoParam = norm.includes('R.ID = $2') || norm.includes('B.REPOSITORY_ID = $2');
            const isLegacyOnly = norm.includes('NOT EXISTS (SELECT 1 FROM REPO_SNAPSHOTS') && !norm.includes('LEFT JOIN REPO_FILES');

            if (hasRepoParam) {
                const targetRepoId = Number(params[1]);
                const repo = repositories.get(targetRepoId);
                if (!repo) return { rows: [], rowCount: 0 };
                const hasPathParam = (norm.includes('RF.FILE_PATH = $3') || norm.includes('B.FILE_PATH = $3')) && params.length >= 3;
                const cleanPath = hasPathParam ? String(params[2] || '') : null;
                const rawPath = hasPathParam ? String(params[3] ?? cleanPath) : null;

                if (repo.active_snapshot_id != null && !isLegacyOnly) {
                    const matches = getActiveSnapshotBlobs(targetRepoId).filter((row) => {
                        if (row.id !== b.id) return false;
                        if (hasPathParam && row.file_path !== cleanPath && row.file_path !== rawPath) return false;
                        return true;
                    });
                    matches.sort((a, c) => {
                        const dt = new Date(c.last_seen_at || 0).getTime() - new Date(a.last_seen_at || 0).getTime();
                        if (dt !== 0) return dt;
                        return String(a.file_path || '').localeCompare(String(c.file_path || ''));
                    });
                    return { rows: matches.slice(0, 1), rowCount: Math.min(1, matches.length) };
                }
                if (repo.active_snapshot_id == null && !hasAnySnapshot(targetRepoId) && Number(b.repository_id) === targetRepoId) {
                    if (hasPathParam && b.file_path !== cleanPath && b.file_path !== rawPath) {
                        return { rows: [], rowCount: 0 };
                    }
                    return { rows: [{ ...b, project: repo.name }], rowCount: 1 };
                }
                return { rows: [], rowCount: 0 };
            }

            // Unscoped query: params = [blobId] or [blobId, cleanFilePath, rawFilePath]
            const hasPathParam = norm.includes('B.FILE_PATH = $2') && params.length >= 2;
            const cleanPath = hasPathParam ? String(params[1] || '') : null;
            const rawPath = hasPathParam ? String(params[2] ?? cleanPath) : null;
            const repo = repositories.get(Number(b.repository_id));
            if (isLegacyOnly) {
                if (!repo || repo.active_snapshot_id != null || hasAnySnapshot(Number(b.repository_id))) {
                    return { rows: [], rowCount: 0 };
                }
            } else if (repo && repo.active_snapshot_id != null) {
                const matches = getActiveSnapshotBlobs(Number(b.repository_id)).filter((row) => {
                    if (row.id !== b.id) return false;
                    if (hasPathParam && row.file_path !== cleanPath && row.file_path !== rawPath) return false;
                    return true;
                });
                return { rows: matches.slice(0, 1), rowCount: Math.min(1, matches.length) };
            } else if (repo && hasAnySnapshot(Number(b.repository_id))) {
                return { rows: [], rowCount: 0 };
            }
            if (hasPathParam && b.file_path !== cleanPath && b.file_path !== rawPath) {
                return { rows: [], rowCount: 0 };
            }
            return { rows: [{ ...b, project: repo?.name || 'krusch-git' }], rowCount: 1 };
        }

        // server/mcp.js exact-file identity UNION lookup (active repo_files UNION legacy never-managed blobs)
        if (
            !norm.startsWith('WITH ') &&
            norm.startsWith('SELECT DISTINCT RF.REPOSITORY_ID, RF.FILE_PATH') &&
            norm.includes('FROM REPO_FILES RF') &&
            /\bUNION\b(?!\s+ALL\b)/.test(norm) &&
            norm.includes('FROM BLOBS B') &&
            norm.includes('RF.FILE_PATH = $1 OR RF.FILE_PATH = $2')
        ) {
            const cleanPath = String(params[0] || '');
            const rawPath = String(params[1] ?? cleanPath);
            const repoId = params[2] !== undefined && params[2] !== null ? Number(params[2]) : null;
            const limitMatch = norm.match(/LIMIT\s+(\d+)/);
            const limitVal = limitMatch ? Number(limitMatch[1]) : Infinity;

            const seen = new Set();
            const rows = [];
            const pushMatch = (rid, fp) => {
                if (repoId !== null && !Number.isNaN(repoId) && Number(rid) !== repoId) return;
                if (fp !== cleanPath && fp !== rawPath) return;
                const key = `${Number(rid)}::${fp}`;
                if (seen.has(key)) return;
                seen.add(key);
                rows.push({ repository_id: Number(rid), file_path: fp });
            };

            for (const rf of repoFiles.values()) {
                const rid = Number(rf.repository_id);
                const repo = repositories.get(rid);
                if (!repo || repo.active_snapshot_id == null) continue;
                if (Number(rf.snapshot_id) !== Number(repo.active_snapshot_id)) continue;
                pushMatch(rid, rf.file_path);
            }
            for (const b of getLegacyNeverManagedBlobs(repoId)) {
                pushMatch(b.repository_id, b.file_path);
            }

            rows.sort((a, b) => (a.repository_id - b.repository_id) || String(a.file_path || '').localeCompare(String(b.file_path || '')));
            const sliced = rows.slice(0, limitVal);
            return { rows: sliced, rowCount: sliced.length };
        }

        if (norm.includes('FROM BLOBS B JOIN REPOSITORIES R') && norm.includes('B.FILE_PATH = $1')) {
            const cleanPath = String(params[0] || '');
            const rawPath = String(params[1] || '');
            const repoId = params[2] !== undefined && params[2] !== null ? Number(params[2]) : null;
            const matches = getScopedBlobs(repoId)
                .filter((b) => b.file_path === cleanPath || b.file_path === rawPath || b.file_name === cleanPath)
                .sort((a, b) => new Date(b.last_seen_at || 0).getTime() - new Date(a.last_seen_at || 0).getTime());
            return { rows: matches.slice(0, 1), rowCount: Math.min(1, matches.length) };
        }

        // searchBlobs (WITH dense_matches / WITH ann_candidates / WITH lexical_raw / lexical BM25)
        if (
            norm.includes('WITH DENSE_MATCHES') ||
            norm.includes('DENSE_MATCHES AS (') ||
            norm.includes('WITH ANN_CANDIDATES') ||
            norm.includes('ANN_CANDIDATES AS (') ||
            norm.includes('LEXICAL_RAW AS') ||
            (norm.includes('FROM BLOBS B') && norm.includes('JOIN REPOSITORIES R') && norm.includes('AS SIMILARITY'))
        ) {
            const isHybrid = norm.includes('DENSE_MATCHES AS (');
            const isDenseOnly = !isHybrid && norm.includes('ANN_CANDIDATES AS (');

            if (isHybrid) {
                const queryVec = parseVector(params[0], { validateDim: true });
                const repoId = params[1] != null ? Number(params[1]) : null;
                const limitVal = Number(params[2]) || 5;
                const textQuery = String(params[3] || '');
                const activeModel = params[5] ? String(params[5]) : null;
                const candidatePoolSize = Math.max(60, limitVal * 10);

                const deduped = getScopedBlobs(repoId);

                const denseScored = deduped
                    .filter((b) => b.embedding != null && (!activeModel || !b.embed_model || b.embed_model === activeModel))
                    .map((b) => ({ blob: b, dense_sim: cosineSimilarity(queryVec, b.embedding) }))
                    .sort((a, b) => b.dense_sim - a.dense_sim)
                    .slice(0, candidatePoolSize);

                const lexicalScored = deduped
                    .map((b) => ({ blob: b, lex: scoreBlobLexical(b, textQuery) }))
                    .filter((entry) => entry.lex.matched)
                    .sort((a, b) => b.lex.score - a.lex.score)
                    .slice(0, candidatePoolSize);

                const rowKey = (b) => `${b.repository_id ?? ''}::${b.file_path ?? b.id}`;
                const denseRankMap = new Map();
                denseScored.forEach((entry, idx) => denseRankMap.set(rowKey(entry.blob), { rank: idx + 1, sim: entry.dense_sim, blob: entry.blob }));

                const lexRankMap = new Map();
                lexicalScored.forEach((entry, idx) => lexRankMap.set(rowKey(entry.blob), { rank: idx + 1, score: entry.lex.score, blob: entry.blob }));

                const allKeys = new Set([...denseRankMap.keys(), ...lexRankMap.keys()]);
                const fusedRows = [];
                for (const key of allKeys) {
                    const d = denseRankMap.get(key);
                    const l = lexRankMap.get(key);
                    const b = (d?.blob || l?.blob);
                    const rrf = (d ? 1.0 / (60.0 + d.rank) : 0.0) + (l ? 1.0 / (60.0 + l.rank) : 0.0);
                    const decay = computeDecayFactor(b);
                    const repo = repositories.get(Number(b.repository_id));
                    fusedRows.push({
                        id: b.id,
                        repository_id: b.repository_id,
                        project: repo?.name || 'krusch-git',
                        summary: b.summary || (b.content ? b.content.toString('utf8').slice(0, 500) : ''),
                        symbol_spine: b.symbol_spine ?? null,
                        storage_mode: b.storage_mode,
                        last_seen_at: b.last_seen_at,
                        file_name: b.file_name || b.id,
                        file_path: b.file_path,
                        similarity: rrf * decay,
                        dense_sim: d ? d.sim : 0,
                        bm25_score: l ? l.score : 0
                    });
                }
                fusedRows.sort((a, b) => b.similarity - a.similarity);
                const top = fusedRows.slice(0, limitVal);
                return { rows: top, rowCount: top.length };
            }

            if (isDenseOnly) {
                const queryVec = parseVector(params[0], { validateDim: true });
                const repoId = params[1] != null ? Number(params[1]) : null;
                const limitVal = Number(params[2]) || 5;
                const activeModel = params[3] ? String(params[3]) : null;
                const candidatePoolSize = Math.max(60, limitVal * 10);

                const deduped = getScopedBlobs(repoId);
                const candidates = deduped
                    .filter((b) => b.embedding != null && (!activeModel || !b.embed_model || b.embed_model === activeModel))
                    .map((b) => {
                        const rawDenseSim = cosineSimilarity(queryVec, b.embedding);
                        const decay = computeDecayFactor(b);
                        const repo = repositories.get(Number(b.repository_id));
                        return {
                            id: b.id,
                            repository_id: b.repository_id,
                            project: repo?.name || 'krusch-git',
                            summary: b.summary || (b.content ? b.content.toString('utf8').slice(0, 500) : ''),
                            symbol_spine: b.symbol_spine ?? null,
                            storage_mode: b.storage_mode,
                            last_seen_at: b.last_seen_at,
                            file_name: b.file_name || b.id,
                            file_path: b.file_path,
                            raw_dense_sim: rawDenseSim,
                            decay_factor: decay,
                            similarity: rawDenseSim * decay
                        };
                    })
                    .sort((a, b) => b.raw_dense_sim - a.raw_dense_sim)
                    .slice(0, candidatePoolSize)
                    .sort((a, b) => b.similarity - a.similarity)
                    .slice(0, limitVal);

                return { rows: candidates, rowCount: candidates.length };
            }

            // Lexical BM25 branch
            const textQuery = String(params[0] || '');
            const hasExpandedParam = norm.includes('WEBSEARCH_TO_TSQUERY') || norm.includes('LEXICAL_RAW');
            const repoId = hasExpandedParam
                ? (params[3] != null ? Number(params[3]) : null)
                : (params.length >= 4 ? Number(params[2]) : null);
            const limitVal = hasExpandedParam
                ? (Number(params[4]) || 5)
                : (Number(params[params.length - 1]) || 5);

            const deduped = getScopedBlobs(repoId);
            const lexRows = deduped
                .map((b) => ({ blob: b, lex: scoreBlobLexical(b, textQuery) }))
                .filter((entry) => entry.lex.matched)
                .map(({ blob: b, lex }) => {
                    const decay = computeDecayFactor(b);
                    const repo = repositories.get(Number(b.repository_id));
                    return {
                        id: b.id,
                        repository_id: b.repository_id,
                        project: repo?.name || 'krusch-git',
                        summary: b.summary || (b.content ? b.content.toString('utf8').slice(0, 500) : ''),
                        symbol_spine: b.symbol_spine ?? null,
                        storage_mode: b.storage_mode,
                        last_seen_at: b.last_seen_at,
                        file_name: b.file_name || b.id,
                        file_path: b.file_path,
                        similarity: lex.score * decay
                    };
                })
                .sort((a, b) => b.similarity - a.similarity)
                .slice(0, limitVal);

            return { rows: lexRows, rowCount: lexRows.length };
        }

        // getSymbolsForBlob
        if (norm.includes('FROM CODE_SYMBOLS S') && norm.includes('WHERE S.BLOB_ID = $1')) {
            const blobId = String(params[0]);
            const repoMatch = norm.match(/S\.REPOSITORY_ID = \$(\d+)/);
            const pathMatch = norm.match(/S\.FILE_PATH = \$(\d+)(?:\s+OR\s+S\.FILE_PATH = \$(\d+))?/);
            const repoId = repoMatch ? Number(params[Number(repoMatch[1]) - 1]) : null;
            const path1 = pathMatch ? String(params[Number(pathMatch[1]) - 1] || '') : null;
            const path2 = pathMatch && pathMatch[2] ? String(params[Number(pathMatch[2]) - 1] || '') : path1;

            const rows = codeSymbols
                .filter((s) => {
                    if (s.blob_id !== blobId) return false;
                    if (!isSymbolVisible(s, repoId)) return false;
                    if (pathMatch && s.file_path !== path1 && s.file_path !== path2) return false;
                    return true;
                })
                .sort((a, b) => (a.start_line - b.start_line) || String(a.symbol_name || '').localeCompare(String(b.symbol_name || '')) || (b.id - a.id))
                .map((s) => ({
                    ...s,
                    project: repositories.get(Number(s.repository_id))?.name || 'krusch-git'
                }));
            return { rows, rowCount: rows.length };
        }

        // searchSymbols semantic fallback (FROM code_symbols sym)
        if (norm.includes('FROM CODE_SYMBOLS SYM JOIN REPOSITORIES R')) {
            const qVec = parseVector(params[0], { validateDim: true });
            const hasModelFilter = norm.includes('SYM.EMBED_MODEL = $2');
            const activeModel = hasModelFilter ? String(params[1] || '') : null;
            const repoMatch = norm.match(/SYM\.REPOSITORY_ID = \$(\d+)/);
            const typeMatch = norm.match(/SYM\.SYMBOL_TYPE = \$(\d+)/);
            const limitMatch = norm.match(/LIMIT \$(\d+)/);
            const repoId = repoMatch ? Number(params[Number(repoMatch[1]) - 1]) : null;
            const symbolType = typeMatch ? String(params[Number(typeMatch[1]) - 1] || '') : null;
            const limitVal = limitMatch ? (Number(params[Number(limitMatch[1]) - 1]) || 10) : Infinity;

            const rows = codeSymbols
                .filter((sym) => {
                    if (!sym.embedding) return false;
                    if (!isSymbolVisible(sym, repoId)) return false;
                    if (activeModel && sym.embed_model && sym.embed_model !== activeModel) return false;
                    if (symbolType && sym.symbol_type !== symbolType) return false;
                    return true;
                })
                .map((sym) => ({
                    ...sym,
                    project: repositories.get(Number(sym.repository_id))?.name || 'krusch-git',
                    similarity: cosineSimilarity(qVec, sym.embedding)
                }))
                .sort((a, b) => b.similarity - a.similarity)
                .slice(0, limitVal);
            return { rows, rowCount: rows.length };
        }

        // krusch_git_dependency_graph: exact-path repository lookup (ORDER BY s.id DESC LIMIT 1)
        if (
            norm.includes('FROM CODE_SYMBOLS S JOIN REPOSITORIES R') &&
            norm.includes('S.FILE_PATH = $1 OR S.FILE_PATH = $2') &&
            norm.includes('ORDER BY S.ID DESC')
        ) {
            const p1 = String(params[0] || '');
            const p2 = String(params[1] ?? p1);
            const repoMatch = norm.match(/S\.REPOSITORY_ID = \$(\d+)/);
            const repoId = repoMatch ? Number(params[Number(repoMatch[1]) - 1]) : null;
            const limitMatch = norm.match(/LIMIT (\d+)/);
            const limitVal = limitMatch ? Number(limitMatch[1]) : 1;
            const rows = codeSymbols
                .filter((s) => isSymbolVisible(s, repoId) && (s.file_path === p1 || s.file_path === p2))
                .sort((a, b) => Number(b.id) - Number(a.id))
                .slice(0, limitVal)
                .map((s) => ({ repository_id: s.repository_id }));
            return { rows, rowCount: rows.length };
        }

        // krusch_git_file_symbols: exact path lookup (DISTINCT repository_id, file_path)
        if (
            norm.includes('FROM CODE_SYMBOLS S JOIN REPOSITORIES R') &&
            norm.includes('S.FILE_PATH = $1 OR S.FILE_PATH = $2') &&
            norm.includes('SELECT DISTINCT S.REPOSITORY_ID, S.FILE_PATH')
        ) {
            const p1 = String(params[0] || '');
            const p2 = String(params[1] || '');
            const repoMatch = norm.match(/S\.REPOSITORY_ID = \$(\d+)/);
            const repoId = repoMatch ? Number(params[Number(repoMatch[1]) - 1]) : null;
            const limitMatch = norm.match(/LIMIT (\d+)/);
            const limitVal = limitMatch ? Number(limitMatch[1]) : Infinity;
            const seen = new Set();
            const rows = [];
            const sorted = codeSymbols
                .filter((s) => isSymbolVisible(s, repoId) && (s.file_path === p1 || s.file_path === p2))
                .sort((a, b) => (Number(a.repository_id) - Number(b.repository_id)) || String(a.file_path || '').localeCompare(String(b.file_path || '')));
            for (const s of sorted) {
                const k = `${s.repository_id}::${s.file_path}`;
                if (seen.has(k)) continue;
                seen.add(k);
                rows.push({ repository_id: s.repository_id, file_path: s.file_path });
                if (rows.length >= limitVal) break;
            }
            return { rows, rowCount: rows.length };
        }

        // krusch_git_file_symbols: suffix path lookup
        if (norm.includes('FROM CODE_SYMBOLS S JOIN REPOSITORIES R') && norm.includes("S.FILE_PATH ILIKE '%/' || $1")) {
            const suffix = unescapeIlike(params[0]).toLowerCase();
            const repoMatch = norm.match(/S\.REPOSITORY_ID = \$(\d+)/);
            const repoId = repoMatch ? Number(params[Number(repoMatch[1]) - 1]) : null;
            const limitMatch = norm.match(/LIMIT (\d+)/);
            const limitVal = limitMatch ? Number(limitMatch[1]) : Infinity;
            const seen = new Set();
            const rows = [];
            const sorted = codeSymbols
                .filter((s) => isSymbolVisible(s, repoId) && String(s.file_path || '').toLowerCase().endsWith(`/${suffix}`))
                .sort((a, b) => (Number(a.repository_id) - Number(b.repository_id)) || String(a.file_path || '').localeCompare(String(b.file_path || '')));
            for (const s of sorted) {
                const k = `${s.repository_id}::${s.file_path}`;
                if (seen.has(k)) continue;
                seen.add(k);
                rows.push({ repository_id: s.repository_id, file_path: s.file_path });
                if (rows.length >= limitVal) break;
            }
            return { rows, rowCount: rows.length };
        }

        // krusch_git_file_symbols: file declaration query
        if (norm.includes('FROM CODE_SYMBOLS S JOIN REPOSITORIES R') && norm.includes('WHERE S.REPOSITORY_ID = $1') && norm.includes('AND S.FILE_PATH = $2')) {
            const repoId = Number(params[0]);
            const targetPath = String(params[1] || '');
            const seen = new Set();
            const rows = [];
            const sorted = codeSymbols
                .filter((s) => Number(s.repository_id) === repoId && s.file_path === targetPath && isSymbolVisible(s, repoId))
                .sort((a, b) => (
                    (Number(a.repository_id) - Number(b.repository_id)) ||
                    String(a.file_path || '').localeCompare(String(b.file_path || '')) ||
                    (a.start_line - b.start_line) ||
                    String(a.symbol_name || '').localeCompare(String(b.symbol_name || '')) ||
                    String(a.symbol_type || '').localeCompare(String(b.symbol_type || '')) ||
                    (b.id - a.id)
                ));
            for (const s of sorted) {
                const dedupKey = `${s.repository_id}::${s.file_path}::${s.start_line}::${s.symbol_name}::${s.symbol_type}`;
                if (seen.has(dedupKey)) continue;
                seen.add(dedupKey);
                rows.push({
                    ...s,
                    project: repositories.get(Number(s.repository_id))?.name || 'krusch-git'
                });
            }
            return { rows, rowCount: rows.length };
        }

        // searchSymbols lexical
        if (norm.includes('FROM CODE_SYMBOLS S JOIN REPOSITORIES R')) {
            const q = String(params[0] || '').toLowerCase();
            const repoMatch = norm.match(/S\.REPOSITORY_ID = \$(\d+)/);
            const typeMatch = norm.match(/S\.SYMBOL_TYPE = \$(\d+)/);
            const limitMatch = norm.match(/LIMIT \$(\d+)/);
            const repoId = repoMatch ? Number(params[Number(repoMatch[1]) - 1]) : null;
            const symbolType = typeMatch ? String(params[Number(typeMatch[1]) - 1] || '') : null;
            const limitVal = limitMatch ? (Number(params[Number(limitMatch[1]) - 1]) || 10) : Infinity;

            const rows = codeSymbols
                .filter((s) => {
                    if (!isSymbolVisible(s, repoId)) return false;
                    if (symbolType && s.symbol_type !== symbolType) return false;
                    return s.symbol_name.toLowerCase().includes(q) || (s.content || '').toLowerCase().includes(q);
                })
                .map((s) => ({
                    ...s,
                    project: repositories.get(Number(s.repository_id))?.name || 'krusch-git',
                    similarity: s.symbol_name.toLowerCase() === q ? 1.0 : 0.85
                }))
                .sort((a, b) => b.similarity - a.similarity || b.id - a.id || a.start_line - b.start_line)
                .slice(0, limitVal);
            return { rows, rowCount: rows.length };
        }

        // getSymbolGraph: outbound imports
        if (norm.includes('FROM CODE_SYMBOL_EDGES') && norm.includes('SOURCE_PATH = $2')) {
            const repoId = Number(params[0]);
            const p1 = String(params[1] || '');
            const p2 = String(params[2] || '');
            const rows = codeSymbolEdges.filter((e) =>
                isEdgeVisible(e, repoId) && (e.source_path === p1 || e.source_path === p2)
            );
            return { rows, rowCount: rows.length };
        }

        // getSymbolGraph: inbound dependents
        if (norm.includes('FROM CODE_SYMBOL_EDGES') && norm.includes('TARGET_PATH')) {
            const repoId = Number(params[0]);
            const cleanPath = String(params[1] || '');
            const baseName = cleanPath.split('/').pop().replace(/\.[^.]+$/, '');
            const dirName = cleanPath.includes('/') ? cleanPath.split('/').slice(0, -1).join('/') : '';
            const rows = codeSymbolEdges.filter((e) => {
                if (!isEdgeVisible(e, repoId)) return false;
                if (e.target_path === cleanPath || e.target_path.endsWith(`/${cleanPath}`)) return true;
                if (baseName !== 'index' && e.target_path.includes(baseName)) return true;
                if (dirName && e.source_path.startsWith(`${dirName}/`) && (e.target_path === './index.js' || e.target_path === './index')) {
                    return true;
                }
                return false;
            });
            return { rows, rowCount: rows.length };
        }

        // /api/graph & mcp dependency_graph symbol lookup: SELECT file_path, repository_id FROM code_symbols
        if (norm.includes('SELECT FILE_PATH, REPOSITORY_ID FROM CODE_SYMBOLS')) {
            const symName = String(params[0] || '').toLowerCase();
            const repoId = params[1] !== undefined && params[1] !== null ? Number(params[1]) : null;
            const found = codeSymbols
                .filter((s) => s.symbol_name.toLowerCase() === symName && isSymbolVisible(s, repoId))
                .sort((a, b) => b.id - a.id);
            return { rows: found.slice(0, 1), rowCount: Math.min(1, found.length) };
        }

        // getSymbolGraph: file's own symbols
        if (norm.includes('FROM CODE_SYMBOLS') && norm.includes('FILE_PATH = $2')) {
            const repoId = Number(params[0]);
            const p1 = String(params[1] || '');
            const p2 = String(params[2] || '');
            const rows = codeSymbols.filter((s) =>
                isSymbolVisible(s, repoId) && (s.file_path === p1 || s.file_path === p2)
            );
            return { rows, rowCount: rows.length };
        }

        return { rows: [], rowCount: 0 };
    }

    return {
        query,
        connect: async () => ({
            query,
            release: () => {}
        }),
        on: () => {},
        end: async () => {}
    };
}
