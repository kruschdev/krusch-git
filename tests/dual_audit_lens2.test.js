import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { hashContent } from '../lib/hash.js';
import {
    normalizeRepoCollection,
    resolveImportTargetDocId,
    syncFileAstToHydraDb,
    searchHydraCodeBlobs,
    getHydraSymbolGraph,
    createStandaloneHydraFallbackClient
} from '../lib/hydradb-bridge.js';
import {
    EMBEDDING_DIM,
    getChunkedCentroidEmbedding,
    getEmbeddingsBatch
} from '../lib/embedding.js';
import {
    BRIDGE_NEIGHBORS_SQL,
    LEGACY_BRIDGE_NEIGHBORS_SQL,
    expandCodeGraphBridges
} from '../lib/graph-bridge.js';
import { PriorityQueue } from '../lib/llm-queue.js';
import {
    extractCombinedEsImports,
    initKruschGitTreeSitter
} from '../lib/treesitter-chunker.js';
import {
    resolveTagHost,
    resolveSystemOneConfig,
    resolveSecondChairConfig,
    verifyTagCandidateWithSystemOne,
    verifyTagCandidateWithSecondChair,
    generateVerifiedTags
} from '../config/ollama.js';
import { createMockDbPool } from '../db/db-mock.js';
import { createBackendSelector } from '../db/pool.js';
import { gcUnreferencedObjects, deleteRepositorySafely } from '../db/repository-service.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function makeUnitVec(seed = 1) {
    const vec = new Array(EMBEDDING_DIM).fill(0);
    vec[seed % EMBEDDING_DIM] = 1;
    return vec;
}

function jsonResponse(payload, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() {
            return payload;
        },
        async text() {
            return JSON.stringify(payload);
        }
    };
}

function startHttpServer(handler) {
    return new Promise((resolve) => {
        const server = http.createServer(handler);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({
                baseUrl: `http://127.0.0.1:${addr.port}`,
                close: () => new Promise((r) => server.close(r))
            });
        });
    });
}

