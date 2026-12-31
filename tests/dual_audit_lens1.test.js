import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { config, updateConfig } from '../config.js';
import {
    hashContent,
    MAX_BLOB_READ_BYTES,
    getBlob,
    getSymbolsForBlob,
    getSymbolGraph,
    resolveBlobContent,
    resolveBlobContentWithMeta,
    resolveSymbolSnippet,
    searchBlobs,
    filterHydraRowsForSearchType
} from '../server/git-engine.js';
import { app, shutdown as httpShutdown } from '../server/index.js';
import { dispatchGitTool, shutdown as mcpShutdown } from '../server/mcp.js';
import { pool } from '../db/pool.js';
import { EMBEDDING_DIM } from '../lib/embedding.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const PROJECTS_ROOT = path.resolve(PROJECT_ROOT, '..');

function makeUnitVec(val = 0.01) {
    return new Array(EMBEDDING_DIM).fill(val);
}

async function withMockHttpServer(handler, fn) {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
        return await fn(baseUrl, server);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

async function withStubbedPoolQuery(stubFn, fn) {
    const origQuery = pool.query;
    pool.query = stubFn;
    try {
        return await fn();
    } finally {
        pool.query = origQuery;
    }
}

function makeTempProjectFile(relName, content) {
    const tempRepoName = `krusch-git-lens1-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const repoDir = path.join(PROJECTS_ROOT, tempRepoName);
    const fullPath = path.join(repoDir, relName);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
    return {
        tempRepoName,
        repoDir,
        fullPath,
        cleanup: () => fs.rmSync(repoDir, { recursive: true, force: true })
    };
}

test('Finding 1: getBlob, getSymbolsForBlob, HTTP routes, and MCP file_symbols enforce (repository_id, file_path) + snapshot identity', async () => {
    const captured = [];
    const mockQuery = async (sql, params) => {
        captured.push({ sql, params });
        return { rows: [{ id: params[0], repository_id: 7, file_path: 'src/shared.js', project: 'repo-a' }] };
    };

    // Scoped getBlob with repositoryId + filePath
    const scopedBlob = await getBlob('a'.repeat(40), mockQuery, 7, '/src/shared.js');
    assert.equal(scopedBlob.file_path, 'src/shared.js');
    assert.match(captured[0].sql, /rf\.snapshot_id\s*=\s*r\.active_snapshot_id/i);
    assert.match(captured[0].sql, /rf\.file_path\s*=\s*\$3\s*OR\s*rf\.file_path\s*=\s*\$4/i);
    assert.deepEqual(captured[0].params, ['a'.repeat(40), 7, 'src/shared.js', '/src/shared.js']);

    // Unscoped getBlob preserves backward compatibility
    captured.length = 0;
    await getBlob('b'.repeat(40), mockQuery);
    assert.deepEqual(captured[0].params, ['b'.repeat(40)]);
    assert.match(captured[0].sql, /FROM repo_files rf/i);

    // getSymbolsForBlob constrains snapshot membership + repository_id + file_path
    captured.length = 0;
    await withStubbedPoolQuery(async (sql, params) => {
        captured.push({ sql, params });
        return { rows: [] };
    }, async () => {
        await getSymbolsForBlob('c'.repeat(40), 9, '/src/dup.js');
    });
    assert.match(captured[0].sql, /rf\.snapshot_id\s*=\s*r\.active_snapshot_id/i);
    assert.match(captured[0].sql, /s\.repository_id\s*=\s*\$2/i);
    assert.match(captured[0].sql, /s\.file_path\s*=\s*\$3\s*OR\s*s\.file_path\s*=\s*\$4/i);
    assert.deepEqual(captured[0].params, ['c'.repeat(40), 9, 'src/dup.js', '/src/dup.js']);

    // HTTP GET /api/blobs/:id & /api/blobs/:id/symbols forward ?repo= and ?path=
    const inlineBuf = Buffer.from('export const x = 1;');
    const inlineSha = hashContent(inlineBuf);
    const httpCalls = [];
    await withStubbedPoolQuery(async (sql, params) => {
        httpCalls.push({ sql, params });
        if (/SELECT id FROM repositories/i.test(sql)) {
            return { rows: params[0] === 'repo-a' ? [{ id: 12 }] : [] };
        }
        if (/FROM blobs b/i.test(sql)) {
            return {
                rows: [{
                    id: inlineSha,
                    repository_id: 12,
                    project: 'repo-a',
                    file_name: 'shared.js',
                    file_path: 'src/shared.js',
                    storage_mode: 'direct',
                    content: inlineBuf,
                    size: inlineBuf.length
                }]
            };
        }
        if (/FROM code_symbols s/i.test(sql)) {
            return { rows: [] };
        }
        return { rows: [] };
    }, async () => {
        await withMockHttpServer(app, async (base) => {
            const res1 = await fetch(`${base}/api/blobs/${inlineSha}?repo=repo-a&path=src%2Fshared.js`);
            assert.equal(res1.status, 200);
            const body1 = await res1.json();
            assert.equal(body1.content_source, 'inline');
            assert.equal(body1.content_drifted, false);

            const res2 = await fetch(`${base}/api/blobs/${inlineSha}/symbols?repo=repo-a&path=src%2Fshared.js`);
            assert.equal(res2.status, 200);

            const badRepo = await fetch(`${base}/api/blobs/${inlineSha}?repo=no-such-repo`);
            assert.equal(badRepo.status, 404);

            const nullPath = await fetch(`${base}/api/blobs/${inlineSha}/symbols?path=src%2Fa%00b.js`);
            assert.equal(nullPath.status, 400);
        });
    });

    const blobQueryCall = httpCalls.find(c => /FROM blobs b/i.test(c.sql));
    assert.deepEqual(blobQueryCall.params, [inlineSha, 12, 'src/shared.js', 'src/shared.js']);
    const symQueryCall = httpCalls.find(c => /FROM code_symbols s/i.test(c.sql));
    assert.deepEqual(symQueryCall.params, [inlineSha, 12, 'src/shared.js', 'src/shared.js']);

    // MCP krusch_git_file_symbols passes resolvedRepoId and cleanFilePath when blob_id supplied
    const mcpCalls = [];
    await withStubbedPoolQuery(async (sql, params) => {
        mcpCalls.push({ sql, params });
        if (/SELECT id FROM repositories/i.test(sql)) return { rows: [{ id: 15 }] };
        return { rows: [] };
    }, async () => {
        await dispatchGitTool('krusch_git_file_symbols', {
            blob_id: 'e'.repeat(40),
            repo: 'repo-x',
            file_path: 'src/x.js'
        });
    });
    const mcpSymCall = mcpCalls.find(c => /FROM code_symbols s/i.test(c.sql));
    assert.ok(mcpSymCall);
    assert.deepEqual(mcpSymCall.params, ['e'.repeat(40), 15, 'src/x.js', 'src/x.js']);
});

test('Finding 2: krusch_git_file_symbols file_path branch scopes snapshot, uses segment suffix, rejects ambiguity', async () => {
    const queries = [];

    // 1. Ambiguous suffix throws InvalidParams
    await withStubbedPoolQuery(async (sql, params) => {
        queries.push({ sql, params });
        if (/SELECT DISTINCT s\.repository_id, s\.file_path/i.test(sql)) {
            if (/ILIKE '%\/' \|\|/i.test(sql)) {
                return {
                    rows: [
                        { repository_id: 1, file_path: 'a/utils.js' },
                        { repository_id: 2, file_path: 'b/utils.js' }
                    ]
                };
            }
            return { rows: [] };
        }
        return { rows: [] };
    }, async () => {
        await assert.rejects(
            () => dispatchGitTool('krusch_git_file_symbols', { file_path: 'utils.js' }),
            /Ambiguous file_path/
        );
    });
    const suffixQuery = queries.find(q => /ILIKE/i.test(q.sql));
    assert.ok(suffixQuery, 'Expected path-segment suffix lookup query');
    assert.match(suffixQuery.sql, /ILIKE '%\/' \|\| \$1 ESCAPE '\\'/i);
    assert.match(suffixQuery.sql, /rf\.snapshot_id\s*=\s*r\.active_snapshot_id/i);

    // 2. Unambiguous match constrains final SELECT strictly to (repository_id, file_path)
    queries.length = 0;
    await withStubbedPoolQuery(async (sql, params) => {
        queries.push({ sql, params });
        if (/SELECT DISTINCT s\.repository_id, s\.file_path/i.test(sql)) {
            return { rows: [{ repository_id: 3, file_path: 'pkg/target.js' }] };
        }
        if (/SELECT DISTINCT ON/i.test(sql)) {
            return {
                rows: [{
                    id: 1,
                    repository_id: 3,
                    file_path: 'pkg/target.js',
                    symbol_name: 'runTarget',
                    symbol_type: 'function',
                    start_line: 1,
                    end_line: 3,
                    signature: 'function runTarget()'
                }]
            };
        }
        return { rows: [] };
    }, async () => {
        const res = await dispatchGitTool('krusch_git_file_symbols', { file_path: 'pkg/target.js' });
        assert.match(res.content[0].text, /runTarget/);
    });
    const finalSymQuery = queries.find(q => /SELECT DISTINCT ON/i.test(q.sql));
    assert.ok(finalSymQuery);
    assert.match(finalSymQuery.sql, /DISTINCT ON \(s\.repository_id, s\.file_path,/i);
    assert.match(finalSymQuery.sql, /s\.repository_id = \$1/i);
    assert.match(finalSymQuery.sql, /s\.file_path = \$2/i);
    assert.match(finalSymQuery.sql, /rf\.snapshot_id\s*=\s*r\.active_snapshot_id/i);
    assert.deepEqual(finalSymQuery.params, [3, 'pkg/target.js']);
});

test('Finding 3: graph symbol-to-file lookup enforces snapshot membership and case-insensitive exact-first ordering', async () => {
    const mcpSqls = [];
    await withStubbedPoolQuery(async (sql, params) => {
        mcpSqls.push({ sql, params });
        if (/SELECT file_path, repository_id FROM code_symbols/i.test(sql)) {
            return { rows: [{ file_path: 'src/engine.js', repository_id: 1 }] };
        }
        if (/has_snapshots/i.test(sql)) {
            return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
        }
        return { rows: [] };
    }, async () => {
        await dispatchGitTool('krusch_git_dependency_graph', { symbol: 'myFunc' });
    });
    const symLookup = mcpSqls.find(q => /SELECT file_path, repository_id FROM code_symbols/i.test(q.sql));
    assert.ok(symLookup);
    assert.match(symLookup.sql, /rf\.snapshot_id\s*=\s*r\.active_snapshot_id/i);
    assert.match(symLookup.sql, /LOWER\(s\.symbol_name\)\s*=\s*LOWER\(\$1\)/i);
    assert.match(symLookup.sql, /ORDER BY \(s\.symbol_name = \$1\) DESC/i);

    const httpSqls = [];
    await withStubbedPoolQuery(async (sql, params) => {
        httpSqls.push({ sql, params });
        if (/SELECT file_path, repository_id FROM code_symbols/i.test(sql)) {
            return { rows: [{ file_path: 'src/engine.js', repository_id: 1 }] };
        }
        if (/has_snapshots/i.test(sql)) {
            return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
        }
        return { rows: [] };
    }, async () => {
        await withMockHttpServer(app, async (base) => {
            const res = await fetch(`${base}/api/graph?symbol=myfunc`);
            assert.equal(res.status, 200);
        });
    });
    const httpSymLookup = httpSqls.find(q => /SELECT file_path, repository_id FROM code_symbols/i.test(q.sql));
    assert.ok(httpSymLookup);
    assert.match(httpSymLookup.sql, /rf\.snapshot_id\s*=\s*r\.active_snapshot_id/i);
    assert.match(httpSymLookup.sql, /LOWER\(s\.symbol_name\)\s*=\s*LOWER\(\$1\)/i);
    assert.match(httpSymLookup.sql, /ORDER BY \(s\.symbol_name = \$1\) DESC/i);
});

test('Finding 4: getSymbolGraph enforces directory bounds, segment boundaries, and merges distinct imported symbols', async () => {
    const queries = [];

    // Non-generic basename: rejects ./oauth-client.js and ./auth-utils.js, merges distinct symbols
    const graphAuth = await getSymbolGraph('src/auth.js', 5, {
        queryFn: async (sql, params) => {
            queries.push({ sql, params });
            if (/has_snapshots/i.test(sql)) {
                return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            }
            if (/SELECT target_path, relation, symbols/i.test(sql)) {
                return {
                    rows: [
                        { target_path: './jwt.js', relation: 'imports', symbols: ['verify'] },
                        { target_path: './jwt.js', relation: 'imports', symbols: ['sign', 'verify'] }
                    ]
                };
            }
            if (/SELECT source_path, target_path, relation, symbols/i.test(sql)) {
                return {
                    rows: [
                        { source_path: 'src/routes.js', target_path: './auth.js', relation: 'imports', symbols: ['login'] },
                        { source_path: 'src/routes.js', target_path: './auth', relation: 'imports', symbols: ['logout', 'login'] },
                        { source_path: 'src/oauth.js', target_path: './oauth-client.js', relation: 'imports', symbols: ['OAuthClient'] },
                        { source_path: 'src/helper.js', target_path: './auth-utils.js', relation: 'imports', symbols: ['hashPw'] }
                    ]
                };
            }
            return { rows: [] };
        }
    });

    const nonGenericDepSql = queries.find(q => /SELECT source_path, target_path/i.test(q.sql));
    assert.ok(nonGenericDepSql);
    assert.doesNotMatch(nonGenericDepSql.sql, /target_path ILIKE '%' \|\| \$4 \|\| '%'/i);
    assert.deepEqual(graphAuth.imports, [
        { target_path: './jwt.js', relation: 'imports', symbols: ['verify', 'sign'] }
    ]);
    assert.deepEqual(graphAuth.dependents, [
        { source_path: 'src/routes.js', relation: 'imports', symbols: ['login', 'logout'] }
    ]);

    // Generic basename in subdirectory: SQL restricts ./index to exact dir (NOT LIKE $dir/%/%)
    const subGenericQueries = [];
    const subGraph = await getSymbolGraph('src/index.js', 5, {
        queryFn: async (sql, params) => {
            subGenericQueries.push({ sql, params });
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            if (/SELECT source_path, target_path/i.test(sql)) {
                return {
                    rows: [
                        { source_path: 'src/a.js', target_path: './index.js', relation: 'imports', symbols: ['foo'] },
                        { source_path: 'src/nested/b.js', target_path: './index.js', relation: 'imports', symbols: ['bar'] }
                    ]
                };
            }
            return { rows: [] };
        }
    });
    const subDepSql = subGenericQueries.find(q => /SELECT source_path, target_path/i.test(q.sql));
    assert.match(subDepSql.sql, /source_path NOT LIKE \$6/i);
    assert.equal(subDepSql.params[5], 'src/%/%');
    assert.deepEqual(subGraph.dependents.map(d => d.source_path), ['src/a.js']);

    // Generic basename at root: SQL restricts ./index with source_path NOT LIKE '%/%'
    const rootGenericQueries = [];
    await getSymbolGraph('index.js', 5, {
        queryFn: async (sql, params) => {
            rootGenericQueries.push({ sql, params });
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            return { rows: [] };
        }
    });
    const rootDepSql = rootGenericQueries.find(q => /SELECT source_path, target_path/i.test(q.sql));
    assert.match(rootDepSql.sql, /source_path NOT LIKE '%\/%'/i);
});

test('Finding 5: pointer drift detection, fail-closed verifyHash, snippet fallback, HTTP discriminator, and MCP warning', async () => {
    const origBuf = Buffer.from('line1\nline2\nfunction indexedFn() { return 1; }\n');
    const indexedSha = hashContent(origBuf);
    const driftedContent = 'totally\ndifferent\ncontent\non\ndisk\n';
    const tmp = makeTempProjectFile('src/drifted.js', driftedContent);

    try {
        const blob = {
            id: indexedSha,
            repository_id: 99,
            project: tmp.tempRepoName,
            file_name: 'drifted.js',
            file_path: 'src/drifted.js',
            storage_mode: 'pointer',
            size: origBuf.length,
            summary: 'Indexed summary text'
        };

        // verifyHash: true stays fail-closed
        const verifiedBuf = await resolveBlobContent(blob, { verifyHash: true });
        assert.equal(verifiedBuf, null);

        // resolveBlobContentWithMeta reports contentDrifted: true
        const meta = await resolveBlobContentWithMeta(blob);
        assert.equal(meta.contentSource, 'pointer');
        assert.equal(meta.contentDrifted, true);
        assert.equal(meta.buffer.toString('utf8'), driftedContent);

        // resolveSymbolSnippet falls back to signature instead of slicing drifted lines
        const snippet = await resolveSymbolSnippet({
            blob_id: indexedSha,
            repository_id: 99,
            project: tmp.tempRepoName,
            file_path: 'src/drifted.js',
            start_line: 1,
            end_line: 3,
            signature: 'function indexedFn()',
            content: '[POINTER_TOKENS]\nindexedFn'
        });
        assert.equal(snippet, 'function indexedFn()');

        // HTTP GET /api/blobs/:id surfaces content_source='pointer' + content_drifted=true
        await withStubbedPoolQuery(async (sql) => {
            if (/FROM blobs b/i.test(sql)) return { rows: [blob] };
            return { rows: [] };
        }, async () => {
            await withMockHttpServer(app, async (base) => {
                const res = await fetch(`${base}/api/blobs/${indexedSha}`);
                assert.equal(res.status, 200);
                const data = await res.json();
                assert.equal(data.content_source, 'pointer');
                assert.equal(data.content_drifted, true);
                assert.equal(data.content, driftedContent);
            });
        });

        // HTTP GET /api/blobs/:id surfaces content_source='summary' when disk file is missing
        const missingBlob = { ...blob, file_path: 'src/missing.js' };
        await withStubbedPoolQuery(async (sql) => {
            if (/FROM blobs b/i.test(sql)) return { rows: [missingBlob] };
            return { rows: [] };
        }, async () => {
            await withMockHttpServer(app, async (base) => {
                const res = await fetch(`${base}/api/blobs/${indexedSha}`);
                assert.equal(res.status, 200);
                const data = await res.json();
                assert.equal(data.content_source, 'summary');
                assert.equal(data.content, 'Indexed summary text');
            });
        });

        // MCP krusch_git_read_blob appends drift warning note
        await withStubbedPoolQuery(async (sql) => {
            if (/FROM blobs b/i.test(sql)) return { rows: [blob] };
            return { rows: [] };
        }, async () => {
            const res = await dispatchGitTool('krusch_git_read_blob', { blob_id: indexedSha });
            assert.match(res.content[0].text, /drifted from indexed SHA-1/i);
        });
    } finally {
        tmp.cleanup();
    }
});

test('Finding 6: searchBlobs HydraDB failover boundary, dense calibration re-sort, semantic no-fallback, and legacy dedup-before-LIMIT', async () => {
    // 1. Explicit search_type: 'semantic' returns [] when vector missing (no lexical fallback)
    let queriedDb = false;
    await withStubbedPoolQuery(async () => {
        queriedDb = true;
        return { rows: [] };
    }, async () => {
        const res = await searchBlobs('auth token', 5, null, {
            search_type: 'semantic',
            vector: null,
            embeddingAttempted: true
        });
        assert.deepEqual(res, []);
    });
    assert.equal(queriedDb, false);

    // 2. Dense search oversamples Math.max(20, safeLimit * 4), calibrates + re-sorts descending + slices
    let capturedDenseLimit = null;
    const denseVec = makeUnitVec(0.03);
    const calibratedRows = await withStubbedPoolQuery(async (sql, params) => {
        if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
        if (/ann_candidates AS \(/i.test(sql)) {
            capturedDenseLimit = params[2];
            // Check legacy dedup BEFORE LIMIT in ann_raw
            const rawIdx = sql.indexOf('ann_raw AS MATERIALIZED');
            const notExistsIdx = sql.indexOf('NOT EXISTS (', rawIdx);
            const rawLimitIdx = sql.indexOf('LIMIT GREATEST(150', rawIdx);
            assert.ok(notExistsIdx > rawIdx && notExistsIdx < rawLimitIdx, 'Dense legacySql must dedup before LIMIT');
            return {
                rows: [
                    { id: 'old-high', repository_id: 1, file_path: 'a.js', raw_dense_sim: 0.9, decay_factor: 0.2, similarity: 0.18 },
                    { id: 'new-best', repository_id: 1, file_path: 'b.js', raw_dense_sim: 0.6, decay_factor: 1.0, similarity: 0.60 },
                    { id: 'third', repository_id: 1, file_path: 'c.js', raw_dense_sim: 0.5, decay_factor: 1.0, similarity: 0.50 }
                ]
            };
        }
        return { rows: [] };
    }, async () => {
        return searchBlobs('dense query', 2, 1, { search_type: 'semantic', vector: denseVec });
    });
    assert.equal(capturedDenseLimit, 20);
    assert.equal(calibratedRows.length, 2);
    assert.equal(calibratedRows[0].id, 'new-best');

    // 3. Hybrid and keyword legacy SQL branches dedup BEFORE LIMIT
    const legacySqls = [];
    await withStubbedPoolQuery(async (sql) => {
        legacySqls.push(sql);
        if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
        return { rows: [] };
    }, async () => {
        await searchBlobs('dedup check', 5, 1, { search_type: 'hybrid', vector: denseVec });
        await searchBlobs('dedup check', 5, 1, { search_type: 'keyword' });
    });
    const hybridSql = legacySqls.find(s => /dense_matches AS \(/i.test(s));
    assert.ok(hybridSql);
    assert.ok(hybridSql.indexOf('NOT EXISTS (', hybridSql.indexOf('dense_raw')) < hybridSql.indexOf('LIMIT GREATEST(150', hybridSql.indexOf('dense_raw')));
    assert.ok(hybridSql.indexOf('NOT EXISTS (', hybridSql.indexOf('lexical_raw')) < hybridSql.indexOf('LIMIT GREATEST(150', hybridSql.indexOf('lexical_raw')));

    const keywordSql = legacySqls.find(s => /lexical_raw AS MATERIALIZED/i.test(s) && !/dense_matches/i.test(s));
    assert.ok(keywordSql);
    assert.ok(keywordSql.indexOf('NOT EXISTS (', keywordSql.indexOf('lexical_raw')) < keywordSql.indexOf('LIMIT GREATEST(150', keywordSql.indexOf('lexical_raw')));

    // 4. HydraDB failover catches getRepoSnapshotState PG outage AND HTTP/MCP repo-lookup PG outage preserving repo name
    const seenHydraBodies = [];
    await withMockHttpServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            seenHydraBodies.push(body);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({
                success: true,
                data: {
                    chunks: [{
                        id: 'chk-1',
                        source_id: 'preserved-repo::src/fallback.js',
                        title: 'preserved-repo/src/fallback.js',
                        score: 0.91,
                        text: 'fallback match',
                        metadata: { repo: 'preserved-repo', file_path: 'src/fallback.js', blob_id: 'hydra123' }
                    }],
                    graph_context: { query_paths: [], chunk_relations: [] }
                }
            }));
        });
    }, async (hydraUrl) => {
        const prevEnv = {
            HYDRADB_GIT_SYNC: process.env.HYDRADB_GIT_SYNC,
            HYDRADB_BASE_URL: process.env.HYDRADB_BASE_URL,
            HYDRADB_API_KEY: process.env.HYDRADB_API_KEY
        };
        process.env.HYDRADB_GIT_SYNC = 'true';
        process.env.HYDRADB_BASE_URL = hydraUrl;
        process.env.HYDRADB_API_KEY = 'test-hydra-key';
        try {
            await withStubbedPoolQuery(async () => {
                throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
            }, async () => {
                const directRes = await searchBlobs('fallback', 3, 42, { search_type: 'keyword' });
                assert.equal(directRes.length, 1);
                assert.equal(directRes[0].file_path, 'src/fallback.js');

                const mcpRes = await dispatchGitTool('krusch_git_semantic_search', {
                    query: 'fallback',
                    repo: 'preserved-repo',
                    search_type: 'keyword'
                });
                assert.match(mcpRes.content[0].text, /preserved-repo/);
                assert.match(mcpRes.content[0].text, /fallback\.js/);

                await withMockHttpServer(app, async (base) => {
                    const httpRes = await fetch(`${base}/api/search?q=fallback&repo=preserved-repo&type=keyword`);
                    assert.equal(httpRes.status, 200);
                    const rows = await httpRes.json();
                    assert.equal(rows.length, 1);
                    assert.equal(rows[0].file_path, 'src/fallback.js');
                });
            });
            assert.ok(seenHydraBodies.some(b => b.includes('preserved-repo')));
        } finally {
            for (const [k, v] of Object.entries(prevEnv)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });
});

test('Finding 7: krusch_git_read_blob rejects unknown explicit repo while allowing allowlisted monorepo dirs', async () => {
    await withStubbedPoolQuery(async () => ({ rows: [] }), async () => {
        await assert.rejects(
            () => dispatchGitTool('krusch_git_read_blob', {
                repo: 'definitely-unknown-repo-xyz',
                file_path: 'README.md'
            }),
            /Repository 'definitely-unknown-repo-xyz' not found/
        );

        await assert.rejects(
            () => dispatchGitTool('krusch_git_read_blob', {
                repo: 'lib',
                file_path: 'nonexistent-file-for-test-xyz.js'
            }),
            /Blob or file .* not found/
        );
    });
});

test('Finding 8: client/src/App.jsx clears stale search results, resets tree highlight/tab, and tracks symbol/graph errors', () => {
    const appSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'client', 'src', 'App.jsx'), 'utf8');
    assert.match(appSrc, /setSearchResults\(\[\]\);\s*setSymbolResults\(\[\]\);/);
    assert.match(appSrc, /else if \(item\.type === 'blob'\) \{\s*setHighlightLine\(null\);\s*setActiveTab\('code'\);/);
    assert.match(appSrc, /const \[symbolsError, setSymbolsError\] = useState\(null\)/);
    assert.match(appSrc, /const \[graphError, setGraphError\] = useState\(null\)/);
    assert.match(appSrc, /Retry/);
    assert.match(appSrc, /content_source === 'summary'/);
    assert.match(appSrc, /content_drifted/);
    assert.match(appSrc, /api\/blobs\/\$\{encodedBlobId\}\/symbols\$\{qs\}/);
});

test('Finding 9: updateConfig is atomic on rename failure and shutdown enforces a single overall deadline', async () => {
    const origEmbed = config.ai.embedModel;
    const origEnvEmbed = process.env.EMBED_MODEL;
    delete process.env.EMBED_MODEL;
    const origRename = fs.renameSync;
    const configDir = PROJECT_ROOT;
    const beforeTmpFiles = fs.readdirSync(configDir).filter(f => f.startsWith('config.json.') && f.endsWith('.tmp'));

    fs.renameSync = () => {
        throw new Error('EXDEV: simulated rename failure');
    };
    try {
        assert.throws(
            () => updateConfig({ ai: { embedModel: 'should-not-stick-model' } }),
            /EXDEV: simulated rename failure/
        );
        assert.equal(config.ai.embedModel, origEmbed, 'In-memory config must not mutate on failed rename');
        const afterTmpFiles = fs.readdirSync(configDir).filter(f => f.startsWith('config.json.') && f.endsWith('.tmp'));
        assert.deepEqual(afterTmpFiles, beforeTmpFiles, 'Temp file must be unlinked on failed rename');
    } finally {
        fs.renameSync = origRename;
        if (origEnvEmbed !== undefined) process.env.EMBED_MODEL = origEnvEmbed;
    }

    // Verify bounded shutdown timeout logs explicitly and exits with code 1 when pool.end hangs
    const origExit = process.exit;
    const origPoolEnd = pool.end;
    const origError = console.error;
    const logged = [];
    let exitCode = null;
    try {
        process.exit = (code) => { exitCode = code; };
        pool.end = () => new Promise(() => {}); // intentionally hang
        console.error = (...args) => logged.push(args.join(' '));

        await httpShutdown(25);
        assert.equal(exitCode, 1);
        assert.ok(logged.some(m => /Shutdown timed out after 25ms/i.test(m)));

        exitCode = null;
        logged.length = 0;
        await mcpShutdown(25);
        assert.equal(exitCode, 1);
        assert.ok(logged.some(m => /Shutdown timed out after 25ms/i.test(m)));
    } finally {
        process.exit = origExit;
        pool.end = origPoolEnd;
        console.error = origError;
    }
});

test('Round 2 [P0/P1]: client initial repo selection uses selectRepository and unchanged mode/filter clicks are guarded', () => {
    const appSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'client', 'src', 'App.jsx'), 'utf8');
    assert.match(appSrc, /const selectRepository = useCallback\(/);
    assert.match(appSrc, /if \(list\.length > 0\) \{\s*selectRepository\(list\[0\]\);\s*\}/);
    assert.doesNotMatch(appSrc, /setIsLoadingTree\(true\);\s*setActiveRepo\(list\[0\]\);/);
    assert.match(appSrc, /if \(sidebarMode === 'tree'\) return;/);
    assert.match(appSrc, /if \(sidebarMode === 'symbols'\) return;/);
    assert.match(appSrc, /if \(sidebarMode === 'search'\) return;/);
    assert.match(appSrc, /if \(symbolTypeFilter === t\) return;/);
});

test('Round 2 [P1]: exact symbol-free file in repo_files/blobs never falls through to suffix matches', async () => {
    let suffixCalled = false;
    await withStubbedPoolQuery(async (sql, params) => {
        if (/FROM repo_files rf/i.test(sql) && /UNION/i.test(sql)) {
            assert.deepEqual(params.slice(0, 2), ['index.js', 'index.js']);
            return { rows: [{ repository_id: 4, file_path: 'index.js' }] };
        }
        if (/ILIKE '%\/' \|\|/i.test(sql)) {
            suffixCalled = true;
            return { rows: [{ repository_id: 4, file_path: 'pkg/index.js' }] };
        }
        if (/SELECT DISTINCT ON/i.test(sql)) {
            assert.deepEqual(params, [4, 'index.js']);
            return { rows: [] };
        }
        return { rows: [] };
    }, async () => {
        const res = await dispatchGitTool('krusch_git_file_symbols', { file_path: 'index.js' });
        assert.match(res.content[0].text, /No symbols found for index\.js\./);
    });
    assert.equal(suffixCalled, false);
});

test('Round 2 [P1]: alias matching preserves directories and generic SQL admits relative subpaths & dir imports', async () => {
    const aliasGraph = await getSymbolGraph('src/admin/auth.js', 5, {
        queryFn: async (sql) => {
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            if (/SELECT source_path, target_path/i.test(sql)) {
                return {
                    rows: [
                        { source_path: 'src/a.js', target_path: '@/billing/auth.js', relation: 'imports', symbols: ['billAuth'] },
                        { source_path: 'src/b.js', target_path: '~/billing/auth.js', relation: 'imports', symbols: ['billAuth2'] },
                        { source_path: 'src/c.js', target_path: '@/auth.js', relation: 'imports', symbols: ['rootAuth'] },
                        { source_path: 'src/d.js', target_path: '@/admin/auth.js', relation: 'imports', symbols: ['okAlias'] },
                        { source_path: 'src/e.js', target_path: '~/admin/auth', relation: 'imports', symbols: ['okTilde'] },
                        { source_path: 'src/f.js', target_path: '@/src/admin/auth.js', relation: 'imports', symbols: ['okSrcAlias'] }
                    ]
                };
            }
            return { rows: [] };
        }
    });
    assert.deepEqual(
        aliasGraph.dependents.map(d => d.source_path).sort(),
        ['src/d.js', 'src/e.js', 'src/f.js']
    );

    const widgetConfigQueries = [];
    const widgetConfigGraph = await getSymbolGraph('src/widgets/config.js', 5, {
        queryFn: async (sql, params) => {
            widgetConfigQueries.push({ sql, params });
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            if (/SELECT source_path, target_path/i.test(sql)) {
                return {
                    rows: [
                        { source_path: 'src/app.js', target_path: './widgets/config.js', relation: 'imports', symbols: ['cfg'] },
                        { source_path: 'src/other/app.js', target_path: './widgets/config.js', relation: 'imports', symbols: ['wrong'] }
                    ]
                };
            }
            return { rows: [] };
        }
    });
    const wcSql = widgetConfigQueries.find(q => /SELECT source_path, target_path/i.test(q.sql));
    assert.match(wcSql.sql, /target_path LIKE '\.\/%\/%'/i);
    assert.deepEqual(widgetConfigGraph.dependents.map(d => d.source_path), ['src/app.js']);

    const widgetIndexQueries = [];
    const widgetIndexGraph = await getSymbolGraph('src/widgets/index.js', 5, {
        queryFn: async (sql, params) => {
            widgetIndexQueries.push({ sql, params });
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            if (/SELECT source_path, target_path/i.test(sql)) {
                return {
                    rows: [
                        { source_path: 'src/app.js', target_path: './widgets', relation: 'imports', symbols: ['Widget'] },
                        { source_path: 'src/other/app.js', target_path: './widgets', relation: 'imports', symbols: ['wrongWidget'] }
                    ]
                };
            }
            return { rows: [] };
        }
    });
    const wiSql = widgetIndexQueries.find(q => /SELECT source_path, target_path/i.test(q.sql));
    assert.match(wiSql.sql, /target_path ILIKE '%\/' \|\| \$10/i);
    assert.equal(wiSql.params[9], 'widgets');
    assert.deepEqual(widgetIndexGraph.dependents.map(d => d.source_path), ['src/app.js']);
});

test('Round 2 [P1]: truncated pointer reads (>10MB) fail closed under verifyHash and mark contentUnverified', async () => {
    const oversized = Buffer.alloc(MAX_BLOB_READ_BYTES + 64, 0x61);
    const fakeSha = hashContent(Buffer.from('original-indexed-content'));
    const tmp = makeTempProjectFile('src/huge.js', oversized);

    try {
        const blob = {
            id: fakeSha,
            repository_id: 99,
            project: tmp.tempRepoName,
            file_name: 'huge.js',
            file_path: 'src/huge.js',
            storage_mode: 'pointer',
            size: oversized.length
        };

        const verifiedMeta = await resolveBlobContentWithMeta(blob, { verifyHash: true });
        assert.equal(verifiedMeta.buffer, null);
        assert.equal(verifiedMeta.contentDrifted, false);
        assert.equal(verifiedMeta.contentUnverified, true);

        const verifiedBuf = await resolveBlobContent(blob, { verifyHash: true });
        assert.equal(verifiedBuf, null);

        const nonVerifyingMeta = await resolveBlobContentWithMeta(blob);
        assert.equal(nonVerifyingMeta.buffer.length, MAX_BLOB_READ_BYTES);
        assert.equal(nonVerifyingMeta.contentDrifted, false);
        assert.equal(nonVerifyingMeta.contentUnverified, true);

        const snippet = await resolveSymbolSnippet({
            blob_id: fakeSha,
            repository_id: 99,
            project: tmp.tempRepoName,
            file_path: 'src/huge.js',
            start_line: 1,
            end_line: 1,
            signature: 'function hugeFn()',
            content: '[POINTER_TOKENS]\nhugeFn'
        });
        assert.equal(snippet, 'function hugeFn()');
    } finally {
        tmp.cleanup();
    }
});

test('Round 2 [P1]: HydraDB symbol failover works without ReferenceError and search failover honors mode', async () => {
    await withMockHttpServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({
                success: true,
                data: {
                    chunks: [
                        {
                            id: 'chk-hit',
                            source_id: 'demo-repo::src/auth.js',
                            title: 'demo-repo/src/auth.js',
                            score: 0.92,
                            text: 'export function verifyToken() {}',
                            metadata: { repo: 'demo-repo', file_path: 'src/auth.js', blob_id: 'hit1' }
                        },
                        {
                            id: 'chk-miss',
                            source_id: 'demo-repo::src/invoice.js',
                            title: 'demo-repo/src/invoice.js',
                            score: 0.71,
                            text: 'export function calcTax() {}',
                            metadata: { repo: 'demo-repo', file_path: 'src/invoice.js', blob_id: 'miss1' }
                        }
                    ],
                    graph_context: { query_paths: [], chunk_relations: [] }
                }
            }));
        });
    }, async (hydraUrl) => {
        const prevEnv = {
            HYDRADB_GIT_SYNC: process.env.HYDRADB_GIT_SYNC,
            HYDRADB_BASE_URL: process.env.HYDRADB_BASE_URL,
            HYDRADB_API_KEY: process.env.HYDRADB_API_KEY
        };
        process.env.HYDRADB_GIT_SYNC = 'true';
        process.env.HYDRADB_BASE_URL = hydraUrl;
        process.env.HYDRADB_API_KEY = 'test-hydra-key';
        try {
            await withStubbedPoolQuery(async () => {
                throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
            }, async () => {
                // Symbol search failover must not throw ReferenceError and must note symbol_type limitation
                const symRes = await dispatchGitTool('krusch_git_search_symbols', {
                    query: 'verifyToken',
                    repo: 'demo-repo',
                    symbol_type: 'function'
                });
                assert.equal(symRes.isError, undefined);
                assert.match(symRes.content[0].text, /SYMBOL Search Results \(HydraDB file fallback\)/);
                assert.match(symRes.content[0].text, /cannot filter by symbol_type 'function'/);

                // Keyword failover filters out rows missing query tokens
                const kwDirect = await searchBlobs('verifyToken', 5, 1, { search_type: 'keyword' });
                assert.deepEqual(kwDirect.map(r => r.file_path), ['src/auth.js']);

                const kwMcp = await dispatchGitTool('krusch_git_semantic_search', {
                    query: 'verifyToken',
                    repo: 'demo-repo',
                    search_type: 'keyword'
                });
                assert.match(kwMcp.content[0].text, /src\/auth\.js/);
                assert.doesNotMatch(kwMcp.content[0].text, /src\/invoice\.js/);
                assert.match(kwMcp.content[0].text, /HydraDB fallback — keyword requested/);

                // Semantic failover labels fallback honestly
                const semMcp = await dispatchGitTool('krusch_git_semantic_search', {
                    query: 'authentication flow',
                    repo: 'demo-repo',
                    search_type: 'semantic'
                });
                assert.match(semMcp.content[0].text, /HydraDB fallback — semantic requested/);

                await withMockHttpServer(app, async (base) => {
                    const httpRes = await fetch(`${base}/api/search?q=verifyToken&repo=demo-repo&type=keyword`);
                    assert.equal(httpRes.status, 200);
                    const rows = await httpRes.json();
                    assert.deepEqual(rows.map(r => r.file_path), ['src/auth.js']);
                });
            });
        } finally {
            for (const [k, v] of Object.entries(prevEnv)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });
});

test('Round 2 [P1]: nonexistent numeric repository_id is rejected even when HydraDB failover is enabled', async () => {
    const prevSync = process.env.HYDRADB_GIT_SYNC;
    process.env.HYDRADB_GIT_SYNC = 'true';
    try {
        await withStubbedPoolQuery(async (sql) => {
            if (/SELECT id FROM repositories WHERE id = \$1/i.test(sql)) {
                return { rows: [] };
            }
            return { rows: [] };
        }, async () => {
            await assert.rejects(
                () => dispatchGitTool('krusch_git_read_blob', { repository_id: 99999, file_path: 'README.md' }),
                /Repository '99999' not found/
            );
            await assert.rejects(
                () => dispatchGitTool('krusch_git_semantic_search', { repository_id: 99999, query: 'auth', search_type: 'keyword' }),
                /Repository '99999' not found/
            );
            await assert.rejects(
                () => dispatchGitTool('krusch_git_search_symbols', { repository_id: 99999, query: 'auth' }),
                /Repository '99999' not found/
            );
            await assert.rejects(
                () => dispatchGitTool('krusch_git_file_symbols', { repository_id: 99999, file_path: 'index.js' }),
                /Repository '99999' not found/
            );
            await assert.rejects(
                () => dispatchGitTool('krusch_git_dependency_graph', { repository_id: 99999, file_path: 'src/auth.js' }),
                /Repository '99999' not found/
            );
        });
    } finally {
        if (prevSync === undefined) delete process.env.HYDRADB_GIT_SYNC;
        else process.env.HYDRADB_GIT_SYNC = prevSync;
    }
});

test('Round 3 [P1]: alias suffix checks never match root or unrelated directories', async () => {
    const rootAuthGraph = await getSymbolGraph('auth.js', 5, {
        queryFn: async (sql) => {
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            if (/SELECT source_path, target_path/i.test(sql)) {
                return {
                    rows: [
                        { source_path: 'src/a.js', target_path: '@/billing/auth.js', relation: 'imports', symbols: ['billAuth'] },
                        { source_path: 'src/b.js', target_path: '~/billing/auth', relation: 'imports', symbols: ['billAuth2'] },
                        { source_path: 'src/c.js', target_path: '@/auth.js', relation: 'imports', symbols: ['rootAlias'] },
                        { source_path: 'src/d.js', target_path: '~/auth', relation: 'imports', symbols: ['rootTilde'] }
                    ]
                };
            }
            return { rows: [] };
        }
    });
    assert.deepEqual(
        rootAuthGraph.dependents.map(d => d.source_path).sort(),
        ['src/c.js', 'src/d.js']
    );

    const adminAuthGraph = await getSymbolGraph('src/admin/auth.js', 5, {
        queryFn: async (sql) => {
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            if (/SELECT source_path, target_path/i.test(sql)) {
                return {
                    rows: [
                        { source_path: 'src/a.js', target_path: '@/billing/auth.js', relation: 'imports', symbols: ['billAuth'] },
                        { source_path: 'src/b.js', target_path: '~/billing/auth', relation: 'imports', symbols: ['billAuth2'] },
                        { source_path: 'src/c.js', target_path: '@/admin/auth.js', relation: 'imports', symbols: ['okAlias'] }
                    ]
                };
            }
            return { rows: [] };
        }
    });
    assert.deepEqual(adminAuthGraph.dependents.map(d => d.source_path), ['src/c.js']);
});

test('Round 3 [P1]: generic-basename SQL admits src-relative aliases and multi-level ancestor index imports', async () => {
    const wcQueries = [];
    const wcGraph = await getSymbolGraph('src/widgets/config.js', 5, {
        queryFn: async (sql, params) => {
            wcQueries.push({ sql, params });
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            if (/SELECT source_path, target_path/i.test(sql)) {
                return {
                    rows: [
                        { source_path: 'src/pages/home.js', target_path: '@/widgets/config', relation: 'imports', symbols: ['cfg'] },
                        { source_path: 'src/pages/about.js', target_path: '~/widgets/config.js', relation: 'imports', symbols: ['cfg2'] },
                        { source_path: 'src/pages/bad.js', target_path: '@/other/config', relation: 'imports', symbols: ['badCfg'] }
                    ]
                };
            }
            return { rows: [] };
        }
    });
    const wcSql = wcQueries.find(q => /SELECT source_path, target_path/i.test(q.sql));
    assert.match(wcSql.sql, /target_path = ANY\(\$10\)/);
    assert.deepEqual(
        [...wcSql.params[9]].sort(),
        ['@/widgets/config', '@/widgets/config.js', '~/widgets/config', '~/widgets/config.js']
    );
    assert.deepEqual(
        wcGraph.dependents.map(d => d.source_path).sort(),
        ['src/pages/about.js', 'src/pages/home.js']
    );

    const wiQueries = [];
    const wiGraph = await getSymbolGraph('src/widgets/index.js', 5, {
        queryFn: async (sql, params) => {
            wiQueries.push({ sql, params });
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            if (/SELECT source_path, target_path/i.test(sql)) {
                return {
                    rows: [
                        { source_path: 'src/widgets/a/b/c.js', target_path: '../..', relation: 'imports', symbols: ['Widget'] },
                        { source_path: 'src/pages/home.js', target_path: '@/widgets', relation: 'imports', symbols: ['Widget2'] },
                        { source_path: 'src/widgets/a/b/bad.js', target_path: '../foo', relation: 'imports', symbols: ['Wrong'] }
                    ]
                };
            }
            return { rows: [] };
        }
    });
    const wiSql = wiQueries.find(q => /SELECT source_path, target_path/i.test(q.sql));
    assert.equal(wiSql.params[9], 'widgets');
    assert.match(wiSql.sql, /target_path = ANY\(\$11\)/);
    assert.ok(wiSql.params[10].includes('@/widgets'));
    assert.ok(wiSql.params[10].includes('~/widgets/'));

    const subRegexMatch = wiSql.sql.match(/target_path ~ '([^']+)'/);
    assert.ok(subRegexMatch, 'Expected PG regex for ancestor index imports');
    const ancestorRe = new RegExp(subRegexMatch[1].replace(/\\\\/g, '\\'));
    for (const valid of ['..', '../', '../..', '../../', '../../..', '../../../']) {
        assert.equal(ancestorRe.test(valid), true, `Expected regex to match ${valid}`);
    }
    for (const invalid of ['../foo', '../../foo', '...', '..foo', '.', './']) {
        assert.equal(ancestorRe.test(invalid), false, `Expected regex NOT to match ${invalid}`);
    }
    assert.deepEqual(
        wiGraph.dependents.map(d => d.source_path).sort(),
        ['src/pages/home.js', 'src/widgets/a/b/c.js']
    );

    const rootQueries = [];
    await getSymbolGraph('index.js', 5, {
        queryFn: async (sql, params) => {
            rootQueries.push({ sql, params });
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            return { rows: [] };
        }
    });
    const rootSql = rootQueries.find(q => /SELECT source_path, target_path/i.test(q.sql));
    assert.ok(rootSql.sql.includes("target_path ~ '^(\\.\\./)*\\.\\./?$'"));
});

test('Round 3 [P1]: numeric repository_id graph failover works during PG outage', async () => {
    const seenCollections = [];
    await withMockHttpServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            seenCollections.push(body.collection);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({
                success: true,
                data: {
                    chunks: [{
                        id: '42::src/auth.js',
                        source_id: '42::src/auth.js',
                        title: '42/src/auth.js',
                        score: 0.95,
                        text: 'export function verifyToken() {}',
                        metadata: {
                            repo: '42',
                            file_path: 'src/auth.js',
                            symbols_json: JSON.stringify([{
                                symbol_name: 'verifyToken',
                                symbol_type: 'function',
                                start_line: 1,
                                end_line: 1
                            }])
                        }
                    }],
                    graph_context: { query_paths: [], chunk_relations: [] }
                }
            }));
        });
    }, async (hydraUrl) => {
        const prevEnv = {
            HYDRADB_GIT_SYNC: process.env.HYDRADB_GIT_SYNC,
            HYDRADB_BASE_URL: process.env.HYDRADB_BASE_URL,
            HYDRADB_API_KEY: process.env.HYDRADB_API_KEY
        };
        process.env.HYDRADB_GIT_SYNC = 'true';
        process.env.HYDRADB_BASE_URL = hydraUrl;
        process.env.HYDRADB_API_KEY = 'test-hydra-key';
        try {
            await withStubbedPoolQuery(async () => {
                throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
            }, async () => {
                const res = await dispatchGitTool('krusch_git_dependency_graph', {
                    repository_id: 42,
                    file_path: 'src/auth.js'
                });
                assert.equal(res.isError, undefined);
                assert.match(res.content[0].text, /Dependency Graph for src\/auth\.js/);
                assert.match(res.content[0].text, /verifyToken/);
            });
            assert.ok(seenCollections.includes('42'), `Expected collection '42', got ${JSON.stringify(seenCollections)}`);
        } finally {
            for (const [k, v] of Object.entries(prevEnv)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });
});

test('Round 3 [P1]: hybrid searchBlobs failover preserves requestedSearchType when embeddings fail', async () => {
    await withMockHttpServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({
                success: true,
                data: {
                    chunks: [{
                        id: 'chk-sem',
                        source_id: 'demo-repo::src/session.js',
                        title: 'demo-repo/src/session.js',
                        score: 0.89,
                        text: 'export function rotateCookie() {}',
                        metadata: { repo: 'demo-repo', file_path: 'src/session.js', blob_id: 'sem1' }
                    }],
                    graph_context: { query_paths: [], chunk_relations: [] }
                }
            }));
        });
    }, async (hydraUrl) => {
        const prevEnv = {
            HYDRADB_GIT_SYNC: process.env.HYDRADB_GIT_SYNC,
            HYDRADB_BASE_URL: process.env.HYDRADB_BASE_URL,
            HYDRADB_API_KEY: process.env.HYDRADB_API_KEY
        };
        process.env.HYDRADB_GIT_SYNC = 'true';
        process.env.HYDRADB_BASE_URL = hydraUrl;
        process.env.HYDRADB_API_KEY = 'test-hydra-key';
        try {
            // Case A: getRepoSnapshotState catch block
            await withStubbedPoolQuery(async () => {
                throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
            }, async () => {
                const hybridRes = await searchBlobs('authentication flow', 5, 1, {
                    search_type: 'hybrid',
                    vector: null,
                    embeddingAttempted: true
                });
                assert.equal(hybridRes.length, 1);
                assert.equal(hybridRes[0].file_path, 'src/session.js');

                const kwRes = await searchBlobs('authentication flow', 5, 1, {
                    search_type: 'keyword'
                });
                assert.equal(kwRes.length, 0);
            });

            // Case B: keyword SQL catch block after embedding downgrade in hybrid mode
            await withStubbedPoolQuery(async (sql) => {
                if (/has_snapshots/i.test(sql)) {
                    return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
                }
                throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
            }, async () => {
                const hybridDowngradedRes = await searchBlobs('authentication flow', 5, 1, {
                    search_type: 'hybrid',
                    vector: null,
                    embeddingAttempted: true
                });
                assert.equal(hybridDowngradedRes.length, 1);
                assert.equal(hybridDowngradedRes[0].file_path, 'src/session.js');
            });
        } finally {
            for (const [k, v] of Object.entries(prevEnv)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });
});

test('Round 3 [P1]: filterHydraRowsForSearchType preserves Unicode terms and token boundaries', () => {
    const rows = [
        { file_path: 'src/auth.js', file_name: 'auth.js', summary: 'export function auth() {}' },
        { file_path: 'src/user-auth.js', file_name: 'user-auth.js', summary: '处理用户登录 auth' },
        { file_path: 'src/cafeteria.js', file_name: 'cafeteria.js', summary: 'lunch menu' },
        { file_path: 'src/caféteria.js', file_name: 'caféteria.js', summary: 'accented false positive' },
        { file_path: 'src/café.js', file_name: 'café.js', summary: 'espresso bar' }
    ];

    // CJK + ASCII: must NOT match src/auth.js lacking 用户
    assert.deepEqual(
        filterHydraRowsForSearchType(rows, '用户 auth', 'keyword').map(r => r.file_path),
        ['src/user-auth.js']
    );

    // Accented token boundary: café must NOT match cafeteria.js or caféteria.js
    assert.deepEqual(
        filterHydraRowsForSearchType(rows, 'café', 'keyword').map(r => r.file_path),
        ['src/café.js']
    );

    // NFD decomposed café matches NFC src/café.js
    assert.deepEqual(
        filterHydraRowsForSearchType(rows, 'cafe\u0301', 'keyword').map(r => r.file_path),
        ['src/café.js']
    );

    // Hybrid mode passes through unfiltered
    assert.equal(filterHydraRowsForSearchType(rows, '用户 auth', 'hybrid').length, rows.length);
});

test('Round 4 [P0]: numeric-string repo name never queries PG repository_id after transient outage', async () => {
    const pgQueries = [];
    const seenCollections = [];
    await withMockHttpServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            seenCollections.push(body.collection);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({
                success: true,
                data: {
                    chunks: [{
                        id: '42::src/auth.js',
                        source_id: '42::src/auth.js',
                        title: '42/src/auth.js',
                        score: 0.95,
                        text: 'export function namedRepoFortyTwo() {}',
                        metadata: {
                            repo: '42',
                            file_path: 'src/auth.js',
                            symbols_json: JSON.stringify([{
                                symbol_name: 'namedRepoFortyTwo',
                                symbol_type: 'function',
                                start_line: 1,
                                end_line: 1
                            }])
                        }
                    }],
                    graph_context: { query_paths: [], chunk_relations: [] }
                }
            }));
        });
    }, async (hydraUrl) => {
        const prevEnv = {
            HYDRADB_GIT_SYNC: process.env.HYDRADB_GIT_SYNC,
            HYDRADB_BASE_URL: process.env.HYDRADB_BASE_URL,
            HYDRADB_API_KEY: process.env.HYDRADB_API_KEY
        };
        process.env.HYDRADB_GIT_SYNC = 'true';
        process.env.HYDRADB_BASE_URL = hydraUrl;
        process.env.HYDRADB_API_KEY = 'test-hydra-key';
        try {
            let lookupFailedOnce = false;
            await withStubbedPoolQuery(async (sql, params) => {
                pgQueries.push({ sql, params });
                if (!lookupFailedOnce && /SELECT id FROM repositories WHERE name = \$1/i.test(sql)) {
                    lookupFailedOnce = true;
                    throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
                }
                // Simulate PG recovering immediately with a DIFFERENT repo at id=42
                if (/has_snapshots/i.test(sql)) {
                    return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
                }
                return {
                    rows: [{
                        symbol_name: 'WRONG_REPO_ID_42',
                        symbol_type: 'function',
                        start_line: 1,
                        end_line: 1
                    }]
                };
            }, async () => {
                const res = await dispatchGitTool('krusch_git_dependency_graph', {
                    repo: '42',
                    file_path: 'src/auth.js'
                });
                assert.equal(res.isError, undefined);
                assert.match(res.content[0].text, /namedRepoFortyTwo/);
                assert.doesNotMatch(res.content[0].text, /WRONG_REPO_ID_42/);
            });
            assert.equal(pgQueries.length, 1, 'Expected only the initial failed name lookup, zero post-outage PG queries');
            assert.deepEqual(seenCollections, ['42']);
        } finally {
            for (const [k, v] of Object.entries(prevEnv)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
    });

    // Without HydraDB enabled, PG outage must still rethrow (returned as isError)
    const prevSync = process.env.HYDRADB_GIT_SYNC;
    delete process.env.HYDRADB_GIT_SYNC;
    try {
        const res = await withStubbedPoolQuery(async () => {
            throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
        }, async () => {
            return dispatchGitTool('krusch_git_dependency_graph', {
                repo: '42',
                file_path: 'src/auth.js'
            });
        });
        assert.equal(res.isError, true);
    } finally {
        if (prevSync !== undefined) process.env.HYDRADB_GIT_SYNC = prevSync;
    }
});

test('Round 4 [P1]: nested monorepo src/ aliases match within package and reject cross-package imports', async () => {
    const cfgGraph = await getSymbolGraph('packages/web/src/config.js', 5, {
        queryFn: async (sql) => {
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            if (/SELECT source_path, target_path/i.test(sql)) {
                return {
                    rows: [
                        { source_path: 'packages/web/src/app.js', target_path: '@/config', relation: 'imports', symbols: ['cfg'] },
                        { source_path: 'packages/other/src/app.js', target_path: '@/config', relation: 'imports', symbols: ['wrongCfg'] }
                    ]
                };
            }
            return { rows: [] };
        }
    });
    assert.deepEqual(cfgGraph.dependents.map(d => d.source_path), ['packages/web/src/app.js']);

    const widgetsIndexGraph = await getSymbolGraph('packages/web/src/widgets/index.js', 5, {
        queryFn: async (sql) => {
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            if (/SELECT source_path, target_path/i.test(sql)) {
                return {
                    rows: [
                        { source_path: 'packages/web/src/app.js', target_path: '~/widgets', relation: 'imports', symbols: ['Widgets'] },
                        { source_path: 'packages/other/src/app.js', target_path: '~/widgets', relation: 'imports', symbols: ['wrongWidgets'] }
                    ]
                };
            }
            return { rows: [] };
        }
    });
    assert.deepEqual(widgetsIndexGraph.dependents.map(d => d.source_path), ['packages/web/src/app.js']);

    const srcIndexGraph = await getSymbolGraph('packages/web/src/index.js', 5, {
        queryFn: async (sql) => {
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            if (/SELECT source_path, target_path/i.test(sql)) {
                return {
                    rows: [
                        { source_path: 'packages/web/src/app.js', target_path: '@/', relation: 'imports', symbols: ['Root'] },
                        { source_path: 'packages/other/src/app.js', target_path: '@/', relation: 'imports', symbols: ['wrongRoot'] }
                    ]
                };
            }
            return { rows: [] };
        }
    });
    assert.deepEqual(srcIndexGraph.dependents.map(d => d.source_path), ['packages/web/src/app.js']);

    const rootAuthGraph = await getSymbolGraph('auth.js', 5, {
        queryFn: async (sql) => {
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            if (/SELECT source_path, target_path/i.test(sql)) {
                return {
                    rows: [
                        { source_path: 'packages/web/src/app.js', target_path: '@/billing/auth.js', relation: 'imports', symbols: ['wrongAuth'] }
                    ]
                };
            }
            return { rows: [] };
        }
    });
    assert.deepEqual(rootAuthGraph.dependents, []);
});

test('Round 4 [P1]: filterHydraRowsForSearchType enforces Latin boundaries in mixed-script terms and handles operator queries', () => {
    const rows = [
        { file_path: 'a.js', file_name: 'a.js', summary: '用户café' },
        { file_path: 'b.js', file_name: 'b.js', summary: '用户caféteria' },
        { file_path: 'c.js', file_name: 'c.js', summary: '处理登录API' },
        { file_path: 'd.js', file_name: 'd.js', summary: '登录APIClient' },
        { file_path: 'e.js', file_name: 'e.js', summary: 'x->y' },
        { file_path: 'f.js', file_name: 'f.js', summary: 'a - b' }
    ];

    assert.deepEqual(
        filterHydraRowsForSearchType(rows, '用户café', 'keyword').map(r => r.file_path),
        ['a.js']
    );
    assert.deepEqual(
        filterHydraRowsForSearchType(rows, '用户cafe\u0301', 'keyword').map(r => r.file_path),
        ['a.js']
    );
    assert.deepEqual(
        filterHydraRowsForSearchType(rows, '登录API', 'keyword').map(r => r.file_path),
        ['c.js']
    );
    assert.deepEqual(
        filterHydraRowsForSearchType(rows, '->', 'keyword').map(r => r.file_path),
        ['e.js']
    );
});

test('Round 5 [P1]: nested src/ aliases resolve against the package-local last src/ ancestor', async () => {
    const cfgQueries = [];
    const cfgRows = [
        { source_path: 'services/src/Web/ClientApp/src/app.ts', target_path: '@/config', relation: 'imports', symbols: ['cfg'] },
        { source_path: 'services/src/Web/OtherApp/src/app.ts', target_path: '@/config', relation: 'imports', symbols: ['siblingCfg'] },
        { source_path: 'services/src/app.ts', target_path: '@/config', relation: 'imports', symbols: ['outerCfg'] },
        { source_path: 'services/src/app.ts', target_path: '@/Web/ClientApp/src/config', relation: 'imports', symbols: ['outerExplicitCfg'] }
    ];
    const cfgGraph = await getSymbolGraph('services/src/Web/ClientApp/src/config.ts', 5, {
        queryFn: async (sql, params) => {
            cfgQueries.push({ sql, params });
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            if (/SELECT source_path, target_path/i.test(sql)) {
                const aliasCandidates = params[9] || [];
                return { rows: cfgRows.filter(r => aliasCandidates.includes(r.target_path)) };
            }
            return { rows: [] };
        }
    });
    const cfgDepSql = cfgQueries.find(q => /SELECT source_path, target_path/i.test(q.sql));
    assert.ok(cfgDepSql);
    assert.deepEqual(
        [...cfgDepSql.params[9]].sort(),
        [
            '@/Web/ClientApp/src/config',
            '@/Web/ClientApp/src/config.ts',
            '@/config',
            '@/config.ts',
            '~/Web/ClientApp/src/config',
            '~/Web/ClientApp/src/config.ts',
            '~/config',
            '~/config.ts'
        ]
    );
    assert.deepEqual(
        cfgGraph.dependents.map(d => d.source_path).sort(),
        ['services/src/Web/ClientApp/src/app.ts', 'services/src/app.ts']
    );
    assert.deepEqual(
        cfgGraph.dependents.find(d => d.source_path === 'services/src/app.ts').symbols,
        ['outerExplicitCfg']
    );

    const widgetQueries = [];
    const widgetRows = [
        { source_path: 'services/src/Web/ClientApp/src/app.ts', target_path: '~/widgets', relation: 'imports', symbols: ['Widgets'] },
        { source_path: 'services/src/Web/OtherApp/src/app.ts', target_path: '~/widgets', relation: 'imports', symbols: ['siblingWidgets'] },
        { source_path: 'services/src/app.ts', target_path: '@/Web/ClientApp/src/widgets', relation: 'imports', symbols: ['outerWidgets'] }
    ];
    const widgetsGraph = await getSymbolGraph('services/src/Web/ClientApp/src/widgets/index.ts', 5, {
        queryFn: async (sql, params) => {
            widgetQueries.push({ sql, params });
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            if (/SELECT source_path, target_path/i.test(sql)) {
                const aliasCandidates = params[10] || [];
                return { rows: widgetRows.filter(r => aliasCandidates.includes(r.target_path)) };
            }
            return { rows: [] };
        }
    });
    const widgetDepSql = widgetQueries.find(q => /SELECT source_path, target_path/i.test(q.sql));
    assert.ok(widgetDepSql);
    assert.ok(widgetDepSql.params[10].includes('~/widgets'));
    assert.ok(widgetDepSql.params[10].includes('@/widgets/index.ts'));
    assert.ok(widgetDepSql.params[10].includes('@/Web/ClientApp/src/widgets'));
    assert.ok(widgetDepSql.params[10].includes('@/Web/ClientApp/src/widgets/index.ts'));
    assert.deepEqual(
        widgetsGraph.dependents.map(d => d.source_path).sort(),
        ['services/src/Web/ClientApp/src/app.ts', 'services/src/app.ts']
    );

    const rootIndexRows = [
        { source_path: 'services/src/Web/ClientApp/src/app.ts', target_path: '@/', relation: 'imports', symbols: ['Root'] },
        { source_path: 'services/src/Web/OtherApp/src/app.ts', target_path: '@/', relation: 'imports', symbols: ['siblingRoot'] }
    ];
    const rootIndexGraph = await getSymbolGraph('services/src/Web/ClientApp/src/index.ts', 5, {
        queryFn: async (sql, params) => {
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            if (/SELECT source_path, target_path/i.test(sql)) {
                const aliasCandidates = params[10] || [];
                return { rows: rootIndexRows.filter(r => aliasCandidates.includes(r.target_path)) };
            }
            return { rows: [] };
        }
    });
    assert.deepEqual(
        rootIndexGraph.dependents.map(d => d.source_path),
        ['services/src/Web/ClientApp/src/app.ts']
    );
});

test('Round 6 [P1]: multi-segment @/ aliases with src/ roots do not fall back to suffix matching across sibling packages', async () => {
    const queries = [];
    const rows = [
        { source_path: 'services/src/Web/OtherApp/src/app.ts', target_path: '@/widgets/config', relation: 'imports', symbols: ['siblingWidgetsCfg'] },
        { source_path: 'services/src/Web/ClientApp/src/app.ts', target_path: '@/widgets/config', relation: 'imports', symbols: ['localWidgetsCfg'] },
        { source_path: 'services/src/app.ts', target_path: '@/Web/ClientApp/src/widgets/config', relation: 'imports', symbols: ['outerWidgetsCfg'] }
    ];
    const graph = await getSymbolGraph('services/src/Web/ClientApp/src/widgets/config.ts', 5, {
        queryFn: async (sql, params) => {
            queries.push({ sql, params });
            if (/has_snapshots/i.test(sql)) return { rows: [{ active_snapshot_id: null, has_snapshots: false }] };
            if (/SELECT source_path, target_path/i.test(sql)) {
                const aliasCandidates = params[9] || [];
                return { rows: rows.filter(r => aliasCandidates.includes(r.target_path)) };
            }
            return { rows: [] };
        }
    });
    const depSql = queries.find(q => /SELECT source_path, target_path/i.test(q.sql));
    assert.ok(depSql);
    assert.ok(depSql.params[9].includes('@/widgets/config'));
    assert.ok(depSql.params[9].includes('@/Web/ClientApp/src/widgets/config'));
    assert.deepEqual(
        graph.dependents.map(d => d.source_path).sort(),
        ['services/src/Web/ClientApp/src/app.ts', 'services/src/app.ts']
    );
    assert.deepEqual(
        graph.dependents.find(d => d.source_path === 'services/src/Web/ClientApp/src/app.ts').symbols,
        ['localWidgetsCfg']
    );
    assert.deepEqual(
        graph.dependents.find(d => d.source_path === 'services/src/app.ts').symbols,
        ['outerWidgetsCfg']
    );
});

test('Round 5 [P1]: filterHydraRowsForSearchType matches Japanese Katakana prolonged sound mark substrings while preserving Latin boundaries', () => {
    const rows = [
        { file_path: 'jp-user.js', file_name: 'jp-user.js', summary: 'ユーザー登録処理' },
        { file_path: 'jp-user-short.js', file_name: 'jp-user-short.js', summary: 'ユーザ登録処理' },
        { file_path: 'jp-server.js', file_name: 'jp-server.js', summary: 'サーバー設定' },
        { file_path: 'jp-api-exact.js', file_name: 'jp-api-exact.js', summary: 'ユーザーAPI' },
        { file_path: 'jp-api-long.js', file_name: 'jp-api-long.js', summary: 'ユーザーAPIClient' },
        { file_path: 'zh-cafe.js', file_name: 'zh-cafe.js', summary: '用户café' },
        { file_path: 'zh-cafeteria.js', file_name: 'zh-cafeteria.js', summary: '用户caféteria' },
        { file_path: 'zh-api-exact.js', file_name: 'zh-api-exact.js', summary: '登录API' },
        { file_path: 'zh-api-long.js', file_name: 'zh-api-long.js', summary: '登录APIClient' }
    ];

    assert.deepEqual(
        filterHydraRowsForSearchType(rows, 'ユーザー', 'keyword').map(r => r.file_path).sort(),
        ['jp-api-exact.js', 'jp-api-long.js', 'jp-user.js']
    );
    assert.deepEqual(
        filterHydraRowsForSearchType(rows, 'サーバー', 'keyword').map(r => r.file_path),
        ['jp-server.js']
    );
    assert.deepEqual(
        filterHydraRowsForSearchType(rows, 'ユーザーAPI', 'keyword').map(r => r.file_path),
        ['jp-api-exact.js']
    );
    assert.deepEqual(
        filterHydraRowsForSearchType(rows, '用户café', 'keyword').map(r => r.file_path),
        ['zh-cafe.js']
    );
    assert.deepEqual(
        filterHydraRowsForSearchType(rows, '登录API', 'keyword').map(r => r.file_path),
        ['zh-api-exact.js']
    );
});

test('CI regression: read_blob rejects path traversal before repo lookup even on unseeded DB', async () => {
    await assert.rejects(
        () => dispatchGitTool('krusch_git_read_blob', {
            repo: 'unseeded-ci-repo-xyz',
            file_path: '../krusch-context-mcp/package.json'
        }),
        /escapes repository root/
    );

    await assert.rejects(
        () => dispatchGitTool('krusch_git_read_blob', {
            repo: 'unseeded-ci-repo-xyz',
            file_path: '..\\secret.txt'
        }),
        /escapes repository root/
    );
});

after(async () => {
    await pool.end();
});
