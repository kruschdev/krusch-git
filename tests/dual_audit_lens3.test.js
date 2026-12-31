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
    loadExistingSymbolEmbeddings,
    resolvePreservedSymbolEmbedding,
    insertBlob,
    generateInlineSummary,
    snapshotDirectory,
    validateRepoName,
    parseSyncToPgArgs
} from '../scripts/sync_to_pg.js';
import {
    populateSymbolsAndEdges as importPopulateSymbolsAndEdges,
    resolveGitRepoToplevel,
    streamGitLogCommits,
    upsertGitBlobRow
} from '../scripts/import_github.js';
import {
    parseArgs as parseHfArgs,
    buildHfApiUrl,
    fetchDatasetRows,
    buildSanitizedDatasetFilename,
    buildDatasetRepoName,
    getCheckpointPath,
    readCheckpointOffset,
    writeCheckpointOffset,
    ensureDatasetPublishedSnapshot,
    processRow as processHfRow,
    importDatasetBatches
} from '../scripts/import_hf_dataset.js';
import {
    CONFIG_PATH as EXT_CONFIG_PATH,
    CACHE_DIR as EXT_CACHE_DIR,
    SYNC_SCRIPT as EXT_SYNC_SCRIPT,
    MAX_CHUNK_BYTES,
    fetchUrl as fetchExternalUrl,
    chunkMarkdown,
    validateDocRepoName,
    runSyncToPg,
    resolveAndValidateCacheDir,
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
    validateProjectPathContainment,
    resolveProjectTasks,
    runSyncScriptStreaming
} from '../scripts/sync_all_projects.js';
import {
    detectRepoFilesTable as backfillDetectRepoFiles,
    buildBackfillQuery,
    groupRowsByBlobId,
    dedupeRowsByBlobId,
    resolveBlobTextFromCandidates,
    readFallbackBlobText,
    updateBlobEmbeddingGuarded
} from '../scripts/backfill_embeddings.js';
import {
    parseMaxSize,
    detectRepoFilesTable as externalBackfillDetectRepoFiles,
    buildExternalBackfillQuery,
    groupRowsByBlobId as groupExternalRowsByBlobId,
    selectEligibleExternalRow
} from '../scripts/backfill_external.js';
import {
    classifyTagOutcome as classifyHomelabTagOutcome,
    detectRepoFilesTable as homelabTagDetectRepoFiles,
    buildHomelabTagQuery,
    groupBlobsById,
    readEligibleBlobCandidate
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
    let guardParams = null;
    await updateBlobEmbeddingGuarded(
        async (sql, p) => { guardSql = sql; guardParams = p; return { rowCount: 1 }; },
        { id: 'a', embeddingStr: '[1]', activeModel: 'm', reembedStaleModel: false }
    );
    assert.match(guardSql, /AND embedding IS NULL/i);
    await updateBlobEmbeddingGuarded(
        async (sql, p) => { guardSql = sql; guardParams = p; return { rowCount: 1 }; },
        { id: 'a', embeddingStr: '[1]', activeModel: 'm', reembedStaleModel: true, observedModel: 'old-m', observedHadEmbedding: true }
    );
    assert.match(guardSql, /embed_model IS NOT DISTINCT FROM \$4/i);
    assert.match(guardSql, /\$5::boolean = true AND embedding IS NOT NULL/i);
    assert.deepEqual(guardParams, ['[1]', 'm', 'a', 'old-m', true]);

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

// ── Round 2 P0/P1 Regression Tests ─────────────────────────────────────────────

test('R02 #1: HF dataset repo identity & checkpoints isolate owners, configs, and splits and validate tuple metadata', async () => {
    const repoAlpha = buildDatasetRepoName('alpha/docs', 'default', 'train');
    const repoBeta = buildDatasetRepoName('beta/docs', 'default', 'train');
    const repoAlphaNorm = buildDatasetRepoName('alpha__docs', 'default', 'train');
    const repoAlphaCfg = buildDatasetRepoName('alpha/docs', 'python', 'train');
    const repoAlphaVal = buildDatasetRepoName('alpha/docs', 'default', 'validation');

    assert.notEqual(repoAlpha, repoBeta);
    assert.notEqual(repoAlpha, repoAlphaNorm);
    assert.notEqual(repoAlpha, repoAlphaCfg);
    assert.notEqual(repoAlpha, repoAlphaVal);
    assert.ok(repoAlpha.includes('alpha__docs'));
    assert.ok(repoBeta.includes('beta__docs'));

    const tmpCp = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-r02-hf-cp-'));
    try {
        const cpAlpha = getCheckpointPath('alpha/docs', 'default', 'train', tmpCp);
        const cpBeta = getCheckpointPath('beta/docs', 'default', 'train', tmpCp);
        assert.notEqual(cpAlpha, cpBeta);

        await writeCheckpointOffset('alpha/docs', 'default', 'train', 250, { checkpointDir: tmpCp });
        assert.equal(await readCheckpointOffset('alpha/docs', 'default', 'train', { checkpointDir: tmpCp }), 250);
        assert.equal(await readCheckpointOffset('beta/docs', 'default', 'train', { checkpointDir: tmpCp }), 0);

        // Overwrite alpha's checkpoint file with mismatched tuple metadata -> must reject offset
        await fs.writeFile(cpAlpha, JSON.stringify({ dataset: 'beta/docs', config: 'default', split: 'train', offset: 999 }));
        assert.equal(await readCheckpointOffset('alpha/docs', 'default', 'train', { checkpointDir: tmpCp }), 0);

        // Legacy checkpoint without tuple fields -> must reject offset
        await fs.writeFile(cpAlpha, JSON.stringify({ offset: 500 }));
        assert.equal(await readCheckpointOffset('alpha/docs', 'default', 'train', { checkpointDir: tmpCp }), 0);
    } finally {
        await fs.rm(tmpCp, { recursive: true, force: true });
    }
});

test('R02 #2: sync_external_docs refuses symlinked CACHE_DIR before deletion', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-r02-cache-'));
    const outsideDir = path.join(tmpBase, 'outside');
    const symlinkCache = path.join(tmpBase, 'knowledge-cache');
    const realCache = path.join(tmpBase, 'real-cache');
    try {
        await fs.mkdir(outsideDir, { recursive: true });
        await fs.writeFile(path.join(outsideDir, 'keep.txt'), 'precious data');
        await fs.symlink(outsideDir, symlinkCache);

        await assert.rejects(
            () => resolveAndValidateCacheDir(symlinkCache),
            /Symlink refused for cache root directory/
        );
        await assert.rejects(
            () => removeCacheDirSafely(path.join(symlinkCache, 'doc'), symlinkCache),
            /Symlink refused for cache root directory/
        );
        assert.equal(await fs.readFile(path.join(outsideDir, 'keep.txt'), 'utf8'), 'precious data');

        const resolvedReal = await resolveAndValidateCacheDir(realCache);
        assert.equal(resolvedReal, await fs.realpath(realCache));
    } finally {
        await fs.rm(tmpBase, { recursive: true, force: true });
    }
});