test('L2-01: migration 004 snapshot-replay safety, symbol-preserving edge dedup, and migrate.js session reset', () => {
    const migSql = fs.readFileSync(path.join(ROOT_DIR, 'db/migrations/004_harden_and_optimize.sql'), 'utf8');
    assert.match(migSql, /to_regclass\('public\.repo_snapshots'\)/);
    assert.match(migSql, /NOT EXISTS\s*\(\s*SELECT 1[\s\S]*FROM public\.repo_snapshots rs/i);
    assert.equal((migSql.match(/b\.id DESC|id DESC/g) || []).length >= 4, true);
    assert.match(migSql, /MAX\(id\)\s+AS\s+keep_id/i);
    assert.match(migSql, /unnest\(e\.symbols\)/i);
    assert.match(migSql, /UPDATE code_symbol_edges target/i);

    const migrateSrc = fs.readFileSync(path.join(ROOT_DIR, 'db/migrate.js'), 'utf8');
    assert.match(migrateSrc, /RESET max_parallel_maintenance_workers/);
    assert.match(migrateSrc, /RESET max_parallel_workers_per_gather/);
    assert.match(migrateSrc, /RESET maintenance_work_mem/);
    assert.match(migrateSrc, /client\.release\(resetErr/);
});

test('L2-02: HydraDB collection collision resistance, foreign-repo filtering, malformed JSON, unacked ingest, and extensionless/dir-index imports', async () => {
    assert.equal(normalizeRepoCollection('krusch-git'), 'krusch-git');
    assert.equal(normalizeRepoCollection('a_b'), 'a_b');
    const normSpace = normalizeRepoCollection('a b');
    assert.notEqual(normSpace, 'a_b');
    assert.match(normSpace, /^a_b__[0-9a-f]{8}$/);
    assert.equal(normSpace, normalizeRepoCollection('a b'));

    // Extensionless & directory index resolution
    const knownDocs = new Set([
        'demo::src/helper.ts',
        'demo::src/utils/index.ts',
        'demo::src/exact.js.map'
    ]);
    assert.equal(
        resolveImportTargetDocId('demo', 'src/main.ts', './helper', { knownDocIds: knownDocs }),
        'demo::src/helper.ts'
    );
    assert.equal(
        resolveImportTargetDocId('demo', 'src/main.ts', './utils', { knownDocIds: knownDocs }),
        'demo::src/utils/index.ts'
    );
    assert.equal(
        resolveImportTargetDocId('demo', 'src/main.ts', './exact.js', { knownDocIds: knownDocs }),
        'demo::src/exact.js'
    );

    // Foreign-repo filtering + null/non-object entries + extensionless peer import matching
    const graph = await getHydraSymbolGraph('src/helper.ts', 'demo', {
        repoName: 'demo',
        hydraClient: {
            isConfigured: () => true,
            async queryContext() {
                return {
                    chunks: [
                        null,
                        'bad-entry',
                        {
                            source_id: 'other::src/helper.ts',
                            metadata: {
                                repo: 'other',
                                file_path: 'src/helper.ts',
                                symbols_json: JSON.stringify([{ symbol_name: 'FOREIGN_SYM' }])
                            }
                        },
                        {
                            source_id: 'demo::src/helper.ts',
                            metadata: {
                                repo: 'demo',
                                file_path: 'src/helper.ts',
                                symbols_json: JSON.stringify([{ symbol_name: 'REAL_SYM' }])
                            }
                        },
                        {
                            source_id: 'demo::src/caller.ts',
                            metadata: {
                                repo: 'demo',
                                file_path: 'src/caller.ts',
                                imports_json: JSON.stringify([{ target_path: './helper', relation: 'IMPORTS', symbols: ['REAL_SYM'] }])
                            }
                        }
                    ],
                    graph_context: {
                        chunk_relations: [
                            null,
                            { source: 'other::src/bad.ts', target: 'demo::src/helper.ts', relation: 'IMPORTS' },
                            { source: 'demo::src/bad2.ts', target: 'demo::src/helper.ts', metadata: { repo: 'other' } },
                            { source: 'demo::src/rel-caller.ts', target: 'demo::src/helper', relation: 'IMPORTS' }
                        ]
                    }
                };
            }
        }
    });
    assert.deepEqual(graph.symbols.map((s) => s.symbol_name), ['REAL_SYM']);
    assert.deepEqual(graph.dependents.map((d) => d.source_path).sort(), ['src/caller.ts', 'src/rel-caller.ts']);

    // Standalone client: reject malformed JSON on HTTP 200 and reject unacked ingest
    const malformedServer = await startHttpServer((req, res) => {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/query') {
            res.end('{not valid json');
            return;
        }
        if (req.url === '/context/ingest') {
            res.end(JSON.stringify({ success: true, data: {} }));
            return;
        }
        res.end('{}');
    });
    try {
        const client = createStandaloneHydraFallbackClient({
            apiKey: 'test-key',
            baseUrl: malformedServer.baseUrl,
            database: 'krusch_git',
            collection: 'demo'
        });
        await assert.rejects(
            () => client.queryContext({ query: 'test' }),
            /malformed JSON/i
        );
        await assert.rejects(
            () => syncFileAstToHydraDb({
                repoName: 'demo',
                relativePath: 'src/a.js',
                summary: 'test',
                hydraClient: client
            }),
            /not acknowledged/i
        );
    } finally {
        await malformedServer.close();
    }
});

test('L2-03: repository-service passes rollbackErr to client.release and pool.js locks out mid-run mock fallback', async () => {
    const releasedWith = [];
    const fakeRollbackErr = new Error('rollback boom');
    const fakePool = {
        async connect() {
            return {
                async query(sql) {
                    if (sql === 'ROLLBACK') throw fakeRollbackErr;
                    if (sql === 'BEGIN') return { rows: [], rowCount: 0 };
                    throw new Error('query boom');
                },
                release(err) {
                    releasedWith.push(err);
                }
            };
        }
    };

    await assert.rejects(() => gcUnreferencedObjects({ poolImpl: fakePool }), /query boom/);
    await assert.rejects(() => deleteRepositorySafely(1, { poolImpl: fakePool }), /query boom/);
    assert.equal(releasedWith.length, 2);
    assert.equal(releasedWith[0], fakeRollbackErr);
    assert.equal(releasedWith[1], fakeRollbackErr);

    const poolSrc = fs.readFileSync(path.join(ROOT_DIR, 'db/pool.js'), 'utf8');
    assert.match(poolSrc, /hasSucceededOnRealDb/);
    assert.match(poolSrc, /Falling back to in-memory mock DB at startup/);
});

test('L2-04: db-mock fidelity (ON DELETE SET NULL + GC pins, snapshot status/lease, scoping, DO UPDATE preservation, no fake vectors, dim checks)', async () => {
    const mock = createMockDbPool();
    const repoRes = await mock.query(`INSERT INTO repositories (name) VALUES ($1) RETURNING id`, ['mock-fidelity']);
    const repoId = repoRes.rows[0].id;
    const otherRepoRes = await mock.query(`INSERT INTO repositories (name) VALUES ($1) RETURNING id`, ['other-repo']);
    const otherRepoId = otherRepoRes.rows[0].id;

    // 1. Null embedding stays NULL (no fake 1024d synthesis)
    await mock.query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, storage_mode, embedding)
         VALUES ($1, $2, 10, 'null-vec.js', 'src/null-vec.js', 'pointer', NULL)`,
        ['sha-null-vec', repoId]
    );
    const nullVecRow = (await mock.query('SELECT * FROM blobs WHERE id = $1', ['sha-null-vec'])).rows[0];
    assert.equal(nullVecRow.embedding, null);

    // 2. Wrong vector dimension rejected on write & comparison
    await assert.rejects(
        () => mock.query(
            `INSERT INTO blobs (id, repository_id, size, file_name, file_path, embedding)
             VALUES ($1, $2, 10, 'bad.js', 'src/bad.js', $3::vector)`,
            ['sha-bad-vec', repoId, '[0.1,0.2,0.3]']
        ),
        (err) => err.code === '22000'
    );

    // 3. ON CONFLICT (id) DO UPDATE preserves repository_id, file_path, file_name
    await mock.query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, summary, embedding)
         VALUES ($1, $2, 20, 'orig.js', 'src/orig.js', 'original summary', $3::vector)`,
        ['sha-upsert', repoId, JSON.stringify(makeUnitVec(1))]
    );
    await mock.query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, summary)
         VALUES ($1, $2, 999, 'hijack.js', 'src/hijack.js', 'new summary')
         ON CONFLICT (id) DO UPDATE SET summary = COALESCE(blobs.summary, EXCLUDED.summary), last_seen_at = CURRENT_TIMESTAMP`,
        ['sha-upsert', otherRepoId]
    );
    const afterUpsert = (await mock.query('SELECT * FROM blobs WHERE id = $1', ['sha-upsert'])).rows[0];
    assert.equal(afterUpsert.repository_id, repoId);
    assert.equal(afterUpsert.file_path, 'src/orig.js');
    assert.equal(afterUpsert.file_name, 'orig.js');
    assert.equal(afterUpsert.summary, 'original summary');

    // 4. INSERT INTO repo_snapshots honors explicit status and expires_at/lease_expires_at
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const pubSnap = (await mock.query(
        `INSERT INTO repo_snapshots (repository_id, status, lease_expires_at)
         VALUES ($1, 'published', $2) RETURNING *`,
        [repoId, pastIso]
    )).rows[0];
    assert.equal(pubSnap.status, 'published');
    assert.equal(new Date(pubSnap.lease_expires_at).toISOString(), pastIso);

    await mock.query(`UPDATE repositories SET active_snapshot_id = $2 WHERE id = $1`, [repoId, pubSnap.id]);
    await mock.query(
        `INSERT INTO repo_files (repository_id, file_path, file_name, blob_id, snapshot_id)
         VALUES ($1, 'src/orig.js', 'orig.js', 'sha-upsert', $2)`,
        [repoId, pubSnap.id]
    );

    // 5. Scoping: repo with active snapshot hides unreferenced symbols & honors symbolType + limit
    await mock.query(
        `INSERT INTO code_symbols (blob_id, repository_id, file_path, symbol_name, symbol_type, start_line, end_line)
         VALUES ('sha-upsert', $1, 'src/orig.js', 'activeFn', 'function', 1, 5),
                ('sha-stale', $1, 'src/stale.js', 'staleFn', 'function', 1, 5),
                ('sha-upsert', $1, 'src/orig.js', 'activeClass', 'class', 6, 15)`,
        [repoId]
    );
    const scopedSyms = await mock.query(
        `SELECT s.* FROM code_symbols s JOIN repositories r ON r.id = s.repository_id
         WHERE LOWER(s.symbol_name) = LOWER($1) AND s.repository_id = $3 AND s.symbol_type = $4 LIMIT $5`,
        ['active', 'active', repoId, 'class', 1]
    );
    assert.equal(scopedSyms.rows.length, 1);
    assert.equal(scopedSyms.rows[0].symbol_name, 'activeClass');

    const staleSyms = await mock.query(
        `SELECT s.* FROM code_symbols s JOIN repositories r ON r.id = s.repository_id
         WHERE LOWER(s.symbol_name) = LOWER($1) AND s.repository_id = $3 LIMIT $4`,
        ['staleFn', 'staleFn', repoId, 10]
    );
    assert.equal(staleSyms.rows.length, 0);

    // 6. DELETE FROM repositories uses ON DELETE SET NULL; GC respects pins and counts commits/trees/blobs
    await mock.query(
        `INSERT INTO trees (id, repository_id) VALUES ('tree-orphan', $1), ('tree-pinned', $1)`,
        [repoId]
    );
    await mock.query(
        `INSERT INTO commits (id, repository_id, tree_id, message, author)
         VALUES ('commit-orphan', $1, 'tree-orphan', 'msg', 'bot')`,
        [repoId]
    );
    await mock.query(
        `INSERT INTO tree_entries (tree_id, type, name, object_id)
         VALUES ('tree-pinned', 'blob', 'pinned.js', 'sha-null-vec')`
    );

    const otherSnap = (await mock.query(
        `INSERT INTO repo_snapshots (repository_id, status) VALUES ($1, 'staging') RETURNING id`,
        [otherRepoId]
    )).rows[0];
    await mock.query(
        `INSERT INTO repo_snapshot_staging_objects (snapshot_id, object_type, object_id)
         VALUES ($1, 'tree', 'tree-pinned')`,
        [otherSnap.id]
    );

    await mock.query(`DELETE FROM repositories WHERE id = $1`, [repoId]);
    // Blob must still exist right after DELETE FROM repositories (repository_id nulled)
    const orphanedBlob = (await mock.query('SELECT * FROM blobs WHERE id = $1', ['sha-upsert'])).rows[0];
    assert.ok(orphanedBlob);
    assert.equal(orphanedBlob.repository_id, null);

    const gcStats = await gcUnreferencedObjects({ poolImpl: mock });
    assert.equal(gcStats.gcCommits, 1);
    assert.equal(gcStats.gcTrees, 1);
    assert.equal(gcStats.gcBlobs, 1); // sha-upsert collected, sha-null-vec preserved by tree-pinned!
    assert.ok((await mock.query('SELECT * FROM blobs WHERE id = $1', ['sha-null-vec'])).rows[0]);
    assert.equal((await mock.query('SELECT * FROM blobs WHERE id = $1', ['sha-upsert'])).rows.length, 0);
});

test('L2-05: lib/hash.js computes Git SHA-1 using UTF-8 byte length for strings', () => {
    const str = 'café 🚀';
    const buf = Buffer.from(str, 'utf8');
    const expected = crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
    assert.equal(hashContent(str), expected);
    assert.equal(hashContent(buf), expected);
});

test('L2-06: lib/embedding.js bisects context-length errors, retries missing centroid windows, and isolates legacy item failures', async () => {
    const prevFetch = globalThis.fetch;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevCi = process.env.CI;
    const prevMock = process.env.MOCK_EMBEDDINGS;
    process.env.NODE_ENV = 'production';
    delete process.env.CI;
    delete process.env.MOCK_EMBEDDINGS;

    try {
        // A. Bisect isolation: oversized sibling does NOT truncate valid sibling
        const seenBatchInputs = [];
        const shortGood = 'short valid item';
        const hugeBad = 'X'.repeat(400);
        globalThis.fetch = async (url, init) => {
            const body = JSON.parse(init.body);
            seenBatchInputs.push(body.input);
            if (Array.isArray(body.input) && body.input.some((s) => s.length > 250)) {
                return jsonResponse({ error: 'input exceeds the context length' }, 400);
            }
            return jsonResponse({ embeddings: body.input.map((_, idx) => makeUnitVec(idx + 1)) });
        };

        const bisected = await getEmbeddingsBatch([shortGood, hugeBad], undefined, { bypassMock: true });
        assert.ok(bisected[0]);
        assert.ok(bisected[1]);
        // shortGood must have been sent unmodified in a single-item batch
        assert.ok(seenBatchInputs.some((inp) => Array.isArray(inp) && inp.length === 1 && inp[0] === shortGood));

        // B. Legacy /api/embeddings fallback: single failing item does not wipe out sibling successes
        let legacyCall = 0;
        globalThis.fetch = async (url) => {
            if (url.endsWith('/api/embed')) {
                return jsonResponse({ error: 'not found' }, 404);
            }
            legacyCall++;
            if (legacyCall === 2) {
                throw new Error('transient single-item failure');
            }
            return jsonResponse({ embedding: makeUnitVec(legacyCall) });
        };
        const legacyRes = await getEmbeddingsBatch(['one', 'two', 'three'], undefined, { bypassMock: true });
        assert.ok(legacyRes[0]);
        assert.equal(legacyRes[1], null);
        assert.ok(legacyRes[2]);

        // C. getChunkedCentroidEmbedding retries missing window, returns null if still missing
        const longText = 'A'.repeat(12000);
        globalThis.fetch = async (url, init) => {
            const body = JSON.parse(init.body);
            if (Array.isArray(body.input)) {
                return jsonResponse({
                    embeddings: body.input.map((_, idx) => (idx === 1 ? null : makeUnitVec(idx + 1)))
                });
            }
            return jsonResponse({ error: 'window down' }, 500);
        };
        const centroid = await getChunkedCentroidEmbedding(longText, undefined, { bypassMock: true });
        assert.equal(centroid, null);
    } finally {
        globalThis.fetch = prevFetch;
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
        if (prevCi === undefined) delete process.env.CI;
        else process.env.CI = prevCi;
        if (prevMock === undefined) delete process.env.MOCK_EMBEDDINGS;
        else process.env.MOCK_EMBEDDINGS = prevMock;
    }
});

test('L2-07: lib/graph-bridge.js legacy source dedup, exact ext/dir-index resolution, and (repo, file_path) dedup', async () => {
    assert.match(BRIDGE_NEIGHBORS_SQL, /legacy_scoped_blobs[\s\S]*DISTINCT ON \(b\.repository_id, b\.file_path\)/i);

    const hop1 = [
        {
            id: 'shared-content-sha',
            repository_id: 1,
            project: 'demo',
            file_name: 'entry.js',
            file_path: 'src/nested/entry.js',
            summary: 'entry point',
            similarity: 0.9
        }
    ];
    const bridged = await expandCodeGraphBridges(hop1, 'entry targetMapToken sharedDirToken', {
        repositoryId: 1,
        limit: 5,
        queryFn: async () => ({
            rows: [
                // Must be REJECTED: explicit ./helper.js must not match helper.js.map
                {
                    id: 'map-sha',
                    repository_id: 1,
                    project: 'demo',
                    file_name: 'helper.js.map',
                    file_path: 'src/nested/helper.js.map',
                    summary: 'targetMapToken',
                    seed_path: 'src/nested/entry.js',
                    edge_source_path: 'src/nested/entry.js',
                    target_path: './helper.js',
                    relation: 'imports',
                    edge_symbols: ['targetMapToken']
                },
                // Must be KEPT: shares content SHA with hop1 but has a DIFFERENT file_path,
                // and resolves parent-relative extensionless ../shared -> src/shared/index.ts
                {
                    id: 'shared-content-sha',
                    repository_id: 1,
                    project: 'demo',
                    file_name: 'index.ts',
                    file_path: 'src/shared/index.ts',
                    summary: 'sharedDirToken',
                    seed_path: 'src/nested/entry.js',
                    edge_source_path: 'src/nested/entry.js',
                    target_path: '../shared',
                    relation: 'imports',
                    edge_symbols: ['sharedDirToken']
                }
            ]
        })
    });
    assert.ok(!bridged.some((r) => r.file_path === 'src/nested/helper.js.map'));
    assert.ok(bridged.some((r) => r.file_path === 'src/shared/index.ts' && r._isBridgeHop === true));
});

test('L2-08: llm-queue per-node concurrency + CSV splitting + non-Error rejection; ollama.js dual-NIC & verifier outage classification', async () => {
    const pq = new PriorityQueue({
        endpoints: ['http://n1:11434, http://n2:11434'],
        concurrencyPerNode: 1
    });
    assert.deepEqual(pq.endpoints, ['http://n1:11434', 'http://n2:11434']);

    const inFlight = new Map([['http://n1:11434', 0], ['http://n2:11434', 0]]);
    const maxObserved = new Map([['http://n1:11434', 0], ['http://n2:11434', 0]]);
    const tasks = Array.from({ length: 6 }, (_, i) =>
        pq.enqueue(async (ep) => {
            const cur = (inFlight.get(ep) || 0) + 1;
            inFlight.set(ep, cur);
            maxObserved.set(ep, Math.max(maxObserved.get(ep) || 0, cur));
            try {
                await new Promise((r) => setTimeout(r, 15));
                if (i === 0 && ep === 'http://n1:11434') {
                    throw 'non-error string failure';
                }
                return `${i}@${ep}`;
            } finally {
                inFlight.set(ep, (inFlight.get(ep) || 1) - 1);
            }
        })
    );
    await Promise.all(tasks);
    assert.equal(maxObserved.get('http://n1:11434'), 1);
    assert.equal(maxObserved.get('http://n2:11434'), 1);

    // Non-Error rejection normalization
    const pqFail = new PriorityQueue({ endpoints: ['http://only:11434'], concurrencyPerNode: 1 });
    await assert.rejects(
        () => pqFail.enqueue(async () => { throw 'raw string err'; }),
        /Last error: raw string err/
    );

    // Dual-NIC preferred selection in config/ollama.js
    assert.equal(
        resolveTagHost({ TAG_OLLAMA_HOST: 'http://100.105.135.121:11434, http://10.10.10.2:11434' }),
        'http://10.10.10.2:11434'
    );
    const sysCfg = resolveSystemOneConfig(
        { SYSTEM_ONE_URL: 'http://100.106.193.66:18080/v1/systemone, http://10.10.10.1:18080/v1/systemone' },
        { useResolvedFile: false }
    );
    assert.equal(sysCfg.endpoint, 'http://10.10.10.1:18080');
    assert.deepEqual(sysCfg.endpoints, ['http://100.106.193.66:18080', 'http://10.10.10.1:18080']);

    const chair2Cfg = resolveSecondChairConfig(
        { LLAMA_SECOND_CHAIR_URL: 'http://100.105.135.121:18081, http://10.10.10.2:18081' },
        { useResolvedFile: false }
    );
    assert.equal(chair2Cfg.endpoint, 'http://10.10.10.2:18081');

    // Verifier operational errors return status:'failed' + isOperationalError:true
    const sysErr = await verifyTagCandidateWithSystemOne({
        content: 'const x = 1;',
        fileName: 'x.js',
        summary: 'Defines x.',
        tags: ['const'],
        endpoint: 'http://sys1.test:18080',
        fetchImpl: async () => jsonResponse({ error: 'down' }, 503)
    });
    assert.equal(sysErr.isOperationalError, true);

    const c2Err = await verifyTagCandidateWithSecondChair({
        content: 'const x = 1;',
        fileName: 'x.js',
        summary: 'Defines x.',
        tags: ['const'],
        endpoint: 'http://chair2.test:18081',
        fetchImpl: async () => jsonResponse({ error: 'down' }, 500)
    });
    assert.equal(c2Err.isOperationalError, true);

    const outageOutcome = await generateVerifiedTags({
        content: 'export const x = 1;',
        fileName: 'x.js',
        systemPrompt: 'Return JSON.',
        host: 'http://127.0.0.1:11434',
        maxRetries: 0,
        verifier: {
            enabled: true,
            endpoint: 'http://sys1.test:18080',
            model: 'vllm-d3:q4_k_m'
        },
        fetchImpl: async (url) => {
            if (url.endsWith('/api/generate')) {
                return jsonResponse({ response: '{"summary":"Exports constant x.","tags":["const"]}' });
            }
            return jsonResponse({ error: 'outage' }, 503);
        }
    });
    assert.equal(outageOutcome.status, 'failed');
    assert.equal(outageOutcome.isOperationalError, true);

    const denyOutcome = await generateVerifiedTags({
        content: 'export const x = 1;',
        fileName: 'x.js',
        systemPrompt: 'Return JSON.',
        host: 'http://127.0.0.1:11434',
        maxRetries: 0,
        verifier: {
            enabled: true,
            endpoint: 'http://sys1.test:18080',
            model: 'vllm-d3:q4_k_m'
        },
        fetchImpl: async (url) => {
            if (url.endsWith('/api/generate')) {
                return jsonResponse({ response: '{"summary":"Unrelated Stripe handler.","tags":["stripe"]}' });
            }
            return jsonResponse({
                answers: {
                    verdict: { choice: 'deny', probabilities: { approve: 0.02, deny: 0.98 } }
                }
            });
        }
    });
    assert.equal(denyOutcome.status, 'denied');
    assert.equal(denyOutcome.isOperationalError, false);
});

test('L2-09: treesitter-chunker skips regex literals cleanly and handles optional init gracefully', async () => {
    const sample = [
        `const re1 = /import Fake1, { a } from 'fake1'/g;`,
        `const re2 = /[/\\]]import Fake2, { b } from 'fake2'/i;`,
        `const ratio = a / b;`,
        `import RealDef, { helper } from './real.js';`,
        `const afterDiv = ratio / 2;`,
    ].join('\n');
    const imports = extractCombinedEsImports(sample, 'src/sample.js');
    assert.equal(imports.length, 1);
    assert.equal(imports[0].targetPath, './real.js');
    assert.deepEqual(imports[0].symbols, ['RealDef', 'helper']);

    const ready = await initKruschGitTreeSitter({ wasmDir: '/nonexistent/path/for/test' });
    assert.equal(typeof ready, 'boolean');
});

test('R2-01: llm-queue re-queues retries with priority and keeps active count exact under concurrencyPerNode saturation', async () => {
    const pq = new PriorityQueue({
        endpoints: ['http://n1:11434', 'http://n2:11434'],
        concurrencyPerNode: 1
    });

    const events = [];
    let releaseN2;
    let n2BlockedPromise = new Promise((r) => { releaseN2 = r; });

    // Occupy n2 with a slow blocker task
    let n1StartedFirst = false;
    const tCrit = pq.enqueue(async (ep) => {
        events.push(`crit:start:${ep}:active=${pq.active}`);
        if (ep === 'http://n1:11434') {
            n1StartedFirst = true;
            // Let n2 blocker start before failing n1
            await new Promise((r) => setTimeout(r, 20));
            throw new Error('n1 failed');
        }
        return `crit-ok@${ep}`;
    }, 0 /* CRITICAL */);

    const tBlocker = pq.enqueue(async (ep) => {
        events.push(`blocker:start:${ep}:active=${pq.active}`);
        await n2BlockedPromise;
        return `blocker-ok@${ep}`;
    }, 2 /* MEDIUM */);

    // Wait briefly so tCrit has failed on n1 and is re-queued waiting for n2
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(n1StartedFirst, true);
    // CRITICAL retry must NOT hold active++ while waiting for n2
    assert.equal(pq.active, 1);

    // Queue a LOW waiter behind the CRITICAL retry
    const tLow = pq.enqueue(async (ep) => {
        events.push(`low:start:${ep}:active=${pq.active}`);
        return `low-ok@${ep}`;
    }, 3 /* LOW */);

    // Wait for tLow to pick up free n1 if it does, then release n2
    releaseN2();
    const [critRes, blockerRes, lowRes] = await Promise.all([tCrit, tBlocker, tLow]);
    assert.equal(critRes, 'crit-ok@http://n2:11434');
    assert.equal(blockerRes, 'blocker-ok@http://n2:11434');
    assert.equal(typeof lowRes, 'string');
    assert.equal(pq.active, 0);
    assert.equal(pq.queue.length, 0);

    // Also verify CRITICAL retry beats an already-queued LOW task when n2 frees up (single-capacity pool with 2 nodes, concurrency=1)
    const pq2 = new PriorityQueue({
        endpoints: ['http://a:11434', 'http://b:11434'],
        concurrencyPerNode: 1,
        concurrency: 2
    });
    const order = [];
    let releaseB;
    const bGate = new Promise((r) => { releaseB = r; });

    const p1 = pq2.enqueue(async (ep) => {
        if (ep === 'http://a:11434') {
            await new Promise((r) => setTimeout(r, 15));
            throw new Error('a down');
        }
        order.push('crit-retry');
        return 'crit';
    }, 0 /* CRITICAL */);
    const p2 = pq2.enqueue(async (ep) => {
        await bGate;
        order.push('b-blocker');
        return 'b';
    }, 2 /* MEDIUM */);

    await new Promise((r) => setTimeout(r, 35));
    // Fill a with a LOW waiter that will NOT block b, plus add a LOW task that wants b too
    const p3 = pq2.enqueue(async (ep) => {
        await new Promise((r) => setTimeout(r, 25));
        return `a-busy@${ep}`;
    }, 3 /* LOW */);
    const p4 = pq2.enqueue(async (ep) => {
        order.push(`low-after:${ep}`);
        return `low@${ep}`;
    }, 3 /* LOW */);

    releaseB();
    await Promise.all([p1, p2, p3, p4]);
    const critIdx = order.indexOf('crit-retry');
    const lowBIdx = order.indexOf('low-after:http://b:11434');
    assert.ok(critIdx !== -1);
    if (lowBIdx !== -1) {
        assert.ok(critIdx < lowBIdx, `Expected CRITICAL retry before LOW waiter on b: ${order.join(', ')}`);
    }
    assert.equal(pq2.active, 0);
});

test('R2-02: db/pool.js backend selector serializes concurrent startup and never switches real -> mock', async () => {
    let realQueryCalls = 0;
    let mockQueryCalls = 0;
    let releaseFirst;
    const firstGate = new Promise((r) => { releaseFirst = r; });

    const selector = createBackendSelector({
        allowMockFallback: true,
        startWithMock: false,
        warn() {},
        rawPool: {
            async query(sql) {
                realQueryCalls++;
                if (realQueryCalls === 1) {
                    await firstGate;
                    return { rows: [{ ok: 1 }], rowCount: 1 };
                }
                if (sql === 'FAIL_CONN') {
                    const err = new Error('connect ECONNREFUSED');
                    err.code = 'ECONNREFUSED';
                    throw err;
                }
                return { rows: [{ ok: realQueryCalls }], rowCount: 1 };
            },
            async connect() {
                return { release() {} };
            }
        },
        mockPool: {
            async query() {
                mockQueryCalls++;
                return { rows: [{ mock: true }], rowCount: 1 };
            },
            async connect() {
                return { release() {} };
            }
        }
    });

    // Two concurrent calls at startup: second MUST wait for first to resolve backend
    const p1 = selector.query('FIRST');
    const p2 = selector.query('FAIL_CONN');
    assert.equal(realQueryCalls, 1);

    releaseFirst();
    const res1 = await p1;
    assert.equal(res1.rows[0].ok, 1);
    // p2 MUST fail against real DB instead of switching to mock
    await assert.rejects(() => p2, /ECONNREFUSED/);
    assert.equal(mockQueryCalls, 0);
    assert.equal(selector.getBackend(), 'real');

    // Separate selector where first probe fails with ECONNREFUSED: concurrent waiter MUST also use mock
    let mockCalls2 = 0;
    let realCalls2 = 0;
    let failFirst;
    const failGate = new Promise((r) => { failFirst = r; });
    const selector2 = createBackendSelector({
        allowMockFallback: true,
        startWithMock: false,
        warn() {},
        rawPool: {
            async query() {
                realCalls2++;
                await failGate;
                const err = new Error('connect ECONNREFUSED');
                err.code = 'ECONNREFUSED';
                throw err;
            },
            async connect() {
                realCalls2++;
                throw new Error('should not hit real connect after mock lock');
            }
        },
        mockPool: {
            async query() {
                mockCalls2++;
                return { rows: [{ mock: mockCalls2 }], rowCount: 1 };
            },
            async connect() {
                return { release() {} };
            }
        }
    });
    const q1 = selector2.query('A');
    const q2 = selector2.query('B');
    failFirst();
    const [r1, r2] = await Promise.all([q1, q2]);
    assert.equal(r1.rows[0].mock, 1);
    assert.equal(r2.rows[0].mock, 2);
    assert.equal(realCalls2, 1);
    assert.equal(selector2.getBackend(), 'mock');
});

test('R2-03..06: db-mock blob file_path & legacy guards, getSymbolsForBlob scoping, file_symbols dispatch, and hybrid shared-SHA keying', async () => {
    const mock = createMockDbPool();
    const repoId = (await mock.query(`INSERT INTO repositories (name) VALUES ($1) RETURNING id`, ['r2-repo'])).rows[0].id;
    const snapId = (await mock.query(`INSERT INTO repo_snapshots (repository_id, status) VALUES ($1, 'published') RETURNING id`, [repoId])).rows[0].id;
    await mock.query(`UPDATE repositories SET active_snapshot_id = $2 WHERE id = $1`, [repoId, snapId]);

    const sharedVec = JSON.stringify(makeUnitVec(7));
    await mock.query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, summary, embedding)
         VALUES ($1, $2, 100, 'old.ts', 'src/old.ts', 'alphaSharedToken', $3::vector)`,
        ['sha-shared', repoId, sharedVec]
    );
    await mock.query(
        `INSERT INTO repo_files (repository_id, file_path, file_name, blob_id, snapshot_id)
         VALUES ($1, 'src/a.ts', 'a.ts', 'sha-shared', $2),
                ($1, 'src/b.ts', 'b.ts', 'sha-shared', $2)`,
        [repoId, snapId]
    );

    // R2-03: Unscoped repo_files lookup with wrong file_path must return empty
    const wrongPathRf = await mock.query(
        `SELECT b.*, rf.repository_id, rf.file_path, rf.file_name, rf.last_seen_at, r.name AS project
         FROM repo_files rf
         JOIN blobs b ON b.id = rf.blob_id
         JOIN repositories r ON r.id = rf.repository_id
         WHERE rf.blob_id = $1 AND r.active_snapshot_id IS NOT NULL AND rf.snapshot_id = r.active_snapshot_id
           AND (rf.file_path = $2 OR rf.file_path = $3)
         LIMIT 1`,
        ['sha-shared', 'src/old.ts', 'src/old.ts']
    );
    assert.equal(wrongPathRf.rows.length, 0);

    // R2-03: Unscoped legacy fallback must NOT return blobs belonging to a snapshot-managed repo
    const staleLegacy = await mock.query(
        `SELECT b.*, r.name AS project
         FROM blobs b
         JOIN repositories r ON b.repository_id = r.id
         WHERE b.id = $1
           AND r.active_snapshot_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
         LIMIT 1`,
        ['sha-shared']
    );
    assert.equal(staleLegacy.rows.length, 0);

    // R2-04: getSymbolsForBlob enforces snapshot visibility and path/repo filters
    await mock.query(
        `INSERT INTO code_symbols (blob_id, repository_id, file_path, symbol_name, symbol_type, start_line, end_line)
         VALUES ('sha-shared', $1, 'src/a.ts', 'symA', 'function', 1, 5),
                ('sha-shared', $1, 'src/b.ts', 'symB', 'function', 1, 5),
                ('sha-shared', $1, 'src/old.ts', 'symOld', 'function', 1, 5)`,
        [repoId]
    );
    const blobSymsA = await mock.query(
        `SELECT s.*, r.name AS project
         FROM code_symbols s
         JOIN repositories r ON r.id = s.repository_id
         WHERE s.blob_id = $1 AND s.repository_id = $2 AND (s.file_path = $3 OR s.file_path = $4)
         ORDER BY s.start_line ASC, s.symbol_name ASC, s.id DESC`,
        ['sha-shared', repoId, 'src/a.ts', 'src/a.ts']
    );
    assert.deepEqual(blobSymsA.rows.map((r) => r.symbol_name), ['symA']);

    const blobSymsOld = await mock.query(
        `SELECT s.*, r.name AS project
         FROM code_symbols s
         JOIN repositories r ON r.id = s.repository_id
         WHERE s.blob_id = $1
         ORDER BY s.start_line ASC, s.symbol_name ASC, s.id DESC`,
        ['sha-shared']
    );
    assert.deepEqual(blobSymsOld.rows.map((r) => r.symbol_name).sort(), ['symA', 'symB']);

    // R2-05: krusch_git_file_symbols exact / suffix / declaration queries dispatch before lexical search
    const exactMatch = await mock.query(
        `SELECT DISTINCT s.repository_id, s.file_path
         FROM code_symbols s
         JOIN repositories r ON r.id = s.repository_id
         WHERE (s.file_path = $1 OR s.file_path = $2) AND s.repository_id = $3
         ORDER BY s.repository_id ASC, s.file_path ASC
         LIMIT 2`,
        ['src/a.ts', 'src/a.ts', repoId]
    );
    assert.deepEqual(exactMatch.rows, [{ repository_id: repoId, file_path: 'src/a.ts' }]);

    const suffixMatch = await mock.query(
        `SELECT DISTINCT s.repository_id, s.file_path
         FROM code_symbols s
         JOIN repositories r ON r.id = s.repository_id
         WHERE s.file_path ILIKE '%/' || $1 ESCAPE '\\' AND s.repository_id = $2
         ORDER BY s.repository_id ASC, s.file_path ASC
         LIMIT 2`,
        ['b.ts', repoId]
    );
    assert.deepEqual(suffixMatch.rows, [{ repository_id: repoId, file_path: 'src/b.ts' }]);

    const decls = await mock.query(
        `SELECT DISTINCT ON (s.repository_id, s.file_path, s.start_line, s.symbol_name, s.symbol_type)
                s.*, r.name AS project
         FROM code_symbols s
         JOIN repositories r ON r.id = s.repository_id
         WHERE s.repository_id = $1 AND s.file_path = $2
         ORDER BY s.repository_id ASC, s.file_path ASC, s.start_line ASC, s.symbol_name ASC, s.symbol_type ASC, s.id DESC`,
        [repoId, 'src/a.ts']
    );
    assert.deepEqual(decls.rows.map((r) => r.symbol_name), ['symA']);

    // R2-06: Hybrid mock search preserves BOTH distinct active paths sharing a single SHA
    const hybridRes = await mock.query(
        `WITH dense_matches AS (SELECT 1), lexical_raw AS (SELECT 1) SELECT * FROM blobs`,
        [sharedVec, repoId, 10, 'alphaSharedToken', '', 'snowflake-arctic-embed2']
    );
    assert.deepEqual(hybridRes.rows.map((r) => r.file_path).sort(), ['src/a.ts', 'src/b.ts']);
});

