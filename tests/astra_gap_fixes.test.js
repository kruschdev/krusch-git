import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { app } from '../server/index.js';
import { server as mcpServer } from '../server/mcp.js';
import {
    searchBlobs,
    searchSymbols,
    getSymbolsForBlob,
    getSymbolGraph,
    resolveBlobContent
} from '../server/git-engine.js';
import { hashContent } from '../lib/hash.js';
import { pool } from '../db/pool.js';
import { migrateEligibleBlobs } from '../scripts/migrate_to_pointer.js';
import { migrateVectorColumn } from '../scripts/migrate_to_1024.js';
import { createChairVerifierPool } from '../config/ollama.js';
import { buildHomelabTagQuery } from '../scripts/generate_homelab_tags.js';
import { extractHybridSymbolsAndImports } from '../lib/treesitter-chunker.js';
import { sanitizeGitRemoteUrl } from '../scripts/scaffold_nesting_dolls.js';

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

test('P0-01: migrate_to_pointer defaults to dry-run and converts only matching-SHA local full rows', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-ptr-'));
    const projectsRoot = path.join(tmpDir, 'projects');
    const repoDir = path.join(projectsRoot, 'demo-repo');
    await fs.mkdir(repoDir, { recursive: true });

    const matchBuf = Buffer.from('export const ok = 1;\n');
    const matchSha = hashContent(matchBuf);
    await fs.writeFile(path.join(repoDir, 'match.js'), matchBuf);

    const mismatchBuf = Buffer.from('old content');
    const mismatchSha = hashContent(mismatchBuf);
    await fs.writeFile(path.join(repoDir, 'changed.js'), Buffer.from('new content'));

    const directBuf = Buffer.from('history');
    const directSha = hashContent(directBuf);

    const rows = [
        { id: matchSha, repository_id: 1, repo_name: 'demo-repo', file_path: 'match.js', file_name: 'match.js', storage_mode: 'full', content_size: matchBuf.length },
        { id: mismatchSha, repository_id: 1, repo_name: 'demo-repo', file_path: 'changed.js', file_name: 'changed.js', storage_mode: 'full', content_size: mismatchBuf.length },
        { id: 'f'.repeat(40), repository_id: 1, repo_name: 'demo-repo', file_path: 'missing.js', file_name: 'missing.js', storage_mode: 'full', content_size: 10 },
        { id: directSha, repository_id: 1, repo_name: 'demo-repo', file_path: 'hist.js', file_name: 'hist.js', storage_mode: 'direct', content_size: directBuf.length }
    ];

    const updatedIds = [];
    const dryRun = await migrateEligibleBlobs({
        apply: false,
        projectsRoot,
        monorepoRoot: tmpDir,
        queryFn: async () => ({ rows }),
        connectFn: async () => { throw new Error('dry-run must not connect'); }
    });
    assert.strictEqual(dryRun.verifiedCount, 1);
    assert.strictEqual(dryRun.migrated, 0);
    assert.strictEqual(dryRun.skippedMismatch, 1);
    assert.strictEqual(dryRun.skippedMissing, 1);
    assert.strictEqual(dryRun.skippedIneligible, 1);

    const applied = await migrateEligibleBlobs({
        apply: true,
        projectsRoot,
        monorepoRoot: tmpDir,
        queryFn: async () => ({ rows }),
        connectFn: async () => ({
            query: async (sql, params) => {
                if (sql.includes('UPDATE blobs')) {
                    updatedIds.push(...params[0]);
                    return { rowCount: params[0].length };
                }
                return { rows: [], rowCount: 0 };
            },
            release: () => {}
        })
    });
    assert.strictEqual(applied.migrated, 1);
    assert.deepStrictEqual(updatedIds, [matchSha]);

    await fs.rm(tmpDir, { recursive: true, force: true });
});

test('P0-02: migrate_to_1024 no-ops when already vector(1024) and refuses unforced drop of non-1024 vectors', async () => {
    const executed = [];
    const res1024 = await migrateVectorColumn({
        client: {
            query: async (sql) => {
                executed.push(sql);
                return { rows: [{ col_type: 'vector(1024)' }] };
            }
        }
    });
    assert.strictEqual(res1024.status, 'already_1024');
    assert.ok(executed.every((s) => !/\b(DROP|ALTER)\b/i.test(s)));

    await assert.rejects(
        () => migrateVectorColumn({
            force: false,
            client: {
                query: async (sql) => {
                    if (sql.includes('pg_attribute')) return { rows: [{ col_type: 'vector(1536)' }] };
                    if (sql.includes('count(*)')) return { rows: [{ cnt: 12 }] };
                    throw new Error(`Unexpected DDL: ${sql}`);
                }
            }
        }),
        /Refusing to drop/i
    );
});

