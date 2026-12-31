import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

process.env.KRUSCH_EPHEMERAL = '1';
process.env.SKIP_LLM_SUMMARY = 'true';

import {
    seedLegacyBaselineSnapshotIfNeeded,
    populateSymbolsAndEdges as syncPopulateSymbolsAndEdges,
    insertBlob,
    generateInlineSummary,
    snapshotDirectory
} from '../scripts/sync_to_pg.js';
import {
    populateSymbolsAndEdges as importPopulateSymbolsAndEdges,
    resolveGitRepoToplevel,
    streamGitLogCommits
} from '../scripts/import_github.js';
import {
    parseArgs as parseHfArgs,
    buildHfApiUrl,
    fetchDatasetRows,
    buildSanitizedDatasetFilename,
    ensureDatasetPublishedSnapshot,
    processRow as processHfRow
} from '../scripts/import_hf_dataset.js';
import {
    CONFIG_PATH as EXT_CONFIG_PATH,
    CACHE_DIR as EXT_CACHE_DIR,
    SYNC_SCRIPT as EXT_SYNC_SCRIPT,
    MAX_CHUNK_BYTES,
    fetchUrl as fetchExternalUrl,
    chunkMarkdown,
    runSyncToPg,
    removeCacheDirSafely
} from '../scripts/sync_external_docs.js';
import {
    SCAFFOLD_MARKER,
    canWriteWorkflowFile,
    generateClose,
    generateContinue,
    scaffoldProjectWorkflows
} from '../scripts/scaffold_nesting_dolls.js';
import {
    parseSyncAllArgs,
    resolveSingleProjectTask,
    runSyncScriptStreaming
} from '../scripts/sync_all_projects.js';
import {
    detectRepoFilesTable as backfillDetectRepoFiles,
    dedupeRowsByBlobId,
    readFallbackBlobText,
    updateBlobEmbeddingGuarded
} from '../scripts/backfill_embeddings.js';
import {
    parseMaxSize,
    detectRepoFilesTable as externalBackfillDetectRepoFiles,
    buildExternalBackfillQuery
} from '../scripts/backfill_external.js';
import {
    classifyTagOutcome as classifyHomelabTagOutcome,
    detectRepoFilesTable as homelabTagDetectRepoFiles,
    buildHomelabTagQuery
} from '../scripts/generate_homelab_tags.js';
import {
    classifyTagOutcome as classifyExternalTagOutcome,
    detectRepoFilesTable as externalTagDetectRepoFiles,
    buildExternalTagQuery
} from '../scripts/generate_tags.js';
import { runParallelTaggers } from '../scripts/parallel_tagger.js';
import { migrateEligibleBlobs } from '../scripts/migrate_to_pointer.js';
import { migrateVectorColumn } from '../scripts/migrate_to_1024.js';
import { ollamaQueue } from '../lib/embedding.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeFakeSpawn(handler) {
    return (cmd, args, opts) => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.killed = false;
        child.pid = Math.floor(Math.random() * 10000) + 1000;
        child.kills = [];
        child.kill = (sig = 'SIGTERM') => {
            child.killed = true;
            child.kills.push(sig);
            queueMicrotask(() => child.emit('close', null, sig));
            return true;
        };
        queueMicrotask(() => handler({ cmd, args, opts, child }));
        return child;
    };
}