test('R2-07..09: dotted TS stems, Hydra file-before-directory precedence & knownDocIds, and empty HTTP 200 rejection', async () => {
    // R2-07: SQL & JS recognize explicit extensions without mistaking .service for one
    assert.doesNotMatch(BRIDGE_NEIGHBORS_SQL, /!\~\s*'\[\^\/\.\]/);
    assert.match(BRIDGE_NEIGHBORS_SQL, /!\~\*\s*'\[\^\/\]/);

    const hop1 = [
        {
            id: 'entry-sha',
            repository_id: 1,
            project: 'demo',
            file_name: 'app.ts',
            file_path: 'src/app.ts',
            summary: 'app entry',
            similarity: 0.9
        }
    ];
    const dottedBridged = await expandCodeGraphBridges(hop1, 'app userServiceToken', {
        repositoryId: 1,
        limit: 5,
        queryFn: async () => ({
            rows: [
                {
                    id: 'svc-sha',
                    repository_id: 1,
                    project: 'demo',
                    file_name: 'user.service.ts',
                    file_path: 'src/user.service.ts',
                    summary: 'userServiceToken',
                    seed_path: 'src/app.ts',
                    edge_source_path: 'src/app.ts',
                    target_path: './user.service',
                    relation: 'imports',
                    edge_symbols: ['userServiceToken']
                },
                {
                    id: 'map-sha',
                    repository_id: 1,
                    project: 'demo',
                    file_name: 'helper.js.map',
                    file_path: 'src/helper.js.map',
                    summary: 'userServiceToken',
                    seed_path: 'src/app.ts',
                    edge_source_path: 'src/app.ts',
                    target_path: './helper.js',
                    relation: 'imports',
                    edge_symbols: ['userServiceToken']
                }
            ]
        })
    });
    assert.ok(dottedBridged.some((r) => r.file_path === 'src/user.service.ts'));
    assert.ok(!dottedBridged.some((r) => r.file_path === 'src/helper.js.map'));

    // R2-07: HydraDB resolves dotted module stems too
    const knownWithDotted = new Set(['demo::src/user.service.ts', 'demo::src/exact.js.map']);
    assert.equal(
        resolveImportTargetDocId('demo', 'src/app.ts', './user.service', { knownDocIds: knownWithDotted }),
        'demo::src/user.service.ts'
    );
    assert.equal(
        resolveImportTargetDocId('demo', 'src/app.ts', './exact.js', { knownDocIds: knownWithDotted }),
        'demo::src/exact.js'
    );

    // R2-08: syncFileAstToHydraDb honors knownDocIds & getHydraSymbolGraph uses file-before-directory precedence
    let ingestedRelations = null;
    await syncFileAstToHydraDb({
        repoName: 'demo',
        relativePath: 'src/caller.ts',
        imports: [{ targetPath: './foo', relation: 'IMPORTS', symbols: ['x'] }],
        knownDocIds: new Set(['demo::src/foo.ts', 'demo::src/foo/index.ts']),
        hydraClient: {
            isConfigured: () => true,
            async ingestAppKnowledge(items) {
                ingestedRelations = items[0].relations?.ids || [];
                return { success: true, accepted: true };
            }
        }
    });
    assert.deepEqual(ingestedRelations, ['demo::src/foo.ts']);

    const makePrecedenceClient = () => ({
        isConfigured: () => true,
        async queryContext() {
            return {
                chunks: [
                    { source_id: 'demo::src/foo.ts', metadata: { repo: 'demo', file_path: 'src/foo.ts' } },
                    { source_id: 'demo::src/foo/index.ts', metadata: { repo: 'demo', file_path: 'src/foo/index.ts' } }
                ],
                graph_context: {
                    chunk_relations: [
                        { source: 'demo::src/rel.ts', target: 'demo::src/foo', relation: 'IMPORTS' }
                    ]
                }
            };
        }
    });
    const fooFileGraph = await getHydraSymbolGraph('src/foo.ts', 'demo', { repoName: 'demo', hydraClient: makePrecedenceClient() });
    const fooDirGraph = await getHydraSymbolGraph('src/foo/index.ts', 'demo', { repoName: 'demo', hydraClient: makePrecedenceClient() });
    assert.deepEqual(fooFileGraph.dependents.map((d) => d.source_path), ['src/rel.ts']);
    assert.deepEqual(fooDirGraph.dependents.map((d) => d.source_path), []);

    // R2-09: Empty/whitespace HTTP 200 rejected
    const emptyServer = await startHttpServer((req, res) => {
        res.statusCode = 200;
        res.end('   \n  ');
    });
    try {
        const client = createStandaloneHydraFallbackClient({
            apiKey: 'test-key',
            baseUrl: emptyServer.baseUrl,
            database: 'krusch_git',
            collection: 'demo'
        });
        await assert.rejects(
            () => client.queryContext({ query: 'hello' }),
            /empty response body|malformed JSON/i
        );
    } finally {
        await emptyServer.close();
    }
});

test('R2-10..11: lib/embedding.js isolates failed bisected sibling and throws when all legacy /api/embeddings fail', async () => {
    const prevFetch = globalThis.fetch;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevCi = process.env.CI;
    const prevMock = process.env.MOCK_EMBEDDINGS;
    process.env.NODE_ENV = 'production';
    delete process.env.CI;
    delete process.env.MOCK_EMBEDDINGS;

    try {
        // R2-10: After context-length split, sibling 0 succeeds while sibling 1 returns HTTP 500
        globalThis.fetch = async (url, init) => {
            const body = JSON.parse(init.body);
            if (Array.isArray(body.input) && body.input.length === 2) {
                return jsonResponse({ error: 'input exceeds the context length' }, 400);
            }
            if (Array.isArray(body.input) && body.input[0] === 'good-sibling') {
                return jsonResponse({ embeddings: [makeUnitVec(3)] });
            }
            return jsonResponse({ error: 'boom 500' }, 500);
        };
        const bisectedPartial = await getEmbeddingsBatch(['good-sibling', 'bad-sibling'], undefined, { bypassMock: true });
        assert.ok(Array.isArray(bisectedPartial[0]));
        assert.equal(bisectedPartial[0].length, EMBEDDING_DIM);
        assert.equal(bisectedPartial[1], null);

        // R2-11: Complete legacy /api/embeddings failure must throw out of embedBatchAdaptive
        // so ollamaQueue records endpoint failure and fails over to the next healthy node
        const { ollamaQueue } = await import('../lib/llm-queue.js');
        const origEndpoints = [...ollamaQueue.endpoints];
        const origStats = new Map(ollamaQueue.stats);
        const origRr = ollamaQueue.rrIndex;
        const origActive = new Map(ollamaQueue.endpointActive);
        const hitUrls = [];
        try {
            ollamaQueue.endpoints = ['http://legacy-bad:11434', 'http://healthy:11434'];
            ollamaQueue.rrIndex = 0;
            ollamaQueue.stats = new Map([
                ['http://legacy-bad:11434', { successes: 0, failures: 0, lastFailAt: 0 }],
                ['http://healthy:11434', { successes: 0, failures: 0, lastFailAt: 0 }]
            ]);
            ollamaQueue.endpointActive = new Map([
                ['http://legacy-bad:11434', 0],
                ['http://healthy:11434', 0]
            ]);

            globalThis.fetch = async (url, init) => {
                hitUrls.push(url);
                if (url.startsWith('http://legacy-bad:11434')) {
                    if (url.endsWith('/api/embed')) {
                        return jsonResponse({ error: 'not found' }, 404);
                    }
                    return jsonResponse({ error: 'legacy 500' }, 500);
                }
                const body = JSON.parse(init.body);
                return jsonResponse({ embeddings: body.input.map((_, i) => makeUnitVec(i + 5)) });
            };
            const failoverRes = await getEmbeddingsBatch(['x', 'y'], undefined, { bypassMock: true });
            assert.ok(Array.isArray(failoverRes[0]));
            assert.ok(Array.isArray(failoverRes[1]));
            assert.ok(hitUrls.some((u) => u.startsWith('http://legacy-bad:11434/api/embeddings')));
            assert.ok(hitUrls.some((u) => u.startsWith('http://healthy:11434/api/embed')));
            assert.equal(ollamaQueue.stats.get('http://legacy-bad:11434').failures, 1);
            assert.equal(ollamaQueue.stats.get('http://healthy:11434').successes, 1);
        } finally {
            ollamaQueue.endpoints = origEndpoints;
            ollamaQueue.stats = origStats;
            ollamaQueue.rrIndex = origRr;
            ollamaQueue.endpointActive = origActive;
        }
    } finally {
        globalThis.fetch = prevFetch;
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
        if (prevCi === undefined) delete process.env.CI;
        else process.env.CI = prevCi;
        if (prevMock === undefined) delete process.env.MOCK_EMBEDDINGS;
        else process.env.MOCK_EMBEDDINGS = prevMock;
    }
});

test('R3-L2-01: db-mock exact-identity UNION lookup handles cross-repo ambiguity, active/legacy scoping, and rejects file_name-only matches', async () => {
    const mock = createMockDbPool();
    const repoARes = await mock.query(`INSERT INTO repositories (name) VALUES ($1) RETURNING id`, ['union-repo-a']);
    const repoBRes = await mock.query(`INSERT INTO repositories (name) VALUES ($1) RETURNING id`, ['union-repo-b']);
    const repoCRes = await mock.query(`INSERT INTO repositories (name) VALUES ($1) RETURNING id`, ['union-repo-c']);
    const repoA = repoARes.rows[0].id;
    const repoB = repoBRes.rows[0].id;
    const repoC = repoCRes.rows[0].id;

    // Repo A: snapshot-managed with active index.js and stale snapshot copy
    const snapA1 = (await mock.query(
        `INSERT INTO repo_snapshots (repository_id, status) VALUES ($1, 'published') RETURNING id`,
        [repoA]
    )).rows[0].id;
    const snapA2 = (await mock.query(
        `INSERT INTO repo_snapshots (repository_id, status) VALUES ($1, 'published') RETURNING id`,
        [repoA]
    )).rows[0].id;
    await mock.query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, storage_mode) VALUES ($1, $2, 10, 'index.js', 'index.js', 'pointer')`,
        ['sha-a-idx', repoA]
    );
    await mock.query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, storage_mode) VALUES ($1, $2, 10, 'stale.js', 'stale.js', 'pointer')`,
        ['sha-a-stale', repoA]
    );
    await mock.query(
        `INSERT INTO repo_files (repository_id, file_path, file_name, blob_id, snapshot_id) VALUES ($1, 'stale.js', 'stale.js', 'sha-a-stale', $2)`,
        [repoA, snapA1]
    );
    await mock.query(
        `INSERT INTO repo_files (repository_id, file_path, file_name, blob_id, snapshot_id) VALUES ($1, 'index.js', 'index.js', 'sha-a-idx', $2)`,
        [repoA, snapA2]
    );
    await mock.query(`UPDATE repositories SET active_snapshot_id = $2 WHERE id = $1`, [repoA, snapA2]);

    // Repo B: legacy never-managed with exact index.js AND nested pkg/only-nested.js (same basename)
    await mock.query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, storage_mode) VALUES ($1, $2, 10, 'index.js', 'index.js', 'pointer')`,
        ['sha-b-idx', repoB]
    );
    await mock.query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, storage_mode) VALUES ($1, $2, 10, 'only-nested.js', 'pkg/only-nested.js', 'pointer')`,
        ['sha-b-nested', repoB]
    );

    // Repo C: has snapshot history with active_snapshot_id = NULL (legacy blob must remain hidden)
    await mock.query(
        `INSERT INTO repo_snapshots (repository_id, status) VALUES ($1, 'failed') RETURNING id`,
        [repoC]
    );
    await mock.query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, storage_mode) VALUES ($1, $2, 10, 'index.js', 'index.js', 'pointer')`,
        ['sha-c-hidden', repoC]
    );

    // Repo D: third eligible legacy never-managed repo to verify LIMIT 2 truncation independently of Repo C exclusion
    const repoD = (await mock.query(`INSERT INTO repositories (name) VALUES ($1) RETURNING id`, ['union-repo-d'])).rows[0].id;
    await mock.query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, storage_mode) VALUES ($1, $2, 10, 'index.js', 'index.js', 'pointer')`,
        ['sha-d-idx', repoD]
    );

    const unionSql = `
        SELECT DISTINCT rf.repository_id, rf.file_path
        FROM repo_files rf
        JOIN repositories r ON r.id = rf.repository_id
        WHERE r.active_snapshot_id IS NOT NULL
          AND rf.snapshot_id = r.active_snapshot_id
          AND (rf.file_path = $1 OR rf.file_path = $2)
        UNION
        SELECT DISTINCT b.repository_id, b.file_path
        FROM blobs b
        JOIN repositories r ON r.id = b.repository_id
        WHERE r.active_snapshot_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
          AND (b.file_path = $1 OR b.file_path = $2)
        ORDER BY repository_id ASC, file_path ASC
        LIMIT 2
    `;

    // Cross-repo ambiguity detected: Repo A + Repo B returned in ASC order; Repo C excluded, Repo D truncated by LIMIT 2
    const crossRepo = await mock.query(unionSql, ['index.js', 'index.js']);
    assert.deepEqual(crossRepo.rows, [
        { repository_id: repoA, file_path: 'index.js' },
        { repository_id: repoB, file_path: 'index.js' }
    ]);

    // Unscoped query with LIMIT 5 returns Repo A, Repo B, and Repo D while still excluding Repo C
    const crossRepoAll = await mock.query(unionSql.replace('LIMIT 2', 'LIMIT 5'), ['index.js', 'index.js']);
    assert.deepEqual(crossRepoAll.rows, [
        { repository_id: repoA, file_path: 'index.js' },
        { repository_id: repoB, file_path: 'index.js' },
        { repository_id: repoD, file_path: 'index.js' }
    ]);

    // file_name-only match must NOT resolve
    const nestedOnly = await mock.query(unionSql, ['only-nested.js', 'only-nested.js']);
    assert.deepEqual(nestedOnly.rows, []);

    // Inactive snapshot entry must NOT resolve
    const staleOnly = await mock.query(unionSql, ['stale.js', 'stale.js']);
    assert.deepEqual(staleOnly.rows, []);

    // Repo-scoped query returns only that repository
    const scopedSql = unionSql
        .replace('AND (rf.file_path = $1 OR rf.file_path = $2)', 'AND (rf.file_path = $1 OR rf.file_path = $2) AND rf.repository_id = $3')
        .replace('AND (b.file_path = $1 OR b.file_path = $2)', 'AND (b.file_path = $1 OR b.file_path = $2) AND b.repository_id = $3');
    const scopedB = await mock.query(scopedSql, ['index.js', 'index.js', repoB]);
    assert.deepEqual(scopedB.rows, [{ repository_id: repoB, file_path: 'index.js' }]);

    // Repo C (snapshot history with active_snapshot_id = NULL) must return [] even when explicitly scoped
    const scopedC = await mock.query(scopedSql, ['index.js', 'index.js', repoC]);
    assert.deepEqual(scopedC.rows, []);

    // Repo D (third eligible repo) IS resolvable when scoped, proving unscoped LIMIT 2 truncated it
    const scopedD = await mock.query(scopedSql, ['index.js', 'index.js', repoD]);
    assert.deepEqual(scopedD.rows, [{ repository_id: repoD, file_path: 'index.js' }]);
});

