import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.SKIP_LLM_SUMMARY = 'true';

import { query, pool } from '../db/pool.js';
import { deleteRepositorySafely } from '../db/repository-service.js';
import { snapshotDirectory } from '../scripts/sync_to_pg.js';
import {
    searchBlobs,
    searchSymbols,
    getSymbolGraph,
    getTreeEntries,
    getBlob
} from '../server/git-engine.js';

const SKIP_EPHEMERAL = (process.env.KRUSCH_EPHEMERAL === '1' || process.env.KRUSCH_GIT_MOCK_DB === '1')
    ? 'Requires real PostgreSQL with migration 006 (run against isolated temp DB)'
    : false;

test.after(async () => {
    await pool.end();
});

function fakeEmbedCentroid() {
    const vec = new Array(1024).fill(0);
    vec[0] = 0.7;
    vec[1] = 0.7;
    return Promise.resolve(vec);
}

function fakeEmbedBatch(texts) {
    return Promise.resolve((texts || []).map(() => {
        const vec = new Array(1024).fill(0);
        vec[0] = 0.7;
        vec[1] = 0.7;
        return vec;
    }));
}

async function makeTempDir(prefix) {
    return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeFixtureFile(rootDir, relPath, content) {
    const abs = path.join(rootDir, relPath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf-8');
    return abs;
}

async function cleanupRepos(repoNames) {
    for (const name of repoNames) {
        const res = await query(`SELECT id FROM repositories WHERE name = $1`, [name]);
        if (res.rows[0]?.id) {
            await deleteRepositorySafely(res.rows[0].id);
        }
    }
}

test('snapshot membership: shared-SHA isolation and safe multi-repo deletion', { skip: SKIP_EPHEMERAL }, async (t) => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const repoAName = `l0_shared_a_${suffix}`;
    const repoBName = `l0_shared_b_${suffix}`;
    const dirA = await makeTempDir('kg-l0-a-');
    const dirB = await makeTempDir('kg-l0-b-');

    t.after(async () => {
        await cleanupRepos([repoAName, repoBName]);
        await fs.rm(dirA, { recursive: true, force: true });
        await fs.rm(dirB, { recursive: true, force: true });
    });

    const sharedTok = `sharedtok${Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 8)}`;
    const onlyATok = `onlyatok${Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 8)}`;
    const helperSym = `helperSym${Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 8)}`;
    const runnerSym = `runnerSym${Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 8)}`;
    const sharedCode = [
        `// ${sharedTok}`,
        `export function ${helperSym}(x) {`,
        `  return x * 2;`,
        `}`,
        ''
    ].join('\n');
    const uniqueACode = [
        `// ${onlyATok}`,
        `export function onlyInA() { return 'A'; }`,
        ''
    ].join('\n');
    const importerCode = [
        `import { ${helperSym} } from './shared.js';`,
        `export function ${runnerSym}() { return ${helperSym}(21); }`,
        ''
    ].join('\n');

    await writeFixtureFile(dirA, 'src/shared.js', sharedCode);
    await writeFixtureFile(dirA, 'src/entry.js', importerCode);
    await writeFixtureFile(dirA, 'src/only-a.js', uniqueACode);

    await writeFixtureFile(dirB, 'src/shared.js', sharedCode);
    await writeFixtureFile(dirB, 'src/entry.js', importerCode);

    const opts = {
        embedCentroidFn: fakeEmbedCentroid,
        embedBatchFn: fakeEmbedBatch,
        embedSymbols: false
    };

    const snapA = await snapshotDirectory(dirA, { ...opts, repoName: repoAName });
    const snapB = await snapshotDirectory(dirB, { ...opts, repoName: repoBName });
    assert.ok(snapA.repoId > 0);
    assert.ok(snapB.repoId > 0);
    assert.notEqual(snapA.repoId, snapB.repoId);

    // Find shared blob and Repo A unique blob
    const sharedRes = await query(
        `SELECT blob_id FROM repo_files WHERE repository_id = $1 AND file_path = 'src/shared.js'`,
        [snapA.repoId]
    );
    const sharedBlobId = sharedRes.rows[0]?.blob_id;
    assert.ok(sharedBlobId);

    const onlyARes = await query(
        `SELECT blob_id FROM repo_files WHERE repository_id = $1 AND file_path = 'src/only-a.js'`,
        [snapA.repoId]
    );
    const onlyABlobId = onlyARes.rows[0]?.blob_id;
    assert.ok(onlyABlobId);

    const treeBRes = await query(
        `SELECT tree_id FROM repo_trees WHERE repository_id = $1`,
        [snapB.repoId]
    );
    assert.ok(treeBRes.rows.length > 0);
    const treeBIds = treeBRes.rows.map((r) => r.tree_id);

    // Verify both repos independently see shared blob, search results, and tree entries
    const blobForA = await getBlob(sharedBlobId, query, snapA.repoId);
    const blobForB = await getBlob(sharedBlobId, query, snapB.repoId);
    assert.equal(Number(blobForA?.repository_id), snapA.repoId);
    assert.equal(Number(blobForB?.repository_id), snapB.repoId);
    assert.equal(blobForA?.project, repoAName);
    assert.equal(blobForB?.project, repoBName);

    const crossHits = await searchBlobs(sharedTok, 10, null, {
        search_type: 'keyword',
        include_bridges: false
    });
    const hitRepos = new Set(crossHits.map((r) => Number(r.repository_id)));
    assert.ok(hitRepos.has(snapA.repoId), 'cross-repo search must include Repo A');
    assert.ok(hitRepos.has(snapB.repoId), 'cross-repo search must include Repo B');

    // Seed an unrelated legacy repo (active_snapshot_id IS NULL) and a direct NULL file_path blob
    // to ensure deleteRepositorySafely / GC never removes live legacy or NULL-path objects
    const legacyRepoName = `l0_legacy_guard_${suffix}`;
    const legacyRepoRes = await query(
        `INSERT INTO repositories (name, description) VALUES ($1, 'legacy guard') RETURNING id`,
        [legacyRepoName]
    );
    const legacyRepoId = legacyRepoRes.rows[0].id;
    const legacyBlobId = `leg${suffix.replace(/[^a-z0-9]/gi, '').padEnd(37, '0').slice(0, 37)}`;
    const legacyNullBlobId = `nul${suffix.replace(/[^a-z0-9]/gi, '').padEnd(37, '0').slice(0, 37)}`;
    await query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, summary, storage_mode)
         VALUES ($1, $2, 16, 'legacy.js', 'legacy.js', 'legacy', 'pointer')`,
        [legacyBlobId, legacyRepoId]
    );
    await query(
        `INSERT INTO blobs (id, repository_id, content, size, file_name, file_path, summary, storage_mode)
         VALUES ($1, $2, $3, 12, 'raw-note', NULL, 'raw', 'direct')`,
        [legacyNullBlobId, snapB.repoId, Buffer.from('raw note data')]
    );

    t.after(async () => {
        await query(`DELETE FROM blobs WHERE id = ANY($1::text[])`, [[legacyBlobId, legacyNullBlobId]]);
        await query(`DELETE FROM repositories WHERE id = $1`, [legacyRepoId]);
    });

    // Safely delete Repo A
    const delResult = await deleteRepositorySafely(snapA.repoId);
    assert.equal(delResult.deleted, true);

    // Legacy repo blob & snapB NULL-path blob must survive GC
    const legacySurvives = await query(`SELECT id FROM blobs WHERE id = $1`, [legacyBlobId]);
    assert.equal(legacySurvives.rows.length, 1, 'Legacy repo blob must survive GC');
    const nullPathSurvives = await query(`SELECT id FROM blobs WHERE id = $1`, [legacyNullBlobId]);
    assert.equal(nullPathSurvives.rows.length, 1, 'NULL file_path blob on active repo must survive GC');

    // Repo A-only blob must be GC'd; shared blob must survive
    const onlyACheck = await query(`SELECT id FROM blobs WHERE id = $1`, [onlyABlobId]);
    assert.equal(onlyACheck.rows.length, 0, 'Repo A-only blob should be garbage-collected');

    const sharedCheck = await query(`SELECT id FROM blobs WHERE id = $1`, [sharedBlobId]);
    assert.equal(sharedCheck.rows.length, 1, 'Shared blob must survive Repo A deletion');

    // Repo B's blob, trees, search, symbols, and graph must all survive 100%
    const blobBAfter = await getBlob(sharedBlobId, query, snapB.repoId);
    assert.equal(Number(blobBAfter?.repository_id), snapB.repoId);
    assert.equal(blobBAfter?.file_path, 'src/shared.js');

    for (const tid of treeBIds) {
        const entries = await getTreeEntries(tid, snapB.repoId);
        assert.ok(entries.length > 0, `Repo B tree ${tid} entries must survive`);
    }

    const searchBAfter = await searchBlobs(sharedTok, 10, snapB.repoId, {
        search_type: 'keyword',
        include_bridges: false
    });
    assert.ok(searchBAfter.some((r) => r.file_path === 'src/shared.js'));

    const symBAfter = await searchSymbols(helperSym, 5, snapB.repoId, { semantic: false });
    assert.ok(symBAfter.some((s) => s.symbol_name === helperSym && s.file_path === 'src/shared.js'));
    assert.ok(!symBAfter.some((s) => Number(s.repository_id) === snapA.repoId));

    const graphBAfter = await getSymbolGraph('src/shared.js', snapB.repoId);
    assert.ok(graphBAfter.symbols.some((s) => s.symbol_name === helperSym));
    assert.ok(graphBAfter.dependents.some((d) => d.source_path === 'src/entry.js'));
});

test('snapshot membership: delete, rename, and directory removal prune stale paths and symbols', { skip: SKIP_EPHEMERAL }, async (t) => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const repoName = `l0_prune_${suffix}`;
    const dir = await makeTempDir('kg-l0-prune-');

    t.after(async () => {
        await cleanupRepos([repoName]);
        await fs.rm(dir, { recursive: true, force: true });
    });

    const oldSym = `staleOld${Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 8)}`;
    const keepTok = `keepFile${Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 8)}`;
    const goneTok = `goneDir${Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 8)}`;

    await writeFixtureFile(dir, 'pkg/old.js', `export function ${oldSym}() { return 1; }\n`);
    await writeFixtureFile(dir, 'pkg/keep.js', `// ${keepTok}\nimport { ${oldSym} } from './old.js';\nexport function keepFn() { return ${oldSym}(); }\n`);
    await writeFixtureFile(dir, 'removed-dir/gone.js', `// ${goneTok}\nexport function goneDirFn() { return 2; }\n`);

    const opts = {
        repoName,
        embedCentroidFn: fakeEmbedCentroid,
        embedBatchFn: fakeEmbedBatch,
        embedSymbols: false
    };

    const snap1 = await snapshotDirectory(dir, opts);
    assert.equal((await query(`SELECT COUNT(*)::int AS c FROM repo_files WHERE repository_id = $1`, [snap1.repoId])).rows[0].c, 3);

    // Rename old.js -> renamed.js and remove removed-dir/
    await fs.rename(path.join(dir, 'pkg/old.js'), path.join(dir, 'pkg/renamed.js'));
    await fs.rm(path.join(dir, 'removed-dir'), { recursive: true, force: true });

    await snapshotDirectory(dir, opts);

    const filesAfter = (await query(`SELECT file_path FROM repo_files WHERE repository_id = $1 ORDER BY file_path`, [snap1.repoId])).rows.map((r) => r.file_path);
    assert.deepEqual(filesAfter, ['pkg/keep.js', 'pkg/renamed.js']);

    const goneSearch = await searchBlobs(goneTok, 10, snap1.repoId, {
        search_type: 'keyword',
        include_bridges: false
    });
    assert.equal(goneSearch.length, 0, 'Deleted directory file must not appear in search');

    const oldSymRows = await searchSymbols(oldSym, 10, snap1.repoId, { semantic: false });
    assert.ok(oldSymRows.some((s) => s.symbol_name === oldSym && s.file_path === 'pkg/renamed.js'), 'Renamed symbol must exist at renamed path');
    assert.ok(oldSymRows.every((s) => s.file_path !== 'pkg/old.js'), 'Symbols must never remain at old path');

    const oldGraph = await getSymbolGraph('pkg/old.js', snap1.repoId);
    assert.equal(oldGraph.symbols.length, 0);
    assert.equal(oldGraph.imports.length, 0);
});