test('R02 #3: sync_all_projects rejects symlinked projects escaping HOMELAB_ROOT in both explicit and auto-discovery modes', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-r02-syncall-'));
    const homelabRoot = path.join(tmpBase, 'projects');
    const outside = path.join(tmpBase, 'outside-secret');
    const validProj = path.join(homelabRoot, 'valid-app');
    const allowlistDir = path.join(tmpBase, 'scripts');
    const allowlistSymlink = path.join(tmpBase, 'lib');
    try {
        await fs.mkdir(validProj, { recursive: true });
        await fs.mkdir(outside, { recursive: true });
        await fs.mkdir(allowlistDir, { recursive: true });
        await fs.symlink(outside, path.join(homelabRoot, 'demo'));
        await fs.symlink(outside, allowlistSymlink);

        const rootDirs = [
            { name: 'scripts', path: allowlistDir },
            { name: 'lib', path: allowlistSymlink }
        ];

        // Explicit --project=demo escaping HOMELAB_ROOT -> MUST reject
        await assert.rejects(
            () => resolveProjectTasks({ singleProject: 'demo', homelabRoot, rootDirs, canonicalProjects: [] }),
            /escapes HOMELAB_ROOT/
        );
        await assert.rejects(
            () => validateProjectPathContainment({ name: 'demo', path: path.join(homelabRoot, 'demo') }, { homelabRoot, rootDirs }),
            /escapes HOMELAB_ROOT/
        );

        // Explicit allowlist non-symlink -> preserved
        const explicitAllow = await resolveProjectTasks({ singleProject: 'scripts', homelabRoot, rootDirs, canonicalProjects: [] });
        assert.equal(explicitAllow.length, 1);
        assert.equal(explicitAllow[0].name, 'scripts');

        // Explicit allowlist symlink -> rejected
        await assert.rejects(
            () => resolveProjectTasks({ singleProject: 'lib', homelabRoot, rootDirs, canonicalProjects: [] }),
            /cannot be a symlink/
        );

        // Auto-discovery skips escaping symlink 'demo' and symlinked allowlist 'lib', keeps 'valid-app' and 'scripts'
        const discovered = await resolveProjectTasks({ singleProject: null, homelabRoot, rootDirs, canonicalProjects: ['valid-app'] });
        const names = discovered.map((t) => t.name).sort();
        assert.deepEqual(names, ['scripts', 'valid-app']);
    } finally {
        await fs.rm(tmpBase, { recursive: true, force: true });
    }
});

test('R02 #4: HF checkpoint never advances past an earlier failed batch when a later batch succeeds', async () => {
    const tmpCp = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-r02-hf-batch-'));
    try {
        const makeBatch = (offset) => [{ row: { id: offset } }, { row: { id: offset + 1 } }];
        const res = await importDatasetBatches({
            dataset: 'alpha/docs',
            config: 'default',
            split: 'train',
            limit: 4,
            concurrent: 2,
            initialOffset: 0,
            repoId: 1,
            datasetSlug: 'alpha_docs',
            formatter: (r) => ({ text: `row-${r.id}`, id: `r${r.id}` }),
            batchSize: 2,
            retryDelayMs: 0,
            checkpointDir: tmpCp,
            fetchRowsFn: async (_ds, _cfg, _sp, offset) => makeBatch(offset),
            processRowFn: async (row) => {
                // Batch 1 (id=0) fails; Batch 2 (id=2,3) succeeds
                if (row.id === 0) throw new Error('batch 1 failure');
                return { status: 'inserted' };
            }
        });
        assert.equal(res.failedRows, 1);
        assert.equal(res.totalProcessed, 4);
        assert.equal(await readCheckpointOffset('alpha/docs', 'default', 'train', { checkpointDir: tmpCp }), 0);

        // Clean run advances checkpoint with matching tuple metadata
        const okRes = await importDatasetBatches({
            dataset: 'beta/docs',
            config: 'default',
            split: 'train',
            limit: 4,
            concurrent: 2,
            initialOffset: 0,
            repoId: 2,
            datasetSlug: 'beta_docs',
            formatter: (r) => ({ text: `row-${r.id}`, id: `r${r.id}` }),
            batchSize: 2,
            retryDelayMs: 0,
            checkpointDir: tmpCp,
            fetchRowsFn: async (_ds, _cfg, _sp, offset) => makeBatch(offset),
            processRowFn: async () => ({ status: 'inserted' })
        });
        assert.equal(okRes.failedRows, 0);
        assert.equal(await readCheckpointOffset('beta/docs', 'default', 'train', { checkpointDir: tmpCp }), 4);
    } finally {
        await fs.rm(tmpCp, { recursive: true, force: true });
    }
});