test('R3-L2-02: db-mock separates dependency-graph exact-path ORDER BY s.id DESC LIMIT 1 from file-symbols DISTINCT lookup', async () => {
    const mock = createMockDbPool();
    const repo1 = (await mock.query(`INSERT INTO repositories (name) VALUES ($1) RETURNING id`, ['dep-repo-1'])).rows[0].id;
    const repo2 = (await mock.query(`INSERT INTO repositories (name) VALUES ($1) RETURNING id`, ['dep-repo-2'])).rows[0].id;

    await mock.query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, storage_mode) VALUES ($1, $2, 10, 'shared.js', 'src/shared.js', 'pointer')`,
        ['sha-dep-1', repo1]
    );
    await mock.query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, storage_mode) VALUES ($1, $2, 10, 'shared.js', 'src/shared.js', 'pointer')`,
        ['sha-dep-2', repo2]
    );

    // Insert lower id in repo1, higher id in repo2
    await mock.query(
        `INSERT INTO code_symbols (repository_id, blob_id, file_path, symbol_name, symbol_type, start_line, end_line, content)
         VALUES ($1, 'sha-dep-1', 'src/shared.js', 'olderSym', 'function', 1, 2, 'function olderSym() {}')`,
        [repo1]
    );
    await mock.query(
        `INSERT INTO code_symbols (repository_id, blob_id, file_path, symbol_name, symbol_type, start_line, end_line, content)
         VALUES ($1, 'sha-dep-2', 'src/shared.js', 'newerSym', 'function', 1, 2, 'function newerSym() {}')`,
        [repo2]
    );
    await mock.query(
        `INSERT INTO code_symbols (repository_id, blob_id, file_path, symbol_name, symbol_type, start_line, end_line, content)
         VALUES ($1, 'sha-dep-1', 'src/shared.js', 'secondOlderSym', 'function', 4, 5, 'function secondOlderSym() {}')`,
        [repo1]
    );
    // Latest symbol is in repo1 (id is highest) -> verify ORDER BY s.id DESC returns repo1,
    // while flipping newest to repo2 after proves it truly follows s.id DESC rather than repo id ASC!
    const depLookupSql = `
        SELECT s.repository_id FROM code_symbols s
        JOIN repositories r ON r.id = s.repository_id
        WHERE (s.file_path = $1 OR s.file_path = $2)
          AND (
            (r.active_snapshot_id IS NULL AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id))
            OR EXISTS (SELECT 1 FROM repo_files rf WHERE rf.repository_id = s.repository_id AND rf.snapshot_id = r.active_snapshot_id AND rf.file_path = s.file_path AND rf.blob_id = s.blob_id)
          )
        ORDER BY s.id DESC LIMIT 1
    `;
    const fileSymbolsLookupSql = `
        SELECT DISTINCT s.repository_id, s.file_path
        FROM code_symbols s
        JOIN repositories r ON r.id = s.repository_id
        WHERE (s.file_path = $1 OR s.file_path = $2)
        ORDER BY s.repository_id ASC, s.file_path ASC
        LIMIT 2
    `;

    const depFirst = await mock.query(depLookupSql, ['src/shared.js', 'src/shared.js']);
    assert.deepEqual(depFirst.rows, [{ repository_id: repo1 }]);

    await mock.query(
        `INSERT INTO code_symbols (repository_id, blob_id, file_path, symbol_name, symbol_type, start_line, end_line, content)
         VALUES ($1, 'sha-dep-2', 'src/shared.js', 'newestSym', 'function', 8, 9, 'function newestSym() {}')`,
        [repo2]
    );
    const depSecond = await mock.query(depLookupSql, ['src/shared.js', 'src/shared.js']);
    assert.deepEqual(depSecond.rows, [{ repository_id: repo2 }]);

    const distinctRes = await mock.query(fileSymbolsLookupSql, ['src/shared.js', 'src/shared.js']);
    assert.deepEqual(distinctRes.rows, [
        { repository_id: repo1, file_path: 'src/shared.js' },
        { repository_id: repo2, file_path: 'src/shared.js' }
    ]);
});