test('snapshot membership: empty repo snapshot clears files, trees, symbols, edges, and main branch', { skip: SKIP_EPHEMERAL }, async (t) => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const repoName = `l0_empty_${suffix}`;
    const dir = await makeTempDir('kg-l0-empty-');

    t.after(async () => {
        await cleanupRepos([repoName]);
        await fs.rm(dir, { recursive: true, force: true });
    });

    await writeFixtureFile(dir, 'a.js', `export function tempA_${suffix}() { return 1; }\n`);
    const opts = {
        repoName,
        embedCentroidFn: fakeEmbedCentroid,
        embedBatchFn: fakeEmbedBatch,
        embedSymbols: false
    };

    const snap1 = await snapshotDirectory(dir, opts);
    assert.equal((await query(`SELECT COUNT(*)::int AS c FROM repo_files WHERE repository_id = $1`, [snap1.repoId])).rows[0].c, 1);

    await fs.rm(path.join(dir, 'a.js'));
    await snapshotDirectory(dir, opts);

    const counts = await query(`
        SELECT
            (SELECT COUNT(*)::int FROM repo_files WHERE repository_id = $1) AS files,
            (SELECT COUNT(*)::int FROM repo_trees WHERE repository_id = $1) AS trees,
            (SELECT COUNT(*)::int FROM code_symbols WHERE repository_id = $1) AS syms,
            (SELECT COUNT(*)::int FROM code_symbol_edges WHERE repository_id = $1) AS edges,
            (SELECT COUNT(*)::int FROM branches WHERE repository_id = $1 AND name = 'main') AS main_branch
    `, [snap1.repoId]);
    assert.deepEqual(counts.rows[0], { files: 0, trees: 0, syms: 0, edges: 0, main_branch: 0 });
});