test('R02 #5: ensureDatasetPublishedSnapshot seeds legacy baseline before activating and serializes under repo publish advisory lock', async () => {
    const events = [];
    let activeSnapId = null;
    let passedClient = null;
    const clientObj = {
        async query(sql, params) {
            events.push(sql.replace(/\s+/g, ' ').trim());
            if (/SELECT active_snapshot_id FROM repositories/i.test(sql)) {
                return { rows: [{ active_snapshot_id: activeSnapId }] };
            }
            if (/INSERT INTO repo_snapshots/i.test(sql)) {
                return { rows: [{ id: 555 }] };
            }
            if (/UPDATE repositories/i.test(sql)) {
                activeSnapId = params[1];
                return { rows: [{ active_snapshot_id: activeSnapId }] };
            }
            return { rows: [] };
        },
        release() {}
    };
    const poolImpl = {
        async connect() {
            return clientObj;
        }
    };

    // Legacy dataset repo: seedLegacyFn runs inside BEGIN + advisory lock BEFORE reading active_snapshot_id / COMMIT
    const legacyRes = await ensureDatasetPublishedSnapshot(
        async () => ({ rows: [{ tbl: 'repo_files' }] }),
        7,
        {
            poolImpl,
            seedLegacyFn: async (_pool, _repoId, opts) => {
                passedClient = opts?.client ?? null;
                events.push('SEED_LEGACY_BASELINE');
                activeSnapId = 42;
                return 42;
            }
        }
    );
    assert.deepEqual(legacyRes, { hasRepoFiles: true, snapshotId: 42 });
    assert.equal(passedClient, clientObj, 'seedLegacyFn must receive the locked outer client');
    const beginIdx = events.findIndex((e) => e === 'BEGIN');
    const lockIdx = events.findIndex((e) => /pg_advisory_xact_lock\(hashtext\('krusch_git_repo_publish'\), \$1::int\)/i.test(e));
    const seedIdx = events.indexOf('SEED_LEGACY_BASELINE');
    const readActiveIdx = events.findIndex((e) => /SELECT active_snapshot_id FROM repositories/i.test(e));
    const commitIdx = events.findIndex((e) => e === 'COMMIT');
    assert.ok(beginIdx >= 0 && lockIdx > beginIdx && seedIdx > lockIdx && readActiveIdx > seedIdx && commitIdx > readActiveIdx, `Unexpected event order: ${JSON.stringify(events)}`);
    assert.ok(!events.some((e) => /INSERT INTO repo_snapshots/i.test(e)), 'Seeded legacy snapshot must be reused');

    // Empty new repo: no legacy snapshot -> creates published snapshot under same single lock
    activeSnapId = null;
    events.length = 0;
    const newRes = await ensureDatasetPublishedSnapshot(
        async () => ({ rows: [{ tbl: 'repo_files' }] }),
        8,
        {
            poolImpl,
            seedLegacyFn: async () => {
                events.push('SEED_LEGACY_CHECK');
                return null;
            }
        }
    );
    assert.deepEqual(newRes, { hasRepoFiles: true, snapshotId: 555 });
    const newBeginIdx = events.findIndex((e) => e === 'BEGIN');
    const newLockIdx = events.findIndex((e) => /pg_advisory_xact_lock/i.test(e));
    const newSeedIdx = events.indexOf('SEED_LEGACY_CHECK');
    const newInsertIdx = events.findIndex((e) => /INSERT INTO repo_snapshots/i.test(e));
    const newCommitIdx = events.findIndex((e) => e === 'COMMIT');
    assert.ok(newBeginIdx >= 0 && newLockIdx > newBeginIdx && newSeedIdx > newLockIdx && newInsertIdx > newSeedIdx && newCommitIdx > newInsertIdx, `Unexpected event order: ${JSON.stringify(events)}`);
});

test('R02 #6: import_github upsertGitBlobRow materializes raced pointer rows without clobbering existing metadata', async () => {
    const calls = [];
    const queryFn = async (sql, params) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 1 };
    };
    const sha = 'c'.repeat(40);
    const bytes = Buffer.from('export const x = 42;\n');

    await upsertGitBlobRow(queryFn, {
        blobHash: sha,
        repoId: 3,
        content: bytes,
        fileName: 'x.js',
        relPath: 'src/x.js',
        symbolSpine: 'x',
        embeddingStr: '[0.1,0.2]',
        activeModel: 'snowflake-arctic-embed2'
    });
    await upsertGitBlobRow(queryFn, {
        blobHash: sha,
        repoId: 3,
        content: bytes,
        fileName: 'x.js',
        relPath: 'src/x.js',
        symbolSpine: 'x',
        embeddingStr: null,
        activeModel: null
    });

    assert.equal(calls.length, 2);
    for (const c of calls) {
        const updateClause = c.sql.split(/ON CONFLICT \(id\) DO UPDATE SET/i)[1];
        assert.ok(updateClause, 'Must have ON CONFLICT (id) DO UPDATE SET');
        assert.match(updateClause, /content = COALESCE\(blobs\.content, EXCLUDED\.content\)/i);
        assert.match(updateClause, /storage_mode = CASE WHEN blobs\.content IS NULL THEN 'inline' ELSE blobs\.storage_mode END/i);
        for (const preserved of ['summary', 'embedding', 'embed_model', 'symbol_spine', 'repository_id', 'file_path', 'file_name']) {
            assert.ok(!new RegExp(`\\b${preserved}\\s*=`, 'i').test(updateClause), `Must not overwrite ${preserved}`);
        }
    }
});

test('R02 #7: duplicate symbol hashes disambiguate via exact identity and refuse ambiguous hash fallback', async () => {
    const sha = 'd'.repeat(40);
    const mockClient = {
        async query() {
            return {
                rows: [
                    { blob_id: sha, symbol_hash: 'dup-hash', symbol_name: 'firstFn', symbol_type: 'function', start_line: 1, embedding: '[1,0]', embed_model: 'm1' },
                    { blob_id: sha, symbol_hash: 'dup-hash', symbol_name: 'secondFn', symbol_type: 'function', start_line: 20, embedding: '[0,1]', embed_model: 'm2' },
                    { blob_id: sha, symbol_hash: 'uniq-hash', symbol_name: 'movedFn', symbol_type: 'function', start_line: 50, embedding: '[0.5,0.5]', embed_model: 'm3' }
                ]
            };
        }
    };
    const preserved = await loadExistingSymbolEmbeddings(mockClient, 1, 'src/dup.js');
    assert.deepEqual(
        resolvePreservedSymbolEmbedding(sha, { type: 'function', startLine: 1 }, 'dup-hash', 'firstFn', preserved),
        { embedding: '[1,0]', embed_model: 'm1' }
    );
    assert.deepEqual(
        resolvePreservedSymbolEmbedding(sha, { type: 'function', startLine: 20 }, 'dup-hash', 'secondFn', preserved),
        { embedding: '[0,1]', embed_model: 'm2' }
    );
    // Ambiguous duplicate hash with non-matching identity must return null instead of stealing
    assert.equal(
        resolvePreservedSymbolEmbedding(sha, { type: 'function', startLine: 99 }, 'dup-hash', 'thirdFn', preserved),
        null
    );
    // Unique hash still falls back cleanly when line moves
    assert.deepEqual(
        resolvePreservedSymbolEmbedding(sha, { type: 'function', startLine: 60 }, 'uniq-hash', 'movedFn', preserved),
        { embedding: '[0.5,0.5]', embed_model: 'm3' }
    );
});

