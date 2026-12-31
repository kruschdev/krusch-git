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