test('P0-04: searchBlobs, searchSymbols, getSymbolsForBlob, and getSymbolGraph suppress sensitive paths', async () => {
    const repoRes = await pool.query(`INSERT INTO repositories (name, description) VALUES ($1, 'Sens test') RETURNING id`, [`astra-sens-${Date.now()}`]);
    const repoId = repoRes.rows[0].id;
    const blobId = `asens${Date.now()}`.padEnd(40, '0').slice(0, 40);

    try {
        await pool.query(
            `INSERT INTO blobs (id, repository_id, size, storage_mode, file_name, file_path, summary)
             VALUES ($1, $2, 32, 'inline', '.env.prod', '.env.prod', 'SENSITIVE_MARKER_XYZ')`,
            [blobId, repoId]
        );
        await pool.query(
            `INSERT INTO code_symbols (blob_id, repository_id, file_path, symbol_name, symbol_type, start_line, end_line, signature, content)
             VALUES ($1, $2, '.env.prod', 'sensitiveTokenMarker', 'variable', 1, 1, 'SENSITIVE_MARKER_XYZ', 'SENSITIVE_MARKER_XYZ')`,
            [blobId, repoId]
        );

        const hits = await searchBlobs('SENSITIVE_MARKER_XYZ', 10, repoId, { search_type: 'keyword' });
        assert.strictEqual(hits.length, 0);

        const syms = await searchSymbols('sensitiveTokenMarker', 10, repoId, { semantic: false });
        assert.strictEqual(syms.length, 0);

        const blobSyms = await getSymbolsForBlob(blobId);
        assert.strictEqual(blobSyms.length, 0);

        const graph = await getSymbolGraph('.env.prod', repoId);
        assert.deepStrictEqual(graph.symbols, []);
        assert.deepStrictEqual(graph.imports, []);
        assert.deepStrictEqual(graph.dependents, []);
    } finally {
        await pool.query(`DELETE FROM repositories WHERE id = $1`, [repoId]);
    }
});

test('P1-02: buildHomelabTagQuery filters size after latest-per-file and resolveBlobContent verifies SHA-1', async () => {
    const { queryText } = buildHomelabTagQuery({});
    const ctePart = queryText.split('SELECT b.id, b.file_name')[0];
    const outerPart = queryText.split('SELECT b.id, b.file_name')[1];
    assert.ok(!ctePart.includes('b.size >= 40'), 'size filter must not live inside latest_blobs CTE');
    assert.ok(outerPart.includes('b.size >= 40') && outerPart.includes('b.size < 50000'));

    const realBuf = Buffer.from('verified content');
    const realSha = hashContent(realBuf);
    const okRes = await resolveBlobContent({
        id: realSha,
        storage_mode: 'inline',
        file_path: 'src/ok.js',
        file_name: 'ok.js',
        content: realBuf
    }, { verifyHash: true });
    assert.deepStrictEqual(okRes, realBuf);

    const badRes = await resolveBlobContent({
        id: 'a'.repeat(40),
        storage_mode: 'inline',
        file_path: 'src/ok.js',
        file_name: 'ok.js',
        content: realBuf
    }, { verifyHash: true });
    assert.strictEqual(badRes, null);
});

test('P1-05: CI=false does NOT enable deterministic mock embeddings', async () => {
    const { stdout } = await execFileAsync(
        process.execPath,
        [
            '--input-type=module',
            '-e',
            `
            globalThis.fetch = async () => ({
                ok: true,
                status: 200,
                json: async () => ({ embeddings: [Array(1024).fill(0.25)] })
            });
            const { getEmbedding } = await import('./lib/embedding.js');
            const vec = await getEmbedding('live check', 1, { model: 'snowflake-arctic-embed2' });
            console.log(JSON.stringify({ first: vec?.[0] ?? null }));
            `
        ],
        {
            cwd: REPO_ROOT,
            env: {
                ...process.env,
                CI: 'false',
                NODE_ENV: 'production',
                MOCK_EMBEDDINGS: '',
                NODE_TEST_CONTEXT: ''
            },
            timeout: 5000
        }
    );
    const parsed = JSON.parse(stdout.trim().split('\n').pop());
    assert.strictEqual(parsed.first, 0.25);
});

test('P1-06: Q4-only verifier pool makes zero generation calls when /slots reports busy', async () => {
    let completionsCalls = 0;
    const fakeFetch = async (url) => {
        if (String(url).includes('/slots')) {
            return {
                ok: true,
                json: async () => [{ is_processing: true }]
            };
        }
        completionsCalls++;
        return { ok: true, json: async () => ({ choices: [] }) };
    };

    const verifier = createChairVerifierPool({
        systemOne: { enabled: false },
        secondChair: { enabled: true, endpoint: 'http://chair2.test:18080', model: 'qwen4', minGroundedProb: 0.7 },
        yieldBackoffMs: 0,
        fetchImpl: fakeFetch
    });

    const res = await verifier.verify({ summary: 'Test', tags: ['test'], content: 'const x = 1;' });
    assert.strictEqual(res.approved, false);
    assert.strictEqual(res.reason, 'second_chair_busy');
    assert.strictEqual(completionsCalls, 0);
    assert.strictEqual(verifier.stats().secondChairYielded, 1);
});