test('R02 #8: early blob deduplication preserves eligible shared memberships across backfill and homelab tagger scripts', async () => {
    // backfill_embeddings: copy.bin + missing.js + present.js sharing blob id
    const rows = [
        { id: 'b1', file_name: 'copy.bin', file_path: 'assets/copy.bin', repo_name: 'demo' },
        { id: 'b1', file_name: 'missing.js', file_path: 'src/missing.js', repo_name: 'demo' },
        { id: 'b1', file_name: 'source.js', file_path: 'src/source.js', repo_name: 'demo' }
    ];
    assert.equal(groupRowsByBlobId(rows).get('b1').length, 3);
    assert.equal(dedupeRowsByBlobId(rows)[0].file_name, 'missing.js');
    const resolvedBackfill = await resolveBlobTextFromCandidates(rows, {
        readDiskFn: async (r) => {
            if (r.file_name === 'missing.js') throw new Error('ENOENT');
            return `export const ok = "${r.file_name}";`;
        },
        queryFn: async () => ({ rows: [] })
    });
    assert.equal(resolvedBackfill.row.file_name, 'source.js');
    assert.match(resolvedBackfill.text, /source\.js/);

    // backfill_external: skip .env, binary, non-en translation; pick valid sibling
    const extRows = [
        { id: 'e1', file_name: '.env', file_path: '.env', repo_name: 'langchain', content: 'SECRET_TOKEN=supersecretvalue123456' },
        { id: 'e1', file_name: 'guide.md', file_path: 'translations/fr/guide.md', repo_name: 'ai-agents-for-beginners', content: 'Bonjour tout le monde guide content here' },
        { id: 'e1', file_name: 'img.bin', file_path: 'img.bin', repo_name: 'langchain', content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwC' },
        { id: 'e1', file_name: 'guide.md', file_path: 'translations/en/guide.md', repo_name: 'ai-agents-for-beginners', content: 'Hello everyone valid english guide content here!' }
    ];
    assert.equal(groupExternalRowsByBlobId(extRows).get('e1').length, 4);
    const extSelected = selectEligibleExternalRow(extRows);
    assert.ok(extSelected);
    assert.equal(extSelected.row.file_path, 'translations/en/guide.md');

    // generate_homelab_tags: skip unreadable/sensitive first membership, read valid second membership
    const tmpMono = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-r02-tag-'));
    try {
        const projDir = path.join(tmpMono, 'projects', 'demo');
        await fs.mkdir(projDir, { recursive: true });
        const validContent = Buffer.from('export function eligibleSharedBlob() { return "hello valid homelab tagger"; }\n');
        const crypto = await import('node:crypto');
        const sha = crypto.createHash('sha1').update(`blob ${validContent.length}\0`).update(validContent).digest('hex');
        await fs.writeFile(path.join(projDir, 'good.js'), validContent);

        const tagCandidates = [
            { id: sha, repo_name: 'demo', file_path: '.env', file_name: '.env' },
            { id: sha, repo_name: 'demo', file_path: 'missing.js', file_name: 'missing.js' },
            { id: sha, repo_name: 'demo', file_path: 'good.js', file_name: 'good.js' }
        ];
        assert.equal(groupBlobsById(tagCandidates).get(sha).length, 3);
        const tagResolved = await readEligibleBlobCandidate(tagCandidates, { monorepoRoot: tmpMono });
        assert.ok(tagResolved);
        assert.equal(tagResolved.blob.file_path, 'good.js');
    } finally {
        await fs.rm(tmpMono, { recursive: true, force: true });
    }
});

test('R02 #9: backfill_embeddings buildBackfillQuery selects had_embedding and updateBlobEmbeddingGuarded enforces strict CAS', async () => {
    const q1 = buildBackfillQuery({ projectFilter: 'krusch-git', useRepoFiles: true, reembedStaleModel: true });
    const q2 = buildBackfillQuery({ projectFilter: 'krusch-git', useRepoFiles: false, latestOnly: false });
    const q3 = buildBackfillQuery({ projectFilter: 'krusch-git', useRepoFiles: false, reembedStaleModel: true });
    assert.match(q1.queryText, /AS had_embedding/i);
    assert.match(q2.queryText, /AS had_embedding/i);
    assert.match(q3.queryText, /AS had_embedding/i);

    await assert.rejects(
        () => updateBlobEmbeddingGuarded(async () => ({ rowCount: 0 }), {
            id: 'a',
            embeddingStr: '[1]',
            activeModel: 'new-b',
            reembedStaleModel: true
        }),
        /observedHadEmbedding/
    );

    // Simulate concurrent model update race ('old-a' -> 'newer-c') while backfill writes 'new-b'
    let rowState = { embed_model: 'newer-c', embedding: '[9,9]' };
    const casQueryFn = async (_sql, params) => {
        const [newVec, newModel, _id, observedModel, observedHad] = params;
        const hadNow = rowState.embedding !== null;
        if (rowState.embed_model === observedModel && hadNow === observedHad && (!hadNow || rowState.embed_model !== newModel)) {
            rowState = { embed_model: newModel, embedding: newVec };
            return { rowCount: 1 };
        }
        return { rowCount: 0 };
    };
    const raceRes = await updateBlobEmbeddingGuarded(casQueryFn, {
        id: 'a',
        embeddingStr: '[2,2]',
        activeModel: 'new-b',
        reembedStaleModel: true,
        observedModel: 'old-a',
        observedHadEmbedding: true
    });
    assert.equal(raceRes.rowCount, 0);
    assert.deepEqual(rowState, { embed_model: 'newer-c', embedding: '[9,9]' });
});

test('R02 #10: scaffold_nesting_dolls creates missing sibling workflow files even when close.md/continue.md already exist', async () => {
    const tmpProj = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-r02-scaffold-'));
    try {
        const wfDir = path.join(tmpProj, '.agent/workflows');
        await fs.mkdir(wfDir, { recursive: true });
        const customClose = '# Custom manual close workflow\n';
        const customContinue = '# Custom manual continue workflow\n';
        await fs.writeFile(path.join(wfDir, 'close.md'), customClose);
        await fs.writeFile(path.join(wfDir, 'continue.md'), customContinue);

        // Both close.md and continue.md exist, commit.md is missing -> MUST still write commit.md and preserve customized files
        const res = scaffoldProjectWorkflows('demo', tmpProj, { force: false, remote: 'https://github.com/org/demo.git' });
        assert.equal(res.status, 'written');
        assert.deepEqual(res.written, ['commit.md']);
        assert.deepEqual(res.preserved, ['close.md', 'continue.md']);
        assert.equal(await fs.readFile(path.join(wfDir, 'close.md'), 'utf8'), customClose);
        assert.equal(await fs.readFile(path.join(wfDir, 'continue.md'), 'utf8'), customContinue);
        assert.ok((await fs.readFile(path.join(wfDir, 'commit.md'), 'utf8')).includes(SCAFFOLD_MARKER));

        // Second run: all 3 exist -> skipped with customized_existing
        const res2 = scaffoldProjectWorkflows('demo', tmpProj, { force: false, remote: 'https://github.com/org/demo.git' });
        assert.equal(res2.status, 'skipped');
        assert.equal(res2.reason, 'customized_existing');
        assert.deepEqual(res2.preserved, ['close.md', 'continue.md', 'commit.md']);

        // Partial scaffolded close.md only -> creates missing continue.md & commit.md
        const tmpProj2 = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-r02-scaffold2-'));
        try {
            const wfDir2 = path.join(tmpProj2, '.agent/workflows');
            await fs.mkdir(wfDir2, { recursive: true });
            const origClose = `${SCAFFOLD_MARKER}\n# Existing close\n`;
            await fs.writeFile(path.join(wfDir2, 'close.md'), origClose);
            const res3 = scaffoldProjectWorkflows('demo2', tmpProj2, { force: false, remote: 'https://github.com/org/demo2.git' });
            assert.equal(res3.status, 'written');
            assert.deepEqual(res3.written, ['continue.md', 'commit.md']);
            assert.deepEqual(res3.preserved, ['close.md']);
            assert.equal(await fs.readFile(path.join(wfDir2, 'close.md'), 'utf8'), origClose);
        } finally {
            await fs.rm(tmpProj2, { recursive: true, force: true });
        }

        // Verify main() no longer exits early via isAlreadyUpdated
        const src = await fs.readFile(path.join(PROJECT_ROOT, 'scripts/scaffold_nesting_dolls.js'), 'utf8');
        assert.ok(!src.includes('isAlreadyUpdated'), 'Project-wide isAlreadyUpdated early return must be removed');
    } finally {
        await fs.rm(tmpProj, { recursive: true, force: true });
    }
});

// ── Round 3 P0/P1 Regression Tests ─────────────────────────────────────────────

test('R03 #1: in-root symlink projects/sdk -> projects/app/lib preserves repo name sdk, deduplicates canonical paths, and validates --repo-name / REPO_NAME', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-r03-symlink-'));
    const homelabRoot = path.join(tmpBase, 'projects');
    const appDir = path.join(homelabRoot, 'app');
    const appLibDir = path.join(appDir, 'lib');
    const sdkLink = path.join(homelabRoot, 'sdk');
    const appAliasEarly = path.join(homelabRoot, 'a-app-alias');
    const appAliasLate = path.join(homelabRoot, 'z-app-alias');
    try {
        await fs.mkdir(appLibDir, { recursive: true });
        await fs.symlink(appLibDir, sdkLink);
        await fs.symlink(appDir, appAliasEarly);
        await fs.symlink(appDir, appAliasLate);

        // Explicit --project=sdk keeps name 'sdk' even though realpath ends in '/lib'
        const explicitSdk = await resolveProjectTasks({
            singleProject: 'sdk',
            homelabRoot,
            rootDirs: [],
            canonicalProjects: []
        });
        assert.equal(explicitSdk.length, 1);
        assert.equal(explicitSdk[0].name, 'sdk');
        assert.equal(explicitSdk[0].path, await fs.realpath(appLibDir));

        // Auto-discovery keeps 'app' (preferring real directory over both earlier & later aliases) and keeps 'sdk' (distinct realpath)
        const discovered = await resolveProjectTasks({
            singleProject: null,
            homelabRoot,
            rootDirs: [],
            canonicalProjects: []
        });
        assert.deepEqual(discovered.map((t) => t.name).sort(), ['app', 'sdk']);

        // runSyncScriptStreaming passes explicit --repo-name and REPO_NAME env
        let spawnCall = null;
        await runSyncScriptStreaming('/tmp/sync_to_pg.js', explicitSdk[0].path, {
            repoName: 'sdk',
            env: { REPO_NAME: 'wrong-ambient' },
            spawnImpl: makeFakeSpawn(({ cmd, args, opts, child }) => {
                spawnCall = { cmd, args, opts };
                child.emit('close', 0, null);
            })
        });
        assert.equal(spawnCall.args[1], explicitSdk[0].path);
        assert.equal(spawnCall.args[2], '--repo-name=sdk');
        assert.equal(spawnCall.opts.env.REPO_NAME, 'sdk');

        // Unset repoName clears ambient REPO_NAME
        let cleanCall = null;
        await runSyncScriptStreaming('/tmp/sync_to_pg.js', '/tmp/proj', {
            env: { REPO_NAME: 'ambient-override' },
            spawnImpl: makeFakeSpawn(({ args, opts, child }) => {
                cleanCall = { args, opts };
                child.emit('close', 0, null);
            })
        });
        assert.equal(cleanCall.args.length, 2);
        assert.equal(cleanCall.opts.env.REPO_NAME, undefined);

        // Reject invalid repoName in runSyncScriptStreaming
        await assert.rejects(
            () => runSyncScriptStreaming('/tmp/sync_to_pg.js', '/tmp/proj', { repoName: '../bad', spawnImpl: makeFakeSpawn(() => {}) }),
            /Invalid repoName/
        );

        // sync_to_pg CLI arg / env validation
        assert.deepEqual(parseSyncToPgArgs(['/tmp/app/lib', '--repo-name=sdk'], {}), { help: false, rawDir: '/tmp/app/lib', repoName: 'sdk' });
        assert.deepEqual(parseSyncToPgArgs(['--repo-name', 'sdk', '/tmp/app/lib'], {}), { help: false, rawDir: '/tmp/app/lib', repoName: 'sdk' });
        assert.deepEqual(parseSyncToPgArgs(['/tmp/app/lib'], { REPO_NAME: 'sdk' }), { help: false, rawDir: '/tmp/app/lib', repoName: 'sdk' });
        assert.equal(validateRepoName('my_repo.v2-beta'), 'my_repo.v2-beta');
        for (const bad of ['', ' ', '.', '..', '../evil', 'a/b', 'a\\b']) {
            assert.throws(() => validateRepoName(bad), /Invalid repoName/);
            assert.throws(() => parseSyncToPgArgs(['/tmp/app', `--repo-name=${bad}`], {}), /Invalid --repo-name/);
        }
        assert.throws(() => parseSyncToPgArgs(['/tmp/app', '--repo-name'], {}), /Invalid --repo-name/);
        assert.throws(() => parseSyncToPgArgs(['/tmp/app'], { REPO_NAME: '../bad' }), /Invalid REPO_NAME/);
    } finally {
        await fs.rm(tmpBase, { recursive: true, force: true });
    }
});