test('R3-L2-03: dotted module stems reject .spec.ts and .mock.ts while resolving exact extensions and dir-index in SQL, graph-bridge, and db-mock', async () => {
    // 1. SQL templates must never use unrestricted || '.%' prefix LIKE matching
    assert.doesNotMatch(BRIDGE_NEIGHBORS_SQL, /\|\|\s*'\.%'/);
    assert.doesNotMatch(LEGACY_BRIDGE_NEIGHBORS_SQL, /\|\|\s*'\.%'/);

    // 2. db-mock BRIDGE_NEIGHBORS_SQL (exercises edgeResolvesToPath) for dotted module stem ./user.service & ./helper.js
    const mock = createMockDbPool();
    const repoId = (await mock.query(`INSERT INTO repositories (name) VALUES ($1) RETURNING id`, ['dotted-stem'])).rows[0].id;
    const blobFixtures = [
        ['sha-caller', 'caller.ts', 'src/caller.ts'],
        ['sha-map-caller', 'map-caller.ts', 'src/map-caller.ts'],
        ['sha-us-ts', 'user.service.ts', 'src/user.service.ts'],
        ['sha-us-js', 'user.service.js', 'src/user.service.js'],
        ['sha-us-idx-ts', 'index.ts', 'src/user.service/index.ts'],
        ['sha-us-idx-js', 'index.js', 'src/user.service/index.js'],
        ['sha-us-spec', 'user.service.spec.ts', 'src/user.service.spec.ts'],
        ['sha-us-mock', 'user.service.mock.ts', 'src/user.service.mock.ts'],
        ['sha-helper-js', 'helper.js', 'src/helper.js'],
        ['sha-helper-map', 'helper.js.map', 'src/helper.js.map']
    ];
    for (const [id, fileName, filePath] of blobFixtures) {
        await mock.query(
            `INSERT INTO blobs (id, repository_id, size, file_name, file_path, storage_mode) VALUES ($1, $2, 10, $3, $4, 'pointer')`,
            [id, repoId, fileName, filePath]
        );
    }
    await mock.query(
        `INSERT INTO code_symbol_edges (repository_id, source_path, source_blob_id, target_path, relation, symbols)
         VALUES ($1, 'src/caller.ts', 'sha-caller', './user.service', 'IMPORTS', $2)`,
        [repoId, ['UserService']]
    );
    await mock.query(
        `INSERT INTO code_symbol_edges (repository_id, source_path, source_blob_id, target_path, relation, symbols)
         VALUES ($1, 'src/map-caller.ts', 'sha-map-caller', './helper.js', 'IMPORTS', $2)`,
        [repoId, ['helper']]
    );
    const outRes = await mock.query(BRIDGE_NEIGHBORS_SQL, [[repoId], ['src/caller.ts'], 60]);
    const outPaths = outRes.rows.map((r) => r.file_path).sort();
    assert.deepEqual(outPaths, [
        'src/user.service.js',
        'src/user.service.ts',
        'src/user.service/index.js',
        'src/user.service/index.ts'
    ]);
    const mapOutRes = await mock.query(BRIDGE_NEIGHBORS_SQL, [[repoId], ['src/map-caller.ts'], 60]);
    assert.deepEqual(mapOutRes.rows.map((r) => r.file_path), ['src/helper.js']);

    // Inbound direction via BRIDGE_NEIGHBORS_SQL
    const inboundSpec = await mock.query(BRIDGE_NEIGHBORS_SQL, [[repoId], ['src/user.service.spec.ts'], 60]);
    assert.deepEqual(inboundSpec.rows, []);
    const inboundMock = await mock.query(BRIDGE_NEIGHBORS_SQL, [[repoId], ['src/user.service.mock.ts'], 60]);
    assert.deepEqual(inboundMock.rows, []);
    const inboundReal = await mock.query(BRIDGE_NEIGHBORS_SQL, [[repoId], ['src/user.service.ts'], 60]);
    assert.deepEqual(inboundReal.rows.map((r) => r.file_path), ['src/caller.ts']);
    const inboundMap = await mock.query(BRIDGE_NEIGHBORS_SQL, [[repoId], ['src/helper.js.map'], 60]);
    assert.deepEqual(inboundMap.rows, []);

    // 3. lib/graph-bridge.js expandCodeGraphBridges verifies dotted stems strictly
    const hop1 = [{
        id: 'sha-caller',
        repository_id: 1,
        project: 'demo',
        file_name: 'caller.ts',
        file_path: 'src/caller.ts',
        summary: 'imports user service',
        symbol_spine: 'caller'
    }];
    const bridged = await expandCodeGraphBridges(hop1, 'caller userServiceToken', {
        repositoryId: 1,
        limit: 5,
        queryFn: async () => ({
            rows: [
                {
                    id: 'sha-spec',
                    repository_id: 1,
                    project: 'demo',
                    file_name: 'user.service.spec.ts',
                    file_path: 'src/user.service.spec.ts',
                    summary: 'userServiceToken spec',
                    seed_path: 'src/caller.ts',
                    edge_source_path: 'src/caller.ts',
                    target_path: './user.service',
                    relation: 'IMPORTS',
                    edge_symbols: ['userServiceToken']
                },
                {
                    id: 'sha-mock',
                    repository_id: 1,
                    project: 'demo',
                    file_name: 'user.service.mock.ts',
                    file_path: 'src/user.service.mock.ts',
                    summary: 'userServiceToken mock',
                    seed_path: 'src/caller.ts',
                    edge_source_path: 'src/caller.ts',
                    target_path: './user.service',
                    relation: 'IMPORTS',
                    edge_symbols: ['userServiceToken']
                },
                {
                    id: 'sha-real',
                    repository_id: 1,
                    project: 'demo',
                    file_name: 'user.service.ts',
                    file_path: 'src/user.service.ts',
                    summary: 'userServiceToken real implementation',
                    seed_path: 'src/caller.ts',
                    edge_source_path: 'src/caller.ts',
                    target_path: './user.service',
                    relation: 'IMPORTS',
                    edge_symbols: ['userServiceToken']
                },
                {
                    id: 'sha-dir-idx',
                    repository_id: 1,
                    project: 'demo',
                    file_name: 'index.ts',
                    file_path: 'src/user.service/index.ts',
                    summary: 'userServiceToken barrel',
                    seed_path: 'src/caller.ts',
                    edge_source_path: 'src/caller.ts',
                    target_path: './user.service',
                    relation: 'IMPORTS',
                    edge_symbols: ['userServiceToken']
                }
            ]
        })
    });
    const bridgedPaths = bridged.map((r) => r.file_path);
    assert.ok(bridgedPaths.includes('src/user.service.ts'));
    assert.ok(bridgedPaths.includes('src/user.service/index.ts'));
    assert.ok(!bridgedPaths.includes('src/user.service.spec.ts'));
    assert.ok(!bridgedPaths.includes('src/user.service.mock.ts'));
});

