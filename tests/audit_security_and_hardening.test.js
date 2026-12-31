import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { app } from '../server/index.js';
import { server as mcpServer } from '../server/mcp.js';
import { searchBlobs, resolveBlobContent } from '../server/git-engine.js';
import { parseDatabaseUrl } from '../config.js';
import { pool } from '../db/pool.js';
import { isEmbeddable, EMBEDDING_DIM } from '../lib/embedding.js';
import { OllamaQueue } from '../lib/llm-queue.js';
import {
    splitIdentifierSubtokens,
    buildExpandedEnglishQuery,
    extractQueryIdentifiers,
    findUnattestedIdentifiers,
    expandCodeGraphBridges
} from '../lib/graph-bridge.js';
import {
    resolveImportTargetDocId,
    isHydraGitEnabled,
    syncFileAstToHydraDb,
    searchHydraCodeBlobs,
    getHydraSymbolGraph
} from '../lib/hydradb-bridge.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

async function withHttpServer(fn) {
    const srv = http.createServer(app);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
        await fn(base);
    } finally {
        await new Promise((resolve) => srv.close(resolve));
    }
}

async function withMcpClient(fn) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const client = new Client({ name: 'audit-test-client', version: '1.0.0' }, { capabilities: {} });
    await client.connect(clientTransport);
    try {
        await fn(client);
    } finally {
        await client.close();
        await mcpServer.close();
    }
}

async function assertToolError(client, call, regex) {
    try {
        const res = await client.callTool(call);
        assert.ok(res.isError, `Expected tool error matching ${regex}, got success`);
        assert.match(res.content?.[0]?.text || '', regex);
    } catch (err) {
        assert.match(err.message, regex);
    }
}

test('Audit Batch 2: X-Forwarded-For spoofing, CORS CGNAT scope, malformed JSON, INT4 bounds, and repeated query params', async () => {
    await withHttpServer(async (base) => {
        // Multi-hop XFF with non-loopback origin or destination must be rejected
        for (const xff of ['203.0.113.42', '203.0.113.42, 127.0.0.1', '127.0.0.1, 198.51.100.5']) {
            const res = await fetch(`${base}/api/repos`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': xff },
                body: JSON.stringify({ name: 'xff-spoof-repo' })
            });
            assert.strictEqual(res.status, 403, `XFF "${xff}" must return 403`);
        }

        // CORS restricts 100.x to Tailscale CGNAT (100.64.0.0/10)
        const nonCgnat = await fetch(`${base}/api/config`, {
            headers: { Origin: 'http://100.20.0.1:4890' }
        });
        assert.strictEqual(nonCgnat.headers.get('access-control-allow-origin'), null);

        const tailscale = await fetch(`${base}/api/config`, {
            headers: { Origin: 'http://100.64.0.1:4890' }
        });
        assert.strictEqual(tailscale.headers.get('access-control-allow-origin'), 'http://100.64.0.1:4890');

        // Malformed JSON body maps to 400 (not 500)
        const badJson = await fetch(`${base}/api/repos`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{invalid-json'
        });
        assert.strictEqual(badJson.status, 400);

        // Strict positive INT4 parsing on repo IDs
        const trailingAlpha = await fetch(`${base}/api/repos/12abc/tree`);
        assert.strictEqual(trailingAlpha.status, 400);

        const int4Overflow = await fetch(`${base}/api/repos/9999999999999/tree`);
        assert.strictEqual(int4Overflow.status, 400);

        // Invalid search type returns 400
        const badType = await fetch(`${base}/api/search?q=test&type=bogus`);
        assert.strictEqual(badType.status, 400);

        // Repeated Express 5 query parameters do not crash with 500
        const repeated = await fetch(`${base}/api/search?q=hermetic&q=second&type=keyword&type=semantic&limit=3`);
        assert.strictEqual(repeated.status, 200);
        const repeatedData = await repeated.json();
        assert.ok(Array.isArray(repeatedData));
    });
});