test('Lens3 #1: seedLegacyBaselineSnapshotIfNeeded protects populated legacy repos and skips brand-new empty repos', async () => {
    const makePool = ({ hasLegacyBlobs, hasSnapshots = false, activeSnapshotId = null }) => {
        const queries = [];
        const released = [];
        const client = {
            async query(sql, params) {
                queries.push({ sql, params });
                if (/FROM repositories WHERE id = \$1 AND active_snapshot_id IS NULL/i.test(sql)) {
                    return { rows: activeSnapshotId === null ? [{ id: params[0] }] : [] };
                }
                if (/FROM repo_snapshots WHERE repository_id = \$1/i.test(sql)) {
                    return { rows: hasSnapshots ? [{ '?column?': 1 }] : [] };
                }
                if (/FROM blobs WHERE repository_id = \$1 AND file_path IS NOT NULL/i.test(sql)) {
                    return { rows: hasLegacyBlobs ? [{ '?column?': 1 }] : [] };
                }
                if (/INSERT INTO repo_snapshots[\s\S]*SELECT/i.test(sql)) {
                    return { rows: [] };
                }
                if (/INSERT INTO repo_snapshots[\s\S]*VALUES/i.test(sql)) {
                    return { rows: [{ id: 99 }] };
                }
                return { rows: [], rowCount: 1 };
            },
            release(err) {
                released.push(err);
            }
        };
        return { pool: { async connect() { return client; } }, queries, released };
    };

    // Brand-new empty repo -> must NOT seed a baseline snapshot
    const emptyMock = makePool({ hasLegacyBlobs: false });
    const emptyRes = await seedLegacyBaselineSnapshotIfNeeded(emptyMock.pool, 10);
    assert.equal(emptyRes, null);
    assert.ok(!emptyMock.queries.some((q) => /INSERT INTO repo_snapshots/i.test(q.sql)));
    assert.equal(emptyMock.released[0], undefined);

    // Repo with existing snapshots -> must NOT re-seed
    const managedMock = makePool({ hasLegacyBlobs: true, hasSnapshots: true });
    const managedRes = await seedLegacyBaselineSnapshotIfNeeded(managedMock.pool, 11);
    assert.equal(managedRes, null);
    assert.ok(!managedMock.queries.some((q) => /INSERT INTO repo_snapshots/i.test(q.sql)));

    // Populated legacy repo -> MUST seed baseline published snapshot, repo_files, repo_trees, active_snapshot_id
    const legacyMock = makePool({ hasLegacyBlobs: true });
    const legacyRes = await seedLegacyBaselineSnapshotIfNeeded(legacyMock.pool, 12);
    assert.equal(legacyRes, 99);
    assert.ok(legacyMock.queries.some((q) => /INSERT INTO repo_files/i.test(q.sql)));
    assert.ok(legacyMock.queries.some((q) => /INSERT INTO repo_trees/i.test(q.sql)));
    assert.ok(legacyMock.queries.some((q) => /UPDATE repositories SET active_snapshot_id = \$2/i.test(q.sql) && q.params[1] === 99));
});

test('Lens3 #2: symbol embeddings & non-empty symbol_spine are preserved; empty replacements clear stale AST', async () => {
    const sha = 'a'.repeat(40);
    const vecText = '[0.1,0.2,0.3]';
    const captureQueries = (existingRows) => {
        const calls = [];
        const client = {
            async query(sql, params) {
                calls.push({ sql, params });
                if (/SELECT blob_id, symbol_hash/i.test(sql)) {
                    return { rows: existingRows };
                }
                return { rows: [], rowCount: 1 };
            },
            release() {}
        };
        return { poolImpl: { async connect() { return client; } }, calls };
    };

    const existingSym = {
        blob_id: sha,
        symbol_hash: 'hash-alpha',
        symbol_name: 'alpha',
        symbol_type: 'function',
        start_line: 1,
        embedding: vecText,
        embed_model: 'snowflake-arctic-embed2'
    };
    const existingFallbackSym = {
        blob_id: sha,
        symbol_hash: 'old-hash',
        symbol_name: 'beta',
        symbol_type: 'function',
        start_line: 10,
        embedding: '[0.4,0.5,0.6]',
        embed_model: 'bge-large'
    };

    // sync_to_pg.populateSymbolsAndEdges
    const syncCap = captureQueries([existingSym, existingFallbackSym]);
    await syncPopulateSymbolsAndEdges(
        sha,
        7,
        Buffer.from('export function alpha() {}\nexport function beta() {}\n'),
        'src/ab.js',
        '.js',
        {
            poolImpl: syncCap.poolImpl,
            embedSymbols: false,
            extractFn: () => ({
                symbols: [
                    { name: 'alpha', type: 'function', startLine: 1, endLine: 2, signature: 'alpha()', content: 'fn alpha', symbol_hash: 'hash-alpha' },
                    { name: 'beta', type: 'function', startLine: 10, endLine: 12, signature: 'beta()', content: 'fn beta', symbol_hash: 'new-hash' }
                ],
                imports: []
            })
        }
    );

    const syncSpineUpdate = syncCap.calls.find((c) => /UPDATE blobs SET symbol_spine/i.test(c.sql));
    assert.ok(syncSpineUpdate);
    assert.match(syncSpineUpdate.sql, /COALESCE\(NULLIF\(\$2,\s*''\),\s*symbol_spine\)/i);

    const syncInsert = syncCap.calls.find((c) => /INSERT INTO code_symbols/i.test(c.sql));
    assert.ok(syncInsert);
    assert.match(syncInsert.sql, /embedding,\s*embed_model/i);
    assert.ok(syncInsert.params.includes(vecText), 'Primary (blob_id, symbol_hash) embedding must be preserved');
    assert.ok(syncInsert.params.includes('[0.4,0.5,0.6]'), 'Fallback identity embedding must be preserved');

    // import_github.populateSymbolsAndEdges
    const impCap = captureQueries([existingSym]);
    await importPopulateSymbolsAndEdges(
        sha,
        7,
        'src/a.js',
        [{ name: 'alpha', type: 'function', startLine: 1, endLine: 2, signature: 'alpha()', content: 'fn alpha', symbol_hash: 'hash-alpha' }],
        [],
        { poolImpl: impCap.poolImpl }
    );
    const impSpineUpdate = impCap.calls.find((c) => /UPDATE blobs SET symbol_spine/i.test(c.sql));
    assert.ok(impSpineUpdate);
    assert.match(impSpineUpdate.sql, /COALESCE\(NULLIF\(\$2,\s*''\),\s*symbol_spine\)/i);
    assert.equal(impSpineUpdate.params[1], 'alpha');

    const impInsert = impCap.calls.find((c) => /INSERT INTO code_symbols/i.test(c.sql));
    assert.ok(impInsert);
    assert.ok(impInsert.params.includes(vecText), 'import_github must preserve symbol embeddings');

    // Empty/whitespace-only replacement on existing-blob fast path must stage explicit empty AST
    const stagedAst = [];
    await insertBlob(
        7,
        Buffer.from('   \n\t  '),
        '/tmp/repo/src/empty.js',
        '/tmp/repo',
        undefined,
        'repo',
        {
            stageOnly: true,
            stagedAst,
            queryFn: async (sql) => {
                if (/SELECT id, embedding/i.test(sql)) {
                    return { rows: [{ id: sha, embedding: '[0.1]', embed_model: 'm', symbol_spine: 'oldSpine', summary: 's', content_is_null: true }] };
                }
                return { rows: [], rowCount: 1 };
            }
        }
    );
    assert.equal(stagedAst.length, 1);
    assert.deepEqual(stagedAst[0].symbols, []);
    assert.deepEqual(stagedAst[0].imports, []);
    assert.equal(stagedAst[0].symbolSpine, '');
});