test('snapshot membership: mid-traversal failure aborts staging snapshot without mutating active snapshot', { skip: SKIP_EPHEMERAL }, async (t) => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const repoName = `l0_abort_${suffix}`;
    const dir = await makeTempDir('kg-l0-abort-');

    t.after(async () => {
        await cleanupRepos([repoName]);
        await fs.rm(dir, { recursive: true, force: true });
    });

    const oneTok = `stableOne${Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 8)}`;
    const twoTok = `stableTwo${Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 8)}`;
    const threeTok = `partialThree${Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 8)}`;

    await writeFixtureFile(dir, 'one.js', `// ${oneTok}\nexport function oneFn() { return 1; }\n`);
    await writeFixtureFile(dir, 'two.js', `// ${twoTok}\nexport function twoFn() { return 2; }\n`);

    const opts = {
        repoName,
        embedCentroidFn: fakeEmbedCentroid,
        embedBatchFn: fakeEmbedBatch,
        embedSymbols: false
    };

    const snap1 = await snapshotDirectory(dir, opts);
    const activeBefore = (await query(`SELECT active_snapshot_id FROM repositories WHERE id = $1`, [snap1.repoId])).rows[0].active_snapshot_id;
    assert.ok(activeBefore);

    // Mutate workspace and inject failure on 2nd file
    await fs.rm(path.join(dir, 'one.js'));
    await writeFixtureFile(dir, 'three.js', `// ${threeTok}\nexport function threeFn() { return 3; }\n`);
    let seen = 0;
    await assert.rejects(
        () => snapshotDirectory(dir, {
            ...opts,
            onFile: async () => {
                seen++;
                if (seen === 2) {
                    throw new Error('Injected mid-traversal failure');
                }
            }
        }),
        /Injected mid-traversal failure/
    );

    const activeAfter = (await query(`SELECT active_snapshot_id FROM repositories WHERE id = $1`, [snap1.repoId])).rows[0].active_snapshot_id;
    assert.equal(activeAfter, activeBefore, 'active_snapshot_id must remain unchanged after aborted run');

    const latestSnap = (await query(
        `SELECT status, error_message FROM repo_snapshots WHERE repository_id = $1 ORDER BY id DESC LIMIT 1`,
        [snap1.repoId]
    )).rows[0];
    assert.equal(latestSnap.status, 'aborted');
    assert.match(latestSnap.error_message || '', /Injected mid-traversal failure/);

    const filesAfter = (await query(`SELECT file_path FROM repo_files WHERE repository_id = $1 ORDER BY file_path`, [snap1.repoId])).rows.map((r) => r.file_path);
    assert.deepEqual(filesAfter, ['one.js', 'two.js']);

    const searchOne = await searchBlobs(oneTok, 5, snap1.repoId, {
        search_type: 'keyword',
        include_bridges: false
    });
    assert.equal(searchOne.length, 1);
    assert.equal(searchOne[0].file_path, 'one.js');
});