test('R03 #2: partially embedded duplicate hashes count null rows and never transfer embeddings between symbols', async () => {
    const sha = 'e'.repeat(40);
    for (const rows of [
        // Order A: embedded row first, null-embedding duplicate second
        [
            { blob_id: sha, symbol_hash: 'partial-dup', symbol_name: 'embeddedFn', symbol_type: 'function', start_line: 1, embedding: '[1,0]', embed_model: 'm1' },
            { blob_id: sha, symbol_hash: 'partial-dup', symbol_name: 'unembeddedFn', symbol_type: 'function', start_line: 20, embedding: null, embed_model: null }
        ],
        // Order B: null-embedding duplicate first, embedded row second
        [
            { blob_id: sha, symbol_hash: 'partial-dup', symbol_name: 'unembeddedFn', symbol_type: 'function', start_line: 20, embedding: null, embed_model: null },
            { blob_id: sha, symbol_hash: 'partial-dup', symbol_name: 'embeddedFn', symbol_type: 'function', start_line: 1, embedding: '[1,0]', embed_model: 'm1' }
        ]
    ]) {
        let capturedSql = '';
        const mockClient = {
            async query(sql) {
                capturedSql = sql;
                return { rows };
            }
        };
        const preserved = await loadExistingSymbolEmbeddings(mockClient, 1, 'src/partial.js');
        assert.ok(!/embedding\s+IS\s+NOT\s+NULL/i.test(capturedSql), 'Query must include null-embedding rows to count hash collisions');
        assert.equal(preserved.byHashCount.get(`${sha}\0partial-dup`), 2);
        assert.equal(preserved.byHash.has(`${sha}\0partial-dup`), false, 'Colliding hash must be removed from byHash');

        // Exact identity of embedded row is still preserved
        assert.deepEqual(
            resolvePreservedSymbolEmbedding(sha, { type: 'function', startLine: 1 }, 'partial-dup', 'embeddedFn', preserved),
            { embedding: '[1,0]', embed_model: 'm1' }
        );
        // Unembedded duplicate (same or shifted line) MUST NOT steal embeddedFn's embedding
        assert.equal(
            resolvePreservedSymbolEmbedding(sha, { type: 'function', startLine: 20 }, 'partial-dup', 'unembeddedFn', preserved),
            null
        );
        assert.equal(
            resolvePreservedSymbolEmbedding(sha, { type: 'function', startLine: 25 }, 'partial-dup', 'unembeddedFn', preserved),
            null
        );
    }
});