test('Lens3 #3: snapshotDirectory synthetic commit SHA incorporates repositoryId and parentCommitId', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-lens3-commit-'));
    try {
        await fs.writeFile(path.join(tmpDir, 'index.js'), 'export const x = 1;\n', 'utf8');
        const captureCommitSha = async (repoId, parentId) => {
            let capturedSha = null;
            const queryFn = async (sql, params) => {
                if (/INSERT INTO repositories/i.test(sql)) return { rows: [{ id: repoId }] };
                if (/INSERT INTO repo_snapshots/i.test(sql)) return { rows: [{ id: 100 + repoId }] };
                if (/UPDATE repo_snapshots/i.test(sql)) return { rows: [{ id: 100 + repoId }] };
                if (/SELECT id, embedding/i.test(sql)) return { rows: [] };
                return { rows: [], rowCount: 1 };
            };
            const poolImpl = {
                async connect() {
                    return {
                        async query(sql, params) {
                            if (/FROM repositories WHERE id = \$1 AND active_snapshot_id IS NULL/i.test(sql)) return { rows: [] };
                            if (/SELECT 1 FROM repo_snapshots WHERE id = \$1/i.test(sql)) return { rows: [{ '?column?': 1 }] };
                            if (/SELECT commit_id FROM branches/i.test(sql)) return { rows: parentId ? [{ commit_id: parentId }] : [] };
                            if (/SELECT tree_id FROM commits/i.test(sql)) return { rows: [{ tree_id: '0'.repeat(40) }] };
                            if (/INSERT INTO commits/i.test(sql)) capturedSha = params[0];
                            if (/UPDATE repo_snapshots/i.test(sql)) return { rows: [{ id: params[0] }] };
                            return { rows: [], rowCount: 1 };
                        },
                        release() {}
                    };
                }
            };
            await snapshotDirectory(tmpDir, {
                repoName: `r${repoId}`,
                queryFn,
                poolImpl,
                embedCentroidFn: async () => [0.1, 0.2],
                embedSymbols: false
            });
            return capturedSha;
        };

        const shaRepo1 = await captureCommitSha(1, null);
        const shaRepo2 = await captureCommitSha(2, null);
        const shaRepo1Parent = await captureCommitSha(1, 'b'.repeat(40));
        assert.ok(shaRepo1 && shaRepo2 && shaRepo1Parent);
        assert.notEqual(shaRepo1, shaRepo2, 'Different repositoryIds must produce different synthetic commit SHAs');
        assert.notEqual(shaRepo1, shaRepo1Parent, 'Different parentCommitIds must produce different synthetic commit SHAs');
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test('Lens3 #4: import_github validates toplevel root, streams NUL/RS topo-order git log, and enforces source hardening', async () => {
    // Reject subdirectory invocation
    await assert.rejects(
        () => resolveGitRepoToplevel('/repo/sub', {
            execFileImpl: async () => ({ stdout: '/repo\n' }),
            realpathImpl: async (p) => p
        }),
        /Refusing subdirectory import/
    );
    const root = await resolveGitRepoToplevel('/repo', {
        execFileImpl: async () => ({ stdout: '/repo\n' }),
        realpathImpl: async (p) => p
    });
    assert.equal(root, '/repo');

    // Stream git log with NUL/RS delimiters, verifying --topo-order --reverse and >1MB payload safety
    const c1 = '1'.repeat(40);
    const c2 = '2'.repeat(40);
    const longMsg = `feat|pipe:${'x'.repeat(200_000)}`;
    let capturedArgs = null;
    const commits = await streamGitLogCommits('/repo', {
        spawnImpl: makeFakeSpawn(({ args, child }) => {
            capturedArgs = args;
            const rec1 = Buffer.from(`${c1}\0\0Alice\0init\x1e`, 'utf8');
            const rec2 = Buffer.from(`${c2}\0${c1} ${'3'.repeat(40)}\0Bob\0${longMsg}\x1e`, 'utf8');
            // Split across chunks mid-record to prove buffering works
            child.stdout.write(rec1.subarray(0, 20));
            child.stdout.write(rec1.subarray(20));
            child.stdout.write(rec2.subarray(0, 50));
            child.stdout.write(rec2.subarray(50));
            child.stdout.end();
            child.emit('close', 0, null);
        })
    });
    assert.deepEqual(capturedArgs, ['log', '--topo-order', '--reverse', '--format=%H%x00%P%x00%an%x00%s%x1e']);
    assert.equal(commits.length, 2);
    assert.equal(commits[0].parentHash, null);
    assert.equal(commits[1].parentHash, c1);
    assert.equal(commits[1].message, longMsg);

    // Check critical source invariants on import_github.js
    const src = await fs.readFile(path.join(PROJECT_ROOT, 'scripts/import_github.js'), 'utf8');
    assert.match(src, /storage_mode = 'inline'/);
    assert.match(src, /if \(branchName !== 'main'\)/);
    assert.match(src, /await initKruschGitTreeSitter\(\)/);
    assert.ok(!src.includes('Symbol extraction skipped'), 'HEAD AST extraction failures must propagate instead of staging []');
});

test('Lens3 #5: failed ROLLBACK passes rollbackErr to client.release(rollbackErr)', async () => {
    const rbErr = new Error('rollback boom');
    const makeFailingRollbackPool = () => {
        const released = [];
        const client = {
            async query(sql) {
                if (sql === 'ROLLBACK') throw rbErr;
                if (/SELECT blob_id/i.test(sql)) return { rows: [] };
                if (/DELETE FROM code_symbols/i.test(sql)) throw new Error('inner failure');
                if (/FROM pg_attribute/i.test(sql)) return { rows: [{ col_type: 'vector(768)' }] };
                if (/SELECT count/i.test(sql)) return { rows: [{ cnt: 5 }] };
                if (/UPDATE blobs/i.test(sql)) throw new Error('migrate failure');
                return { rows: [], rowCount: 1 };
            },
            release(err) {
                released.push(err);
            }
        };
        return { pool: { async connect() { return client; } }, client, released };
    };

    // sync_to_pg.populateSymbolsAndEdges
    const p1 = makeFailingRollbackPool();
    await assert.rejects(() => syncPopulateSymbolsAndEdges('a'.repeat(40), 1, Buffer.from('export const x=1;'), 'a.js', '.js', { poolImpl: p1.pool, extractFn: () => ({ symbols: [], imports: [] }) }), /inner failure/);
    assert.equal(p1.released[0], rbErr);

    // import_github.populateSymbolsAndEdges
    const p2 = makeFailingRollbackPool();
    await assert.rejects(() => importPopulateSymbolsAndEdges('a'.repeat(40), 1, 'a.js', [], [], { poolImpl: p2.pool }), /inner failure/);
    assert.equal(p2.released[0], rbErr);

    // migrate_to_pointer.migrateEligibleBlobs
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-lens3-ptr-'));
    try {
        const repoDir = path.join(tmpRoot, 'proj');
        await fs.mkdir(repoDir, { recursive: true });
        const content = Buffer.from('hello pointer world\n');
        const crypto = await import('node:crypto');
        const sha = crypto.createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
        await fs.writeFile(path.join(repoDir, 'file.txt'), content);

        const p3 = makeFailingRollbackPool();
        await assert.rejects(() => migrateEligibleBlobs({
            apply: true,
            projectsRoot: tmpRoot,
            monorepoRoot: tmpRoot,
            queryFn: async () => ({
                rows: [{ id: sha, repository_id: 1, repo_name: 'proj', file_path: 'file.txt', file_name: 'file.txt', storage_mode: 'full', content_size: content.length }]
            }),
            connectFn: () => p3.pool.connect()
        }), /migrate failure/);
        assert.equal(p3.released[0], rbErr);
    } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true });
    }

    // migrate_to_1024.migrateVectorColumn attaches rollbackError for caller release(rollbackErr)
    const p4 = makeFailingRollbackPool();
    let caughtErr = null;
    try {
        await migrateVectorColumn({ client: p4.client, force: false });
    } catch (err) {
        caughtErr = err;
    }
    assert.ok(caughtErr);
    assert.equal(caughtErr.rollbackError, rbErr);
    const migSrc = await fs.readFile(path.join(PROJECT_ROOT, 'scripts/migrate_to_1024.js'), 'utf8');
    assert.match(migSrc, /client\.release\(rollbackErr \|\| undefined\)/);
});