test('R3-L2-04: searchHydraCodeBlobs maps options.search_type to supported queryBy/query_by enum', async () => {
    const capturedBodies = [];
    const server = await startHttpServer((req, res) => {
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
            if (req.url === '/query') {
                capturedBodies.push(JSON.parse(raw));
            }
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({
                success: true,
                data: {
                    chunks: [{ source_id: 'demo::src/a.js', text: 'needle', score: 0.9, metadata: { repo: 'demo', file_path: 'src/a.js' } }],
                    graph_context: { chunk_relations: [] }
                }
            }));
        });
    });

    try {
        const client = createStandaloneHydraFallbackClient({
            apiKey: 'test-key',
            baseUrl: server.baseUrl,
            database: 'krusch_git',
            collection: 'demo'
        });

        await searchHydraCodeBlobs('needle', 3, 'demo', { hydraClient: client, search_type: 'keyword' });
        await searchHydraCodeBlobs('needle', 3, 'demo', { hydraClient: client, search_type: 'semantic' });
        await searchHydraCodeBlobs('needle', 3, 'demo', { hydraClient: client, search_type: 'hybrid' });
        await searchHydraCodeBlobs('needle', 3, 'demo', { hydraClient: client });

        assert.deepEqual(capturedBodies.map((b) => b.query_by), ['text', 'hybrid', 'hybrid', 'hybrid']);
    } finally {
        await server.close();
    }
});