test('Audit Batch 2: MCP blocks sensitive files, projects escape, slash repo names, and validates search args', async () => {
    await withMcpClient(async (client) => {
        for (const sensitivePath of ['.env', '.env.local', 'certs/server.pem', 'keys/id_rsa', 'foo/bar.key']) {
            await assertToolError(client, {
                name: 'krusch_git_read_blob',
                arguments: { repo: 'krusch-git', file_path: sensitivePath }
            }, /sensitive file path/i);
        }

        await assertToolError(client, {
            name: 'krusch_git_read_blob',
            arguments: { repo: 'projects', file_path: 'krusch-git/package.json' }
        }, /not found|escapes|denied/i);

        await assertToolError(client, {
            name: 'krusch_git_read_blob',
            arguments: { repo: 'krusch-git/sub', file_path: 'package.json' }
        }, /invalid repository name/i);

        await assertToolError(client, {
            name: 'krusch_git_semantic_search',
            arguments: { query: 'test', search_type: null }
        }, /search_type/i);

        const fracRes = await client.callTool({
            name: 'krusch_git_semantic_search',
            arguments: { query: 'hashContent', search_type: 'keyword', limit: 2.9 }
        });
        assert.ok(!fracRes.isError, 'Fractional limit should be truncated cleanly');
    });
});

test('Audit Batch 2: MCP krusch_git_read_tree scopes tree lookups to resolvedRepoId', async () => {
    const repoA = await pool.query(`INSERT INTO repositories (name, description) VALUES ($1, 'A') RETURNING id`, [`audit-tree-a-${Date.now()}`]);
    const repoB = await pool.query(`INSERT INTO repositories (name, description) VALUES ($1, 'B') RETURNING id`, [`audit-tree-b-${Date.now()}`]);
    const idA = repoA.rows[0].id;
    const idB = repoB.rows[0].id;
    const treeBId = `treeb${Date.now()}`.padEnd(40, '0').slice(0, 40);
    const blobBId = `blobb${Date.now()}`.padEnd(40, '0').slice(0, 40);

    try {
        await pool.query(`INSERT INTO trees (id, repository_id) VALUES ($1, $2)`, [treeBId, idB]);
        await pool.query(
            `INSERT INTO blobs (id, repository_id, size, storage_mode, file_name, file_path) VALUES ($1, $2, 10, 'pointer', 'secret-b.js', 'secret-b.js')`,
            [blobBId, idB]
        );
        await pool.query(
            `INSERT INTO tree_entries (tree_id, name, type, object_id) VALUES ($1, 'secret-b.js', 'blob', $2)`,
            [treeBId, blobBId]
        );

        await withMcpClient(async (client) => {
            const res = await client.callTool({
                name: 'krusch_git_read_tree',
                arguments: { repository_id: idA, tree_sha: treeBId }
            });
            const text = res.content?.[0]?.text || '';
            assert.ok(!text.includes('secret-b.js'), 'Repo A must not read Repo B tree entries');
            assert.match(text, /empty or does not exist/i);
        });
    } finally {
        await pool.query(`DELETE FROM repositories WHERE id = ANY($1::int[])`, [[idA, idB]]);
    }
});

test('Audit Batch 2: parseDatabaseUrl decodes credentials, searchBlobs validates vector/INT4, and 42703 does not latch mock mode', async () => {
    const parsed = parseDatabaseUrl('postgres://user%20name:p%40ss%3Aword@db.internal:5433/my%2Ddb');
    assert.strictEqual(parsed.user, 'user name');
    assert.strictEqual(parsed.password, 'p@ss:word');
    assert.strictEqual(parsed.database, 'my-db');
    assert.strictEqual(parsed.port, 5433);

    await assert.rejects(
        () => searchBlobs([1, 2, 3], 5, null),
        TypeError
    );
    const badVec = new Array(EMBEDDING_DIM).fill(0);
    badVec[0] = Number.NaN;
    await assert.rejects(
        () => searchBlobs(badVec, 5, null),
        TypeError
    );
    await assert.rejects(
        () => searchBlobs('hello', 5, '9999999999999', { search_type: 'keyword' }),
        TypeError
    );

    // 42703 column-missing error must not permanently latch mock fallback
    await assert.rejects(
        () => pool.query('SELECT definitely_nonexistent_col_audit_xyz FROM repositories LIMIT 1')
    );
    const okRes = await pool.query('SELECT 1 AS alive');
    assert.strictEqual(Number(okRes.rows[0].alive), 1);
});

test('Audit Batch 3: embedding .env exclusion and OllamaQueue concurrency/trailing-slash clamping', () => {
    assert.strictEqual(isEmbeddable('.env'), false);
    assert.strictEqual(isEmbeddable('.js'), true);

    const q = new OllamaQueue({
        endpoints: ['http://127.0.0.1:11434///'],
        concurrencyPerNode: 0
    });
    assert.ok(q.concurrency >= 1);
    assert.strictEqual(q.endpoints[0], 'http://127.0.0.1:11434');
});