test('Lens3 #6: import_hf_dataset validates args, sanitizes bounded filenames, builds safe URLs, and upserts repo_files on dedup', async () => {
    assert.throws(() => parseHfArgs(['--limit', '0']), /Invalid --limit/);
    assert.throws(() => parseHfArgs(['--limit', '12abc']), /Invalid --limit/);
    assert.throws(() => parseHfArgs(['--concurrent', '-2']), /Invalid --concurrent/);
    assert.throws(() => parseHfArgs(['--offset', '-1']), /Invalid --offset/);
    const okArgs = parseHfArgs(['--dataset', 'org/ds', '--limit', '50', '--concurrent', '4', '--offset', '200']);
    assert.equal(okArgs.limit, 50);
    assert.equal(okArgs.concurrent, 4);
    assert.equal(okArgs.offset, 200);

    const apiUrl = buildHfApiUrl('org/ds', 'cfg/1', 'train&x=1', 10, 20);
    const parsedUrl = new URL(apiUrl);
    assert.equal(parsedUrl.searchParams.get('split'), 'train&x=1');

    let capturedSignal = null;
    await fetchDatasetRows('org/ds', 'default', 'train', 0, 5, {
        fetchImpl: async (_url, opts) => {
            capturedSignal = opts?.signal;
            return { ok: true, async json() { return { rows: [] }; } };
        }
    });
    assert.ok(capturedSignal instanceof AbortSignal);

    const longName = buildSanitizedDatasetFilename({
        id: '../evil/path/\0' + 'a'.repeat(400),
        rowIndex: 42,
        blobHash: 'abcdef1234567890'
    });
    assert.ok(longName.length <= 255);
    assert.ok(longName.endsWith('.md'));
    assert.ok(!longName.includes('/'));
    assert.ok(!longName.includes('..'));
    assert.ok(!longName.includes('\0'));
    assert.ok(longName.includes('r42_abcdef123456'));

    const hfQueries = [];
    const snap = await ensureDatasetPublishedSnapshot(async (sql, params) => {
        hfQueries.push({ sql, params });
        if (/to_regclass/i.test(sql)) return { rows: [{ tbl: 'repo_files' }] };
        if (/SELECT active_snapshot_id/i.test(sql)) return { rows: [{ active_snapshot_id: null }] };
        if (/INSERT INTO repo_snapshots/i.test(sql)) return { rows: [{ id: 77 }] };
        if (/UPDATE repositories/i.test(sql)) return { rows: [{ active_snapshot_id: 77 }] };
        return { rows: [] };
    }, 5);
    assert.deepEqual(snap, { hasRepoFiles: true, snapshotId: 77 });

    const rowQueries = [];
    const rowRes = await processHfRow(
        { text: 'existing shared content across datasets' },
        5,
        'org_ds',
        (r) => ({ text: r.text, id: 'dup_id' }),
        {
            rowIndex: 7,
            hasRepoFiles: true,
            snapshotId: 77,
            queryFn: async (sql, params) => {
                rowQueries.push({ sql, params });
                if (/SELECT id FROM blobs/i.test(sql)) return { rows: [{ id: 'existing' }] };
                return { rows: [], rowCount: 1 };
            }
        }
    );
    assert.equal(rowRes.status, 'deduped');
    assert.ok(rowQueries.some((q) => /INSERT INTO repo_files/i.test(q.sql)), 'Cross-dataset shared SHA must still upsert destination repo_files');

    // Failure propagates so Promise.allSettled tracks failedRows and exitCode=1
    await assert.rejects(
        () => processHfRow(
            { text: 'new content that fails embedding db write' },
            5,
            'org_ds',
            (r) => ({ text: r.text, id: 'err_id' }),
            {
                queryFn: async (sql) => {
                    if (/SELECT id FROM blobs/i.test(sql)) return { rows: [] };
                    throw new Error('db write boom');
                },
                embedFn: async () => [0.1, 0.2]
            }
        ),
        /db write boom/
    );
});