test('R3-L2-05: getHydraSymbolGraph honors concrete same-repo chunk_relations targets over directory index under partial context', async () => {
    const makePartialClient = (relations) => ({
        isConfigured: () => true,
        async queryContext() {
            return {
                // Intentionally omits demo::src/foo.ts while returning demo::src/foo/index.ts
                chunks: [
                    { source_id: 'demo::src/foo/index.ts', metadata: { repo: 'demo', file_path: 'src/foo/index.ts' } },
                    {
                        source_id: 'demo::src/caller.ts',
                        metadata: {
                            repo: 'demo',
                            file_path: 'src/caller.ts',
                            imports_json: JSON.stringify([{ target_path: './foo', relation: 'IMPORTS', symbols: ['x'] }])
                        }
                    }
                ],
                graph_context: {
                    chunk_relations: relations
                }
            };
        }
    });

    // Concrete same-repo target demo::src/foo.ts in chunk_relations prevents ./foo from falsely matching src/foo/index.ts
    const dirWithConcreteRel = await getHydraSymbolGraph('src/foo/index.ts', 'demo', {
        repoName: 'demo',
        hydraClient: makePartialClient([
            { source: 'demo::src/rel.ts', target: 'demo::src/foo.ts', relation: 'IMPORTS' }
        ])
    });
    assert.deepEqual(dirWithConcreteRel.dependents, []);

    // Querying src/foo.ts under the same partial context picks up both peer import caller and chunk_relations caller
    const fileWithPartialChunks = await getHydraSymbolGraph('src/foo.ts', 'demo', {
        repoName: 'demo',
        hydraClient: makePartialClient([
            { source: 'demo::src/rel.ts', target: 'demo::src/foo.ts', relation: 'IMPORTS' }
        ])
    });
    assert.deepEqual(
        fileWithPartialChunks.dependents.map((d) => d.source_path).sort(),
        ['src/caller.ts', 'src/rel.ts']
    );

    // Foreign-repo relation targets must NOT pollute knownDocIds
    const dirWithForeignRel = await getHydraSymbolGraph('src/foo/index.ts', 'demo', {
        repoName: 'demo',
        hydraClient: makePartialClient([
            { source: 'other::src/rel.ts', target: 'demo::src/foo.ts', relation: 'IMPORTS' },
            { source: 'demo::src/rel2.ts', target: 'other::src/foo.ts', relation: 'IMPORTS' },
            { source: 'demo::src/rel3.ts', target: 'demo::src/foo.ts', metadata: { repo: 'other' } }
        ])
    });
    assert.deepEqual(dirWithForeignRel.dependents.map((d) => d.source_path), ['src/caller.ts']);
});