test('Audit Batch 3: graph-bridge ReDoS immunity, acronym split, ./ matching, and explicit seed_path enforcement', async () => {
    const start = Date.now();
    const upperStress = 'A'.repeat(40000) + '!';
    splitIdentifierSubtokens(upperStress);
    buildExpandedEnglishQuery(upperStress);
    extractQueryIdentifiers('a_' + 'a_'.repeat(10000) + '!');
    assert.ok(Date.now() - start < 250, 'graph-bridge regexes must run in linear time');

    const parts = splitIdentifierSubtokens('getURLParser');
    assert.ok(parts.includes('url'), `Expected 'url' subtoken in ${JSON.stringify(parts)}`);
    assert.ok(parts.includes('parser'));

    assert.deepStrictEqual(
        findUnattestedIdentifiers('./server/index.js', [{ file_path: 'server/index.js' }]),
        []
    );

    // Explicit seed_path that does not match any Hop-1 seed must be skipped, not attributed to seeds[0]
    const hop1 = [{ id: 's1', repository_id: 1, file_path: 'src/a.js', summary: 'alpha', similarity: 0.9 }];
    const bridged = await expandCodeGraphBridges(hop1, 'alpha missingtoken', {
        repositoryId: 1,
        limit: 5,
        queryFn: async () => ({
            rows: [{
                id: 'n1',
                repository_id: 1,
                file_path: 'src/b.js',
                seed_path: 'src/unlisted-seed.js',
                summary: 'missingtoken helper',
                edge_source_path: 'src/unlisted-seed.js',
                target_path: './b.js'
            }]
        })
    });
    assert.strictEqual(bridged.length, 1);
    assert.strictEqual(bridged[0].id, 's1');
});

test('Audit Batch 3: hydradb-bridge traversal rejection, trimmed key, additional_metadata roundtrip, and symbols array', async () => {
    assert.strictEqual(resolveImportTargetDocId('repo', 'a/b.js', '../../etc/passwd'), null);
    assert.strictEqual(resolveImportTargetDocId('repo', 'a/b.js', '.'), null);
    assert.strictEqual(resolveImportTargetDocId('repo', 'a/b.js', './c.js'), 'repo::a/c.js');
    assert.strictEqual(isHydraGitEnabled({ apiKey: '   ' }), false);

    let capturedItem = null;
    const fakeHydra = {
        isConfigured: () => true,
        async ingestAppKnowledge(items) {
            capturedItem = items[0];
            return { ok: true };
        },
        async queryContext() {
            return {
                chunks: [{
                    id: capturedItem.id,
                    text: capturedItem.text,
                    score: 0.88,
                    additional_metadata: capturedItem.additional_metadata
                }]
            };
        }
    };

    const syncRes = await syncFileAstToHydraDb({
        repoName: 'krusch-git',
        relativePath: 'lib/sample.js',
        sha: 'abc123',
        summary: 'Sample module',
        symbols: [{ name: 'fnA', type: 'function', startLine: 1, endLine: 3 }],
        imports: [{ targetPath: './helper.js', relation: 'imports', symbols: 'foo, bar' }],
        hydraClient: fakeHydra
    });
    assert.strictEqual(syncRes.synced, true);
    assert.ok(capturedItem.additional_metadata);
    const parsedImports = JSON.parse(capturedItem.additional_metadata.imports_json);
    assert.deepStrictEqual(parsedImports[0].symbols, ['foo', 'bar']);

    const hits = await searchHydraCodeBlobs('Sample', 3, 'krusch-git', { hydraClient: fakeHydra });
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].file_path, 'lib/sample.js');
    assert.strictEqual(hits[0].id, 'abc123');
});

test('Audit Batch 3: bin/cli.js supports --help and --version cleanly', async () => {
    const cliPath = path.join(REPO_ROOT, 'bin', 'cli.js');
    const helpRes = await execFileAsync(process.execPath, [cliPath, '--help'], { timeout: 5000 });
    assert.match(helpRes.stdout, /Usage: krusch-git/i);

    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    const verRes = await execFileAsync(process.execPath, [cliPath, '--version'], { timeout: 5000 });
    assert.strictEqual(verRes.stdout.trim(), pkg.version);
});