test('Lens3 #7: sync_external_docs resolves from import.meta.url, enforces HTTPS/redirects/byte ceiling/UTF-8, chunks <=450KiB, rejects symlinks, and spawns inline', async () => {
    assert.equal(EXT_CONFIG_PATH, path.join(PROJECT_ROOT, 'config/external_docs.json'));
    assert.equal(EXT_CACHE_DIR, path.join(PROJECT_ROOT, 'knowledge-cache'));
    assert.equal(EXT_SYNC_SCRIPT, path.join(PROJECT_ROOT, 'scripts/sync_to_pg.js'));

    // Reject non-HTTPS
    await assert.rejects(() => fetchExternalUrl('http://example.com/doc.md'), /Refusing non-HTTPS/);

    // Relative redirect + multi-byte UTF-8 split across chunks
    const rocket = Buffer.from('hello 🚀 world', 'utf8');
    const rocketIdx = rocket.indexOf(Buffer.from('🚀', 'utf8'));
    const seenUrls = [];
    const body = await fetchExternalUrl('https://example.com/start.md', {
        httpsGet: (urlObj, _opts, cb) => {
            seenUrls.push(urlObj.href);
            const req = new EventEmitter();
            req.destroy = (err) => { if (err) queueMicrotask(() => req.emit('error', err)); };
            queueMicrotask(() => {
                const res = new EventEmitter();
                res.resume = () => {};
                res.destroy = () => {};
                if (urlObj.pathname === '/start.md') {
                    res.statusCode = 302;
                    res.headers = { location: '/final.md' };
                    cb(res);
                } else {
                    res.statusCode = 200;
                    res.headers = {};
                    cb(res);
                    res.emit('data', rocket.subarray(0, rocketIdx + 2));
                    res.emit('data', rocket.subarray(rocketIdx + 2));
                    res.emit('end');
                }
            });
            return req;
        }
    });
    assert.equal(body, 'hello 🚀 world');
    assert.deepEqual(seenUrls, ['https://example.com/start.md', 'https://example.com/final.md']);

    // Max redirects enforced
    await assert.rejects(
        () => fetchExternalUrl('https://example.com/loop', {
            maxRedirects: 2,
            httpsGet: (_u, _o, cb) => {
                const req = new EventEmitter();
                req.destroy = () => {};
                queueMicrotask(() => {
                    const res = new EventEmitter();
                    res.statusCode = 302;
                    res.headers = { location: '/loop' };
                    res.resume = () => {};
                    cb(res);
                });
                return req;
            }
        }),
        /Too many redirects/
    );

    // Hard byte ceiling <= 450 KiB in chunkMarkdown (even single giant line with no headers)
    assert.equal(MAX_CHUNK_BYTES, 450 * 1024);
    const giantLine = 'é'.repeat(300 * 1024); // 600 KiB UTF-8
    const chunks = chunkMarkdown(giantLine);
    assert.ok(chunks.length >= 2);
    for (const c of chunks) {
        assert.ok(Buffer.byteLength(c, 'utf8') <= MAX_CHUNK_BYTES);
    }
    assert.equal(chunkMarkdown('   \n  ').length, 0);

    // Symlink rejected before fs.rm
    const tmpCache = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-lens3-cache-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-lens3-outside-'));
    try {
        const linkPath = path.join(tmpCache, 'evil');
        await fs.symlink(outside, linkPath);
        await assert.rejects(() => removeCacheDirSafely(linkPath, tmpCache), /Symlink refused/);
        assert.ok(fsSync.existsSync(outside));
    } finally {
        await fs.rm(tmpCache, { recursive: true, force: true });
        await fs.rm(outside, { recursive: true, force: true });
    }

    // runSyncToPg uses process.execPath and STORAGE_MODE='inline'
    let spawnCall = null;
    await runSyncToPg('/tmp/docs', {
        spawnImpl: makeFakeSpawn(({ cmd, args, opts, child }) => {
            spawnCall = { cmd, args, opts };
            child.emit('close', 0, null);
        })
    });
    assert.equal(spawnCall.cmd, process.execPath);
    assert.equal(spawnCall.opts.env.STORAGE_MODE, 'inline');
});