test('snapshot membership: concurrent same-repo publishes serialize cleanly with no mixed snapshot_id', { skip: SKIP_EPHEMERAL }, async (t) => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const repoName = `l0_concurrent_${suffix}`;
    const dir = await makeTempDir('kg-l0-conc-');

    t.after(async () => {
        await cleanupRepos([repoName]);
        await fs.rm(dir, { recursive: true, force: true });
    });

    await writeFixtureFile(dir, 'index.js', `export function concA_${suffix}() { return 1; }\n`);
    await writeFixtureFile(dir, 'util.js', `export function concB_${suffix}() { return 2; }\n`);

    const opts = {
        repoName,
        embedCentroidFn: fakeEmbedCentroid,
        embedBatchFn: fakeEmbedBatch,
        embedSymbols: false
    };

    const [r1, r2] = await Promise.all([
        snapshotDirectory(dir, opts),
        snapshotDirectory(dir, opts)
    ]);
    assert.equal(r1.repoId, r2.repoId);

    const activeRes = await query(`SELECT active_snapshot_id FROM repositories WHERE id = $1`, [r1.repoId]);
    const activeId = String(activeRes.rows[0].active_snapshot_id);
    assert.ok(activeId === String(r1.snapshotId) || activeId === String(r2.snapshotId));

    const distinctFileSnaps = await query(
        `SELECT DISTINCT snapshot_id::text AS sid FROM repo_files WHERE repository_id = $1`,
        [r1.repoId]
    );
    assert.deepEqual(distinctFileSnaps.rows.map((r) => r.sid), [activeId], 'All repo_files must belong to the single active snapshot_id');

    const distinctTreeSnaps = await query(
        `SELECT DISTINCT snapshot_id::text AS sid FROM repo_trees WHERE repository_id = $1`,
        [r1.repoId]
    );
    assert.deepEqual(distinctTreeSnaps.rows.map((r) => r.sid), [activeId], 'All repo_trees must belong to the single active snapshot_id');

    // Keep pool referenced cleanly
    assert.ok(pool);
});