test('R4-L2-01: unscoped hybrid, semantic, and keyword searchBlobs UNION ALL SQL shapes bypass exact-identity UNION handler', async () => {
    const mock = createMockDbPool();
    const repoActive = (await mock.query(`INSERT INTO repositories (name) VALUES ($1) RETURNING id`, ['r4-active'])).rows[0].id;
    const repoLegacy = (await mock.query(`INSERT INTO repositories (name) VALUES ($1) RETURNING id`, ['r4-legacy'])).rows[0].id;
    const repoHidden = (await mock.query(`INSERT INTO repositories (name) VALUES ($1) RETURNING id`, ['r4-hidden'])).rows[0].id;

    const snapId = (await mock.query(
        `INSERT INTO repo_snapshots (repository_id, status) VALUES ($1, 'published') RETURNING id`,
        [repoActive]
    )).rows[0].id;
    await mock.query(`UPDATE repositories SET active_snapshot_id = $2 WHERE id = $1`, [repoActive, snapId]);

    // Repo with snapshot history and active_snapshot_id = NULL must stay hidden
    await mock.query(
        `INSERT INTO repo_snapshots (repository_id, status) VALUES ($1, 'failed')`,
        [repoHidden]
    );

    const vec = JSON.stringify(makeUnitVec(11));
    await mock.query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, summary, storage_mode, embedding, embed_model)
         VALUES ($1, $2, 100, 'active.js', 'src/active.js', 'r4NeedleToken active snapshot blob', 'pointer', $3::vector, 'snowflake-arctic-embed2')`,
        ['sha-r4-active', repoActive, vec]
    );
    await mock.query(
        `INSERT INTO repo_files (repository_id, file_path, file_name, blob_id, snapshot_id)
         VALUES ($1, 'src/active.js', 'active.js', 'sha-r4-active', $2)`,
        [repoActive, snapId]
    );
    await mock.query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, summary, storage_mode, embedding, embed_model)
         VALUES ($1, $2, 100, 'legacy.js', 'src/legacy.js', 'r4NeedleToken legacy blob', 'pointer', $3::vector, 'snowflake-arctic-embed2')`,
        ['sha-r4-legacy', repoLegacy, vec]
    );
    await mock.query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, summary, storage_mode, embedding, embed_model)
         VALUES ($1, $2, 100, 'hidden.js', 'src/hidden.js', 'r4NeedleToken hidden blob', 'pointer', $3::vector, 'snowflake-arctic-embed2')`,
        ['sha-r4-hidden', repoHidden, vec]
    );

    const expectedIds = ['sha-r4-active', 'sha-r4-legacy'];

    const unscopedKeywordSql = `
        WITH tsq AS MATERIALIZED (
            SELECT (plainto_tsquery('simple', $1) || plainto_tsquery('english', $1)
                || CASE WHEN $3 <> '' THEN websearch_to_tsquery('english', $3) ELSE ''::tsquery END) AS q
        ),
        lexical_raw AS MATERIALIZED (
            SELECT b.id, rf.repository_id, rf.file_name, rf.file_path, 1.0 AS similarity
            FROM repo_files rf
            JOIN blobs b ON b.id = rf.blob_id
            JOIN repositories r ON r.id = rf.repository_id, tsq
            WHERE r.active_snapshot_id IS NOT NULL
              AND rf.snapshot_id = r.active_snapshot_id
              AND ($4::integer IS NULL)
            UNION ALL
            SELECT b.id, b.repository_id, b.file_name, b.file_path, 1.0 AS similarity
            FROM blobs b
            JOIN repositories r ON r.id = b.repository_id, tsq
            WHERE r.active_snapshot_id IS NULL
              AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
              AND ($4::integer IS NULL)
        )
        SELECT l.id, l.repository_id, r.name AS project, l.file_name, l.file_path, l.similarity
        FROM lexical_raw l
        JOIN blobs full_b ON full_b.id = l.id
        JOIN repositories r ON r.id = l.repository_id
        ORDER BY l.similarity DESC NULLS LAST
        LIMIT $5
    `;
    const kwRes = await mock.query(unscopedKeywordSql, ['r4NeedleToken', 'r4NeedleToken', '', null, 10]);
    assert.deepEqual(kwRes.rows.map((r) => r.id).sort(), expectedIds);
    assert.ok(kwRes.rows.every((r) => typeof r.similarity === 'number'));

    const unscopedSemanticSql = `
        WITH ann_hnsw AS MATERIALIZED (
            SELECT b.id, (b.embedding <=> $1::vector) AS cosine_dist
            FROM blobs b
            WHERE b.embedding IS NOT NULL
              AND (b.embed_model IS NULL OR b.embed_model = $4)
              AND ($2::integer IS NULL)
            ORDER BY b.embedding <=> $1::vector ASC
            LIMIT GREATEST(150, $3 * 20)
        ),
        ann_expanded AS (
            SELECT ah.id, rf.repository_id, rf.file_name, rf.file_path, ah.cosine_dist
            FROM ann_hnsw ah
            JOIN repo_files rf ON rf.blob_id = ah.id
            JOIN blobs b ON b.id = ah.id
            JOIN repositories r ON r.id = rf.repository_id
            WHERE r.active_snapshot_id IS NOT NULL
              AND rf.snapshot_id = r.active_snapshot_id
            UNION ALL
            SELECT ah.id, b.repository_id, b.file_name, b.file_path, ah.cosine_dist
            FROM ann_hnsw ah
            JOIN blobs b ON b.id = ah.id
            JOIN repositories r ON r.id = b.repository_id
            WHERE r.active_snapshot_id IS NULL
              AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
        ),
        ann_candidates AS (
            SELECT * FROM ann_expanded a ORDER BY a.cosine_dist ASC LIMIT GREATEST(60, $3 * 10)
        )
        SELECT c.id, c.repository_id, r.name AS project, c.file_name, c.file_path, (1 - c.cosine_dist) AS similarity
        FROM ann_candidates c
        JOIN blobs full_b ON full_b.id = c.id
        JOIN repositories r ON r.id = c.repository_id
        ORDER BY similarity DESC NULLS LAST
        LIMIT $3
    `;
    const semRes = await mock.query(unscopedSemanticSql, [vec, null, 10, 'snowflake-arctic-embed2']);
    const semIds = semRes.rows.map((r) => r.id);
    assert.ok(semIds.includes('sha-r4-active'), `Expected sha-r4-active in semantic results: ${semIds.join(', ')}`);
    assert.ok(semIds.includes('sha-r4-legacy'), `Expected sha-r4-legacy in semantic results: ${semIds.join(', ')}`);
    assert.ok(!semIds.includes('sha-r4-hidden'), `Unexpected sha-r4-hidden in semantic results: ${semIds.join(', ')}`);
    assert.ok(semRes.rows.every((r) => typeof r.similarity === 'number'));
    assert.ok(semRes.rows.filter((r) => expectedIds.includes(r.id)).every((r) => r.raw_dense_sim > 0.99));

    const unscopedHybridSql = `
        WITH dense_hnsw AS MATERIALIZED (
            SELECT b.id, (1 - (b.embedding <=> $1::vector)) AS dense_sim
            FROM blobs b
            WHERE b.embedding IS NOT NULL
              AND (b.embed_model IS NULL OR b.embed_model = $6)
              AND ($2::integer IS NULL)
            ORDER BY b.embedding <=> $1::vector ASC
            LIMIT GREATEST(150, $3 * 20)
        ),
        dense_expanded AS (
            SELECT dh.id, rf.repository_id, rf.file_path, rf.file_name, dh.dense_sim
            FROM dense_hnsw dh
            JOIN repo_files rf ON rf.blob_id = dh.id
            JOIN blobs b ON b.id = dh.id
            JOIN repositories r ON r.id = rf.repository_id
            WHERE r.active_snapshot_id IS NOT NULL
              AND rf.snapshot_id = r.active_snapshot_id
            UNION ALL
            SELECT dh.id, b.repository_id, b.file_path, b.file_name, dh.dense_sim
            FROM dense_hnsw dh
            JOIN blobs b ON b.id = dh.id
            JOIN repositories r ON r.id = b.repository_id
            WHERE r.active_snapshot_id IS NULL
              AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
        ),
        dense_matches AS (
            SELECT d.*, ROW_NUMBER() OVER (ORDER BY d.dense_sim DESC) AS dense_rank
            FROM dense_expanded d
            ORDER BY d.dense_sim DESC
            LIMIT GREATEST(60, $3 * 10)
        ),
        lexical_expanded AS (
            SELECT b.id, rf.repository_id, rf.file_path, rf.file_name, 1.0 AS bm25_score
            FROM repo_files rf
            JOIN blobs b ON b.id = rf.blob_id
            JOIN repositories r ON r.id = rf.repository_id
            WHERE r.active_snapshot_id IS NOT NULL
              AND rf.snapshot_id = r.active_snapshot_id
              AND ($2::integer IS NULL)
            UNION ALL
            SELECT b.id, b.repository_id, b.file_path, b.file_name, 1.0 AS bm25_score
            FROM blobs b
            JOIN repositories r ON r.id = b.repository_id
            WHERE r.active_snapshot_id IS NULL
              AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
              AND ($2::integer IS NULL)
        )
        SELECT * FROM dense_matches LIMIT $3
    `;
    const hybRes = await mock.query(unscopedHybridSql, [vec, null, 10, 'r4NeedleToken', '', 'snowflake-arctic-embed2']);
    const hybIds = hybRes.rows.map((r) => r.id);
    assert.ok(hybIds.includes('sha-r4-active'), `Expected sha-r4-active in hybrid results: ${hybIds.join(', ')}`);
    assert.ok(hybIds.includes('sha-r4-legacy'), `Expected sha-r4-legacy in hybrid results: ${hybIds.join(', ')}`);
    assert.ok(!hybIds.includes('sha-r4-hidden'), `Unexpected sha-r4-hidden in hybrid results: ${hybIds.join(', ')}`);
    assert.ok(hybRes.rows.every((r) => typeof r.similarity === 'number'));
    assert.ok(hybRes.rows.filter((r) => expectedIds.includes(r.id)).every((r) => r.dense_sim > 0.99 && r.bm25_score > 0));
});