test('Lens3 #8: scaffold_nesting_dolls uses marker and refuses to overwrite customized workflows unless --force', async () => {
    const tmpProj = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-lens3-scaffold-'));
    try {
        assert.ok(generateClose('demo').includes(SCAFFOLD_MARKER));
        assert.ok(generateContinue('demo').includes(SCAFFOLD_MARKER));

        const wfDir = path.join(tmpProj, '.agent/workflows');
        await fs.mkdir(wfDir, { recursive: true });
        const customClose = '# Custom manual close workflow\n';
        const customContinue = '# Custom manual continue workflow\n';
        await fs.writeFile(path.join(wfDir, 'close.md'), customClose);
        await fs.writeFile(path.join(wfDir, 'continue.md'), customContinue);

        assert.deepEqual(canWriteWorkflowFile(path.join(wfDir, 'close.md')), { allowed: false, reason: 'customized_existing' });
        const skippedRes = scaffoldProjectWorkflows('demo', tmpProj, { force: false });
        assert.equal(skippedRes.status, 'skipped');
        assert.equal(skippedRes.reason, 'customized_existing');
        assert.equal(await fs.readFile(path.join(wfDir, 'close.md'), 'utf8'), customClose);

        const forcedRes = scaffoldProjectWorkflows('demo', tmpProj, { force: true });
        assert.equal(forcedRes.status, 'written');
        assert.ok((await fs.readFile(path.join(wfDir, 'close.md'), 'utf8')).includes(SCAFFOLD_MARKER));
    } finally {
        await fs.rm(tmpProj, { recursive: true, force: true });
    }
});