test('R03 #3: buildHomelabTagQuery applies LIMIT over distinct blob IDs before joining all eligible active memberships', () => {
    const qAllLimit = buildHomelabTagQuery({ repoFilter: null, limit: 1, useRepoFiles: true });
    assert.match(qAllLimit.queryText, /WITH\s+latest_blobs\s+AS/i);
    assert.match(qAllLimit.queryText, /eligible_blobs\s+AS/i);
    assert.match(qAllLimit.queryText, /selected_blobs\s+AS\s*\(\s*SELECT\s+b\.id,[\s\S]*GROUP\s+BY\s+b\.id[\s\S]*LIMIT\s+\$3/i);
    assert.match(qAllLimit.queryText, /FROM\s+eligible_blobs\s+b\s+JOIN\s+selected_blobs\s+sb\s+ON\s+sb\.id\s*=\s*b\.id/i);
    assert.doesNotMatch(qAllLimit.queryText, /JOIN\s+selected_blobs\s+sb[\s\S]*\bLIMIT\b/i, 'Outer join must NOT apply LIMIT after expanding shared memberships');
    assert.equal(qAllLimit.params[2], 1);

    const qAllLegacy = buildHomelabTagQuery({ repoFilter: null, limit: 1, useRepoFiles: false });
    assert.match(qAllLegacy.queryText, /selected_blobs\s+AS/i);
    assert.match(qAllLegacy.queryText, /GROUP\s+BY\s+b\.id/i);

    const qRepoLimit = buildHomelabTagQuery({ repoFilter: 'krusch-git', limit: 2, useRepoFiles: true });
    assert.match(qRepoLimit.queryText, /selected_blobs\s+AS[\s\S]*GROUP\s+BY\s+b\.id[\s\S]*LIMIT\s+\$2/i);
    assert.deepEqual(qRepoLimit.params, ['krusch-git', 2]);
});

test('R03 #4: ensureDatasetPublishedSnapshot holds one continuous advisory lock across real seedLegacyBaselineSnapshotIfNeeded and activation', async () => {
    const events = [];
    let connectCount = 0;
    let releaseCount = 0;
    let activeSnapId = null;
    const client = {
        async query(sql, params) {
            const norm = sql.replace(/\s+/g, ' ').trim();
            events.push(norm);
            if (/FROM repositories WHERE id = \$1 AND active_snapshot_id IS NULL/i.test(norm)) {
                return { rows: activeSnapId === null ? [{ id: params[0] }] : [] };
            }
            if (/FROM repo_snapshots WHERE repository_id = \$1/i.test(norm)) {
                return { rows: [] };
            }
            if (/FROM blobs WHERE repository_id = \$1 AND file_path IS NOT NULL/i.test(norm)) {
                return { rows: [{ '?column?': 1 }] };
            }
            if (/INSERT INTO repo_snapshots[\s\S]*SELECT/i.test(norm)) {
                return { rows: [] };
            }
            if (/INSERT INTO repo_snapshots[\s\S]*VALUES/i.test(norm)) {
                return { rows: [{ id: 321 }] };
            }
            if (/UPDATE repositories SET active_snapshot_id = \$2/i.test(norm)) {
                activeSnapId = params[1];
                return { rows: [{ active_snapshot_id: activeSnapId }] };
            }
            if (/SELECT active_snapshot_id FROM repositories WHERE id = \$1 FOR UPDATE/i.test(norm)) {
                return { rows: [{ active_snapshot_id: activeSnapId }] };
            }
            return { rows: [], rowCount: 1 };
        },
        release() {
            releaseCount++;
        }
    };
    const poolImpl = {
        async connect() {
            connectCount++;
            return client;
        }
    };

    const res = await ensureDatasetPublishedSnapshot(
        async () => ({ rows: [{ tbl: 'repo_files' }] }),
        19,
        { poolImpl, seedLegacyFn: seedLegacyBaselineSnapshotIfNeeded }
    );
    assert.deepEqual(res, { hasRepoFiles: true, snapshotId: 321 });
    assert.equal(connectCount, 1, 'Must acquire exactly one DB client');
    assert.equal(releaseCount, 1, 'Must release the DB client exactly once');
    assert.equal(events.filter((e) => e === 'BEGIN').length, 1, 'Must execute exactly one BEGIN');
    assert.equal(events.filter((e) => /pg_advisory_xact_lock/i.test(e)).length, 1, 'Must acquire advisory lock exactly once');
    assert.equal(events.filter((e) => e === 'COMMIT').length, 1, 'Must execute exactly one COMMIT');
    const lockIdx = events.findIndex((e) => /pg_advisory_xact_lock/i.test(e));
    const seedInsertIdx = events.findIndex((e) => /INSERT INTO repo_snapshots[\s\S]*VALUES/i.test(e));
    const readActiveIdx = events.findIndex((e) => /SELECT active_snapshot_id FROM repositories WHERE id = \$1 FOR UPDATE/i.test(e));
    const commitIdx = events.findIndex((e) => e === 'COMMIT');
    assert.ok(lockIdx < seedInsertIdx && seedInsertIdx < readActiveIdx && readActiveIdx < commitIdx);
});

test('R03 #5: snapshotDirectory and populateSymbolsAndEdges pass knownDocIds to syncFileAstToHydraDb so relative imports resolve to real doc IDs', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-r03-hydra-'));
    try {
        await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
        await fs.writeFile(path.join(tmpDir, 'src/index.ts'), 'import { foo } from "./foo";\nexport const run = () => foo();\n');
        await fs.writeFile(path.join(tmpDir, 'src/foo.ts'), 'export function foo() { return 1; }\n');

        const ingestedItems = [];
        const hydraClient = {
            isConfigured: () => true,
            async ingestAppKnowledge(items) {
                ingestedItems.push(...items);
                return { ok: true };
            }
        };
        const queryFn = async (sql) => {
            if (/INSERT INTO repositories/i.test(sql)) return { rows: [{ id: 5 }] };
            if (/INSERT INTO repo_snapshots/i.test(sql)) return { rows: [{ id: 50 }] };
            if (/UPDATE repo_snapshots/i.test(sql)) return { rows: [{ id: 50 }] };
            if (/SELECT id, embedding/i.test(sql)) return { rows: [] };
            return { rows: [], rowCount: 1 };
        };
        const poolImpl = {
            async connect() {
                return {
                    async query(sql, params) {
                        if (/FROM repositories WHERE id = \$1 AND active_snapshot_id IS NULL/i.test(sql)) return { rows: [] };
                        if (/SELECT 1 FROM repo_snapshots WHERE id = \$1/i.test(sql)) return { rows: [{ '?column?': 1 }] };
                        if (/SELECT commit_id FROM branches/i.test(sql)) return { rows: [] };
                        if (/UPDATE repo_snapshots/i.test(sql)) return { rows: [{ id: params[0] }] };
                        return { rows: [], rowCount: 1 };
                    },
                    release() {}
                };
            }
        };

        await snapshotDirectory(tmpDir, {
            repoName: 'demo',
            queryFn,
            poolImpl,
            hydraClient,
            embedCentroidFn: async () => [0.1, 0.2],
            embedSymbols: false,
            extractFn: (_text, relPath) => (
                relPath === 'src/index.ts'
                    ? { symbols: [{ name: 'run', type: 'function', startLine: 1, endLine: 2, signature: 'run()', content: 'run' }], imports: [{ targetPath: './foo', relation: 'IMPORTS', symbols: 'foo' }] }
                    : { symbols: [{ name: 'foo', type: 'function', startLine: 1, endLine: 1, signature: 'foo()', content: 'foo' }], imports: [] }
            )
        });

        const indexDoc = ingestedItems.find((item) => item.id === 'demo::src/index.ts');
        assert.ok(indexDoc, 'Expected HydraDB doc for demo::src/index.ts');
        assert.deepEqual(
            indexDoc.relations?.ids,
            ['demo::src/foo.ts'],
            'Relative import ./foo must resolve against knownDocIds to demo::src/foo.ts instead of dangling demo::src/foo'
        );

        // Also verify direct populateSymbolsAndEdges forwards options.knownDocIds
        const directItems = [];
        await syncPopulateSymbolsAndEdges(
            'f'.repeat(40),
            5,
            Buffer.from('import { foo } from "./foo";\n'),
            'src/index.ts',
            '.ts',
            {
                repoName: 'demo',
                poolImpl,
                embedSymbols: false,
                knownDocIds: new Set(['demo::src/index.ts', 'demo::src/foo.ts']),
                hydraClient: {
                    isConfigured: () => true,
                    async ingestAppKnowledge(items) {
                        directItems.push(...items);
                        return { ok: true };
                    }
                },
                extractFn: () => ({ symbols: [], imports: [{ targetPath: './foo', relation: 'IMPORTS', symbols: 'foo' }] })
            }
        );
        assert.deepEqual(directItems[0]?.relations?.ids, ['demo::src/foo.ts']);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

// ── Round 4 P0 Regression Tests ────────────────────────────────────────────────

test('R04 #1: resolveProjectTasks prevents distinct canonical paths from publishing into the same repoName', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-r04-collision-'));
    const homelabRoot = path.join(tmpBase, 'projects');
    const appInternalDir = path.join(homelabRoot, 'app', 'internal');
    const projectLibLink = path.join(homelabRoot, 'lib');
    const rootLibDir = path.join(tmpBase, 'lib');
    try {
        await fs.mkdir(appInternalDir, { recursive: true });
        await fs.mkdir(rootLibDir, { recursive: true });
        await fs.symlink(appInternalDir, projectLibLink);

        const realRootLib = await fs.realpath(rootLibDir);
        const realApp = await fs.realpath(path.join(homelabRoot, 'app'));
        const rootDirs = [{ name: 'lib', path: rootLibDir }];

        // Exact trigger: projects/lib -> projects/app/internal alongside root-level lib directory.
        // Symlink alias MUST be dropped in favor of canonical root-level lib directory.
        const tasks = await resolveProjectTasks({
            singleProject: null,
            homelabRoot,
            rootDirs,
            canonicalProjects: []
        });
        assert.deepEqual(
            tasks.map((t) => t.name).sort(),
            ['app', 'lib']
        );
        const libTasks = tasks.filter((t) => t.name === 'lib');
        assert.equal(libTasks.length, 1);
        assert.equal(libTasks[0].path, realRootLib);
        const appTask = tasks.find((t) => t.name === 'app');
        assert.equal(appTask.path, realApp);

        // Two distinct non-symlink sources sharing the same repoName MUST throw a collision error.
        await fs.unlink(projectLibLink);
        await fs.mkdir(projectLibLink, { recursive: true });
        await assert.rejects(
            () => resolveProjectTasks({
                singleProject: null,
                homelabRoot,
                rootDirs,
                canonicalProjects: []
            }),
            /Repository name collision for "lib"/
        );
    } finally {
        await fs.rm(tmpBase, { recursive: true, force: true });
    }
});

test('R04 #2: sync_external_docs validates doc repoName and overrides ambient REPO_NAME on spawn', async () => {
    assert.equal(validateDocRepoName('docs-a'), 'docs-a');
    assert.equal(validateDocRepoName('docs_b.v2'), 'docs_b.v2');
    for (const bad of ['', '   ', '.', '..', '../evil', 'docs/a', 'docs\\a', 'bad name', 'a\0b']) {
        assert.throws(() => validateDocRepoName(bad), /Invalid doc\.name/);
    }

    const calls = [];
    const spawnImpl = makeFakeSpawn(({ cmd, args, opts, child }) => {
        calls.push({ cmd, args, opts });
        child.emit('close', 0, null);
    });

    const origRepoName = process.env.REPO_NAME;
    process.env.REPO_NAME = 'app';
    try {
        await runSyncToPg('/tmp/knowledge-cache/docs-a', { repoName: 'docs-a', spawnImpl });
        await runSyncToPg('/tmp/knowledge-cache/docs-b', { repoName: 'docs-b', spawnImpl });
        // Also verify default repoName derivation still overrides ambient REPO_NAME
        await runSyncToPg('/tmp/knowledge-cache/docs-c', { spawnImpl });

        await assert.rejects(
            () => runSyncToPg('/tmp/knowledge-cache/docs-a', { repoName: '../escape', spawnImpl }),
            /Invalid doc\.name/
        );
        await assert.rejects(
            () => runSyncToPg('/tmp/knowledge-cache/docs-a', { repoName: null, spawnImpl }),
            /Invalid doc\.name/
        );
    } finally {
        if (origRepoName === undefined) delete process.env.REPO_NAME;
        else process.env.REPO_NAME = origRepoName;
    }

    assert.equal(calls.length, 3);
    assert.deepEqual(
        calls.map((c) => ({ repoArg: c.args[2], envRepo: c.opts.env.REPO_NAME, storage: c.opts.env.STORAGE_MODE })),
        [
            { repoArg: '--repo-name=docs-a', envRepo: 'docs-a', storage: 'inline' },
            { repoArg: '--repo-name=docs-b', envRepo: 'docs-b', storage: 'inline' },
            { repoArg: '--repo-name=docs-c', envRepo: 'docs-c', storage: 'inline' }
        ]
    );

    const extSrc = await fs.readFile(path.join(PROJECT_ROOT, 'scripts/sync_external_docs.js'), 'utf8');
    assert.match(extSrc, /await runSyncToPg\(repoDir,\s*\{\s*repoName:\s*safeDocName\s*\}\)/);
});

// ── Round 5 P0/P1 Regression Tests ─────────────────────────────────────────────

test('R05 #1: resolveProjectTasks normalizes and validates repo names before collision detection', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-r05-norm-'));
    const homelabRoot = path.join(tmpBase, 'projects');
    const appDir = path.join(homelabRoot, 'app');
    const appTrailingSpaceDir = path.join(homelabRoot, 'app ');
    try {
        await fs.mkdir(appDir, { recursive: true });
        await fs.mkdir(appTrailingSpaceDir, { recursive: true });

        // Exact trigger: distinct canonical dirs projects/app and projects/app  both normalize to "app"
        await assert.rejects(
            () => resolveProjectTasks({
                singleProject: null,
                homelabRoot,
                rootDirs: [],
                canonicalProjects: []
            }),
            /Repository name collision for "app"/
        );

        // Two distinct symlink aliases normalizing to "app" with different realpaths MUST also collide
        await fs.rm(appDir, { recursive: true, force: true });
        await fs.rm(appTrailingSpaceDir, { recursive: true, force: true });
        const target1 = path.join(homelabRoot, 'parent', 'target1');
        const target2 = path.join(homelabRoot, 'parent', 'target2');
        await fs.mkdir(target1, { recursive: true });
        await fs.mkdir(target2, { recursive: true });
        await fs.symlink(target1, appDir);
        await fs.symlink(target2, appTrailingSpaceDir);
        await assert.rejects(
            () => resolveProjectTasks({
                singleProject: null,
                homelabRoot,
                rootDirs: [],
                canonicalProjects: []
            }),
            /Repository name collision for "app"/
        );

        // Invalid discovered directory name (internal space) MUST be rejected cleanly
        await fs.unlink(appDir);
        await fs.unlink(appTrailingSpaceDir);
        await fs.mkdir(path.join(homelabRoot, 'bad name'), { recursive: true });
        await assert.rejects(
            () => resolveProjectTasks({
                singleProject: null,
                homelabRoot,
                rootDirs: [],
                canonicalProjects: []
            }),
            /Invalid repoName value "bad name"/
        );
    } finally {
        await fs.rm(tmpBase, { recursive: true, force: true });
    }
});

test('R05 #2: resolveProjectTasks two-pass resolution retains valid symlink alias sdk when projects/lib yields to root lib', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-r05-alias-'));
    const homelabRoot = path.join(tmpBase, 'projects');
    const appDir = path.join(homelabRoot, 'app');
    const appInternalDir = path.join(appDir, 'internal');
    const rootLibDir = path.join(tmpBase, 'lib');
    const projectLibLink = path.join(homelabRoot, 'lib');
    const projectSdkLink = path.join(homelabRoot, 'sdk');
    try {
        await fs.mkdir(appInternalDir, { recursive: true });
        await fs.mkdir(rootLibDir, { recursive: true });
        await fs.symlink(appInternalDir, projectLibLink);
        await fs.symlink(appInternalDir, projectSdkLink);

        const realRootLib = await fs.realpath(rootLibDir);
        const realApp = await fs.realpath(appDir);
        const realAppInternal = await fs.realpath(appInternalDir);
        const rootDirs = [{ name: 'lib', path: rootLibDir }];

        // Exact trigger: both projects/lib and projects/sdk symlink to projects/app/internal alongside root lib
        const tasks = await resolveProjectTasks({
            singleProject: null,
            homelabRoot,
            rootDirs,
            canonicalProjects: []
        });
        assert.deepEqual(tasks.map((t) => t.name).sort(), ['app', 'lib', 'sdk']);
        assert.equal(tasks.find((t) => t.name === 'app').path, realApp);
        assert.equal(tasks.find((t) => t.name === 'lib').path, realRootLib);
        assert.equal(tasks.find((t) => t.name === 'sdk').path, realAppInternal);

        // Reverse alphabetical ordering: a-sdk appears before lib and both canonical lib + a-sdk are retained
        await fs.unlink(projectSdkLink);
        await fs.symlink(appInternalDir, path.join(homelabRoot, 'a-sdk'));
        const reversedTasks = await resolveProjectTasks({
            singleProject: null,
            homelabRoot,
            rootDirs,
            canonicalProjects: []
        });
        assert.deepEqual(reversedTasks.map((t) => t.name).sort(), ['a-sdk', 'app', 'lib']);
        assert.equal(reversedTasks.find((t) => t.name === 'lib').path, realRootLib);
        assert.equal(reversedTasks.find((t) => t.name === 'a-sdk').path, realAppInternal);
    } finally {
        await fs.rm(tmpBase, { recursive: true, force: true });
    }
});