test('Audit Delta: sensitive blob guards, DB file_name bypass, boolean repo_id, HydraDB metadata fallback, and invalid DATABASE_URL', async () => {
    // 1. resolveBlobContent rejects sensitive file_path and file_name
    const sensPathRes = await resolveBlobContent({
        id: 'sens-1',
        storage_mode: 'inline',
        file_path: '.secrets/config.json',
        file_name: 'config.json',
        content: Buffer.from('SECRET')
    });
    assert.strictEqual(sensPathRes, null);

    const sensNameRes = await resolveBlobContent({
        id: 'sens-2',
        storage_mode: 'inline',
        file_path: null,
        file_name: '.env.production',
        content: Buffer.from('SECRET')
    });
    assert.strictEqual(sensNameRes, null);

    // 2. HTTP GET /api/blobs/:id returns 403 without leaking summary, and MCP blocks benign file_name lookup
    const repoRes = await pool.query(
        `INSERT INTO repositories (name, description) VALUES ($1, 'Delta test') RETURNING id`,
        [`audit-delta-${Date.now()}`]
    );
    const repoId = repoRes.rows[0].id;
    const blobId = `sensb${Date.now()}`.padEnd(40, '0').slice(0, 40);

    try {
        await pool.query(
            `INSERT INTO blobs (id, repository_id, size, storage_mode, file_name, file_path, summary)
             VALUES ($1, $2, 16, 'pointer', 'config.json', '.secrets/config.json', 'TOP_SECRET_SUMMARY')`,
            [blobId, repoId]
        );

        await withHttpServer(async (base) => {
            const res = await fetch(`${base}/api/blobs/${blobId}`);
            assert.strictEqual(res.status, 403);
            const body = await res.text();
            assert.ok(!body.includes('TOP_SECRET_SUMMARY'));
        });

        await withMcpClient(async (client) => {
            // Benign file_path matching DB row's file_name must still be blocked
            await assertToolError(client, {
                name: 'krusch_git_read_blob',
                arguments: { repository_id: repoId, file_path: 'config.json' }
            }, /sensitive file path/i);

            // Boolean repository_id: true must NOT coerce to repository ID 1
            await assertToolError(client, {
                name: 'krusch_git_read_tree',
                arguments: { repository_id: true }
            }, /required/i);
            await assertToolError(client, {
                name: 'krusch_git_semantic_search',
                arguments: { query: 'test', repository_id: true, search_type: 'keyword' }
            }, /not found/i);
        });
    } finally {
        await pool.query(`DELETE FROM repositories WHERE id = $1`, [repoId]);
    }

    // 3. HydraDB pickChunkMeta ignores empty additional_metadata: {} and guards non-array JSON
    const fakeHydra = {
        isConfigured: () => true,
        async queryContext() {
            return {
                chunks: [{
                    id: 'krusch-git::src/demo.js',
                    text: 'demo',
                    score: 0.9,
                    additional_metadata: {},
                    metadata: {
                        repo: 'krusch-git',
                        file_path: 'src/demo.js',
                        blob_id: 'demo-blob-1',
                        symbols_json: '{}',
                        imports_json: 'null'
                    }
                }]
            };
        }
    };
    const hits = await searchHydraCodeBlobs('demo', 3, 'krusch-git', { hydraClient: fakeHydra });
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].id, 'demo-blob-1');
    assert.strictEqual(hits[0].file_path, 'src/demo.js');

    const graph = await getHydraSymbolGraph('src/demo.js', 'krusch-git', { hydraClient: fakeHydra });
    assert.deepStrictEqual(graph.symbols, []);
    assert.deepStrictEqual(graph.imports, []);

    // 4. Invalid / non-postgres DATABASE_URL leaves connectionString undefined and falls back cleanly
    const { stdout } = await execFileAsync(
        process.execPath,
        [
            '--input-type=module',
            '-e',
            `import { config } from './config.js'; console.log(JSON.stringify({ cs: config.db.connectionString ?? null, host: config.db.host }));`
        ],
        {
            cwd: REPO_ROOT,
            env: {
                ...process.env,
                DATABASE_URL: 'http://invalid.test:99999/bad',
                PG_CONNECTION_STRING: '',
                DB_HOST: 'fallback.local'
            },
            timeout: 5000
        }
    );
    const cfgOut = JSON.parse(stdout.trim());
    assert.strictEqual(cfgOut.cs, null);
    assert.strictEqual(cfgOut.host, 'fallback.local');
});

after(async () => {
    await pool.end();
});