test('Lens3 #9a: sync_all_projects validates --parallel/--project strictly and streams via spawn', async () => {
    assert.throws(() => parseSyncAllArgs(['--parallel=0']), /Invalid --parallel/);
    assert.throws(() => parseSyncAllArgs(['--parallel=2x']), /Invalid --parallel/);
    assert.throws(() => parseSyncAllArgs(['--project=']), /Invalid --project/);
    assert.throws(() => parseSyncAllArgs(['--project=../escape']), /Invalid --project/);
    assert.throws(() => parseSyncAllArgs(['--project=..']), /Invalid --project/);
    assert.throws(() => resolveSingleProjectTask('../bad'), /Invalid --project/);

    const okTask = resolveSingleProjectTask('krusch-git', { homelabRoot: '/tmp/homelab/projects', rootDirs: [] });
    assert.equal(okTask.path, '/tmp/homelab/projects/krusch-git');

    let spawnInfo = null;
    await runSyncScriptStreaming('/tmp/sync_to_pg.js', '/tmp/proj', {
        spawnImpl: makeFakeSpawn(({ cmd, args, opts, child }) => {
            spawnInfo = { cmd, args, opts };
            child.emit('close', 0, null);
        })
    });
    assert.equal(spawnInfo.cmd, process.execPath);
    assert.equal(spawnInfo.opts.stdio, 'inherit');
});

test('Lens3 #9b: generateInlineSummary propagates HTTP 5xx/transport errors into ollamaQueue retry/cooldown', async () => {
    const origEnqueue = ollamaQueue.enqueue;
    const origSkip = process.env.SKIP_LLM_SUMMARY;
    const origHost = process.env.OLLAMA_SUMMARY_HOST;
    delete process.env.SKIP_LLM_SUMMARY;
    delete process.env.OLLAMA_SUMMARY_HOST;
    const seenErrors = [];
    ollamaQueue.enqueue = async (fn) => {
        try {
            return await fn('http://127.0.0.1:19999');
        } catch (err) {
            seenErrors.push(err);
            return await fn('http://127.0.0.1:19998');
        }
    };
    try {
        const longCode = 'export function demoSummary() { return "hello world from test code"; } // padding padding padding';
        const out = await generateInlineSummary(longCode, 'demo.js', {
            force: true,
            verifySystemOne: false,
            fetchImpl: async (url) => {
                if (url.includes('19999')) return { ok: false, status: 503 };
                return { ok: true, async json() { return { response: 'Returns greeting string for summary retry test.' }; } };
            }
        });
        assert.equal(seenErrors.length, 1);
        assert.match(seenErrors[0].message, /HTTP 503/);
        assert.equal(out, 'Returns greeting string for summary retry test.');
    } finally {
        ollamaQueue.enqueue = origEnqueue;
        if (origSkip === undefined) delete process.env.SKIP_LLM_SUMMARY; else process.env.SKIP_LLM_SUMMARY = origSkip;
        if (origHost === undefined) delete process.env.OLLAMA_SUMMARY_HOST; else process.env.OLLAMA_SUMMARY_HOST = origHost;
    }
});