test('P1-10: REST /api read endpoints require loopback or valid API key', async () => {
    const prevKey = process.env.KRUSCH_GIT_API_KEY;
    process.env.KRUSCH_GIT_API_KEY = 'astra-test-secret-key';
    try {
        await withHttpServer(async (base) => {
            // /api/health and /api/config remain reachable
            const cfgRes = await fetch(`${base}/api/config`, {
                headers: { 'X-Forwarded-For': '203.0.113.55' }
            });
            assert.strictEqual(cfgRes.status, 200);

            // Unauthenticated remote reads are denied with 403
            for (const p of ['/api/repos', '/api/search?q=test&type=keyword']) {
                const denied = await fetch(`${base}${p}`, {
                    headers: { 'X-Forwarded-For': '203.0.113.55' }
                });
                assert.strictEqual(denied.status, 403, `${p} must return 403 for unauthenticated remote request`);
            }

            // Valid API key authorizes remote read
            const authed = await fetch(`${base}/api/repos`, {
                headers: {
                    'X-Forwarded-For': '203.0.113.55',
                    'Authorization': 'Bearer astra-test-secret-key'
                }
            });
            assert.strictEqual(authed.status, 200);
        });
    } finally {
        if (prevKey === undefined) delete process.env.KRUSCH_GIT_API_KEY;
        else process.env.KRUSCH_GIT_API_KEY = prevKey;
    }
});

test('P1-11 & P2-07: packaging allowlist includes config/, Dockerfile copies lib/ and config/, remote URL sanitization strips creds', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf-8'));
    assert.ok(pkg.files.includes('config'), 'package.json files must include config');

    const dockerfile = await fs.readFile(path.join(REPO_ROOT, 'Dockerfile'), 'utf-8');
    assert.match(dockerfile, /COPY lib\/ \.\/lib\//);
    assert.match(dockerfile, /COPY config\/ \.\/config\//);
    assert.ok(!dockerfile.includes('config.json'), 'Dockerfile must not require gitignored config.json');

    const makefile = await fs.readFile(path.join(REPO_ROOT, 'Makefile'), 'utf-8');
    assert.match(makefile, /docker-compose exec app sh/);

    assert.strictEqual(
        sanitizeGitRemoteUrl('https://alice:s3cr3t@github.com/org/repo.git'),
        'https://github.com/org/repo.git'
    );
});

test('P2-03: extractHybridSymbolsAndImports extracts combined ES imports and merges duplicate target symbols', () => {
    const src = [
        "import DefaultMod, { alpha, beta as betaAlias } from './mod.js';",
        "import { gamma } from './mod.js';"
    ].join('\n');
    const res = extractHybridSymbolsAndImports(src, 'src/example.js');
    const modEdges = res.imports.filter((i) => i.targetPath === './mod.js');
    assert.strictEqual(modEdges.length, 1);
    for (const sym of ['DefaultMod', 'alpha', 'beta', 'gamma']) {
        assert.ok(modEdges[0].symbols.includes(sym), `Expected symbol '${sym}' in ${JSON.stringify(modEdges[0].symbols)}`);
    }
});

test('P2-05: MCP krusch_git_read_blob enforces repository_id when blob_id is supplied', async () => {
    const repoA = await pool.query(`INSERT INTO repositories (name, description) VALUES ($1, 'A') RETURNING id`, [`astra-scope-a-${Date.now()}`]);
    const repoB = await pool.query(`INSERT INTO repositories (name, description) VALUES ($1, 'B') RETURNING id`, [`astra-scope-b-${Date.now()}`]);
    const idA = repoA.rows[0].id;
    const idB = repoB.rows[0].id;
    const blobB = `ascp${Date.now()}`.padEnd(40, '0').slice(0, 40);

    try {
        await pool.query(
            `INSERT INTO blobs (id, repository_id, size, storage_mode, file_name, file_path, content)
             VALUES ($1, $2, 12, 'inline', 'b.js', 'src/b.js', $3)`,
            [blobB, idB, Buffer.from('const b = 1;')]
        );

        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await mcpServer.connect(serverTransport);
        const client = new Client({ name: 'astra-scope-client', version: '1.0.0' }, { capabilities: {} });
        await client.connect(clientTransport);
        try {
            let errMsg = '';
            try {
                const res = await client.callTool({
                    name: 'krusch_git_read_blob',
                    arguments: { blob_id: blobB, repository_id: idA }
                });
                assert.ok(res.isError);
                errMsg = res.content?.[0]?.text || '';
            } catch (err) {
                errMsg = err.message;
            }
            assert.match(errMsg, /does not belong to repository/i);
        } finally {
            await client.close();
            await mcpServer.close();
        }
    } finally {
        await pool.query(`DELETE FROM repositories WHERE id = ANY($1::int[])`, [[idA, idB]]);
    }
});

after(async () => {
    await pool.end();
});