test('Lens3 #9c: backfill & tagger scripts rethrow probe errors, dedupe blob ids, guard updates, and lazily read inline content', async () => {
    const probeBoom = new Error('permission denied on pg_catalog');
    for (const fn of [backfillDetectRepoFiles, externalBackfillDetectRepoFiles, homelabTagDetectRepoFiles, externalTagDetectRepoFiles]) {
        assert.equal(await fn(async () => ({ rows: [{ tbl: null }] })), false);
        assert.equal(await fn(async () => ({ rows: [{ tbl: 'repo_files' }] })), true);
        await assert.rejects(() => fn(async () => { throw probeBoom; }), /permission denied/);
    }

    assert.deepEqual(dedupeRowsByBlobId([{ id: '1' }, { id: '1' }, { id: '2' }]).map((r) => r.id), ['1', '2']);

    const text = await readFallbackBlobText(
        { id: 'abc', file_path: 'missing.md', summary: 'fallback summary' },
        {
            readDiskFn: async () => { throw new Error('ENOENT'); },
            queryFn: async () => ({ rows: [{ content: Buffer.from('inline database body') }] })
        }
    );
    assert.equal(text, 'inline database body');

    let guardSql = '';
    await updateBlobEmbeddingGuarded(async (sql) => { guardSql = sql; return { rowCount: 1 }; }, { id: 'a', embeddingStr: '[1]', activeModel: 'm', reembedStaleModel: false });
    assert.match(guardSql, /AND embedding IS NULL/i);
    await updateBlobEmbeddingGuarded(async (sql) => { guardSql = sql; return { rowCount: 1 }; }, { id: 'a', embeddingStr: '[1]', activeModel: 'm', reembedStaleModel: true });
    assert.match(guardSql, /embed_model IS DISTINCT FROM \$2/i);

    assert.throws(() => parseMaxSize('0'), /Invalid --max-size/);
    assert.throws(() => parseMaxSize('abc'), /Invalid --max-size/);
    assert.equal(parseMaxSize('50000'), 50000);

    const extBf = buildExternalBackfillQuery({ projectFilter: 'ai', useRepoFiles: true });
    assert.match(extBf.queryText, /FROM repo_files rf/i);
    const extTag = buildExternalTagQuery({ projectFilter: 'ai', useRepoFiles: true });
    assert.match(extTag.queryText, /FROM repo_files rf/i);
    const homeTag = buildHomelabTagQuery({ repoFilter: 'krusch-git', useRepoFiles: true });
    assert.match(homeTag.queryText, /SELECT b\.id, b\.file_name, b\.file_path, b\.size, b\.summary, b\.repo_name/i);

    // Ensure backfill_external.js passes contextHeader
    const extBfSrc = await fs.readFile(path.join(PROJECT_ROOT, 'scripts/backfill_external.js'), 'utf8');
    assert.match(extBfSrc, /formatChunkHeader\(row\.repo_name,\s*row\.file_path\)/);
    assert.match(extBfSrc, /contextHeader/);
    assert.match(extBfSrc, /AND embedding IS NULL/);
});

test('Lens3 #9d: taggers classify operational verifier errors as failed (not denied)', () => {
    for (const classify of [classifyHomelabTagOutcome, classifyExternalTagOutcome]) {
        assert.equal(classify({ status: 'denied', isOperationalError: true }), 'failed');
        assert.equal(classify({ status: 'denied', reason: 'systemone_error' }), 'failed');
        assert.equal(classify({ status: 'denied', errorReason: 'second_chair_error' }), 'failed');
        assert.equal(classify({ status: 'denied', verification: { reason: 'verifier_unavailable' } }), 'failed');
        assert.equal(classify({ status: 'denied', verification: { reason: 'classifier_denied' } }), 'denied');
        assert.equal(classify({ status: 'approved', result: { summary: 'ok', tags: ['a'] } }), 'processed');
    }
});

test('Lens3 #9e: parallel_tagger sends SIGTERM to live siblings on failure and awaits all exits', async () => {
    const children = [];
    const spawnImpl = (cmd, args) => {
        const child = new EventEmitter();
        child.killed = false;
        child.pid = 5000 + children.length;
        child.kills = [];
        child.kill = (sig = 'SIGTERM') => {
            child.killed = true;
            child.kills.push(sig);
            setTimeout(() => child.emit('close', null, sig), 15);
            return true;
        };
        children.push({ repo: args[1], child });
        if (args[1].includes('fail-repo')) {
            setTimeout(() => child.emit('close', 1, null), 10);
        }
        return child;
    };

    const proc = new EventEmitter();
    await assert.rejects(
        () => runParallelTaggers(
            [
                { host: 'http://h1', repos: ['fail-repo', 'should-not-start'] },
                { host: 'http://h2', repos: ['sibling-repo'] }
            ],
            { spawnImpl, processRef: proc }
        ),
        /fail-repo/
    );

    assert.equal(children.length, 2, 'Should not spawn subsequent repos after failure');
    const sibling = children.find((c) => c.repo.includes('sibling-repo'));
    assert.ok(sibling);
    assert.deepEqual(sibling.child.kills, ['SIGTERM']);
});
