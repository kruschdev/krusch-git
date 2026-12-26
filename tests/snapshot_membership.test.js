import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SKIP_LLM_SUMMARY = 'true';

import { query, pool } from '../db/pool.js';
import { deleteRepositorySafely } from '../db/repository-service.js';
import { snapshotDirectory } from '../scripts/sync_to_pg.js';
import { buildHomelabTagQuery } from '../scripts/generate_homelab_tags.js';
import { buildBackfillQuery } from '../scripts/backfill_embeddings.js';
import {
    searchBlobs,
    searchSymbols,
    getSymbolGraph,
    getTreeEntries,
    getBlob
} from '../server/git-engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_006_PATH = path.resolve(__dirname, '../db/migrations/006_repo_snapshot_membership.sql');

const SKIP_EPHEMERAL = (process.env.KRUSCH_EPHEMERAL === '1' || process.env.KRUSCH_GIT_MOCK_DB === '1')
    ? 'Requires real PostgreSQL with migration 006 (run against isolated temp DB)'
    : false;

test.after(async () => {
    await pool.end();
});

function alphaTag(prefix) {
    return `${prefix}${Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 8)}`;
}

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

test('snapshot membership: shared-SHA isolation, unscoped read survival, FTS path isolation, and safe deletion', { skip: SKIP_EPHEMERAL }, async (t) => {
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

    const sharedTok = alphaTag('sharedtok');
    const origNameA = alphaTag('orignamea');
    const renamedNameB = alphaTag('renamedb');
    const onlyATok = alphaTag('onlyatok');
    const helperSym = alphaTag('helperSym');
    const runnerSym = alphaTag('runnerSym');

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
    const importerCodeA = [
        `import { ${helperSym} } from './${origNameA}.js';`,
        `export function ${runnerSym}() { return ${helperSym}(21); }`,
        ''
    ].join('\n');
    const importerCodeB = [
        `import { ${helperSym} } from './${renamedNameB}.js';`,
        `export function ${runnerSym}() { return ${helperSym}(21); }`,
        ''
    ].join('\n');

    await writeFixtureFile(dirA, `src/${origNameA}.js`, sharedCode);
    await writeFixtureFile(dirA, 'src/entry.js', importerCodeA);
    await writeFixtureFile(dirA, 'src/only-a.js', uniqueACode);

    await writeFixtureFile(dirB, `src/${renamedNameB}.js`, sharedCode);
    await writeFixtureFile(dirB, 'src/entry.js', importerCodeB);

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

    const sharedBlobId = (await query(
        `SELECT blob_id FROM repo_files WHERE repository_id = $1 AND file_path = $2`,
        [snapA.repoId, `src/${origNameA}.js`]
    )).rows[0]?.blob_id;
    assert.ok(sharedBlobId);

    const onlyABlobId = (await query(
        `SELECT blob_id FROM repo_files WHERE repository_id = $1 AND file_path = 'src/only-a.js'`,
        [snapA.repoId]
    )).rows[0]?.blob_id;
    assert.ok(onlyABlobId);

    const treeBIds = (await query(
        `SELECT tree_id FROM repo_trees WHERE repository_id = $1`,
        [snapB.repoId]
    )).rows.map((r) => r.tree_id);
    assert.ok(treeBIds.length > 0);

    // Lexical FTS isolation: searching Repo B for Repo A's original filename must NOT return Repo B's renamed path
    const crossPathLeak = await searchBlobs(origNameA, 10, snapB.repoId, {
        search_type: 'keyword',
        include_bridges: false
    });
    assert.equal(crossPathLeak.length, 0, 'Original owner filename must not leak into Repo B content_tsv/path_tsv search');

    // Seed an unrelated legacy repo (active_snapshot_id IS NULL) and a direct NULL file_path blob
    const legacyRepoName = `l0_legacy_guard_${suffix}`;
    const legacyRepoId = (await query(
        `INSERT INTO repositories (name, description) VALUES ($1, 'legacy guard') RETURNING id`,
        [legacyRepoName]
    )).rows[0].id;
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

    // Safely delete Repo A (original owner of sharedBlobId)
    const delResult = await deleteRepositorySafely(snapA.repoId);
    assert.equal(delResult.deleted, true);

    assert.equal((await query(`SELECT id FROM blobs WHERE id = $1`, [legacyBlobId])).rows.length, 1, 'Legacy repo blob must survive GC');
    assert.equal((await query(`SELECT id FROM blobs WHERE id = $1`, [legacyNullBlobId])).rows.length, 1, 'NULL file_path blob on active repo must survive GC');
    assert.equal((await query(`SELECT id FROM blobs WHERE id = $1`, [onlyABlobId])).rows.length, 0, 'Repo A-only blob should be GCd');
    assert.equal((await query(`SELECT id FROM blobs WHERE id = $1`, [sharedBlobId])).rows.length, 1, 'Shared blob must survive Repo A deletion');

    // Unscoped getBlob must still resolve surviving shared object via Repo B's repo_files membership
    const unscopedAfter = await getBlob(sharedBlobId);
    assert.ok(unscopedAfter, 'Unscoped getBlob must survive original owner deletion');
    assert.equal(Number(unscopedAfter.repository_id), snapB.repoId);
    assert.equal(unscopedAfter.project, repoBName);
    assert.equal(unscopedAfter.file_path, `src/${renamedNameB}.js`);

    // Scoped Repo B reads, trees, search, symbols, and graph must survive 100%
    const blobBAfter = await getBlob(sharedBlobId, query, snapB.repoId);
    assert.equal(Number(blobBAfter?.repository_id), snapB.repoId);
    assert.equal(blobBAfter?.file_path, `src/${renamedNameB}.js`);

    for (const tid of treeBIds) {
        const entries = await getTreeEntries(tid, snapB.repoId);
        assert.ok(entries.length > 0, `Repo B tree ${tid} entries must survive`);
    }

    const searchBAfter = await searchBlobs(sharedTok, 10, snapB.repoId, {
        search_type: 'keyword',
        include_bridges: false
    });
    assert.ok(searchBAfter.some((r) => r.file_path === `src/${renamedNameB}.js`));

    const symBAfter = await searchSymbols(helperSym, 5, snapB.repoId, { semantic: false });
    assert.ok(symBAfter.some((s) => s.symbol_name === helperSym && s.file_path === `src/${renamedNameB}.js`));

    const graphBAfter = await getSymbolGraph(`src/${renamedNameB}.js`, snapB.repoId);
    assert.ok(graphBAfter.symbols.some((s) => s.symbol_name === helperSym));
    assert.ok(graphBAfter.dependents.some((d) => d.source_path === 'src/entry.js'));

    // Seed an inactive residual ghost.js membership under Repo B (snapshot_id = NULL)
    // to prove BOTH buildHomelabTagQuery and buildBackfillQuery enforce rf.snapshot_id = r.active_snapshot_id
    const ghostBlobId = `gho${suffix.replace(/[^a-z0-9]/gi, '').padEnd(37, '0').slice(0, 37)}`;
    await query(
        `INSERT INTO blobs (id, repository_id, size, file_name, file_path, summary, storage_mode, embedding, embed_model)
         VALUES ($1, $2, 120, 'ghost.js', 'src/ghost.js', NULL, 'pointer', NULL, NULL)`,
        [ghostBlobId, snapB.repoId]
    );
    await query(
        `INSERT INTO repo_files (repository_id, file_path, file_name, blob_id, snapshot_id)
         VALUES ($1, 'src/ghost.js', 'ghost.js', $2, NULL)`,
        [snapB.repoId, ghostBlobId]
    );

    // Verify production query builders return the exact surviving renamed active row (not empty / not original owner / not ghost.js)
    await query(`UPDATE blobs SET embedding = NULL, embed_model = NULL, summary = NULL WHERE id = $1`, [sharedBlobId]);
    const tagQ = buildHomelabTagQuery({ repoFilter: repoBName, useRepoFiles: true });
    const tagRes = await query(tagQ.queryText, tagQ.params);
    assert.ok(
        tagRes.rows.some((r) => r.id === sharedBlobId && r.repo_name === repoBName && r.file_path === `src/${renamedNameB}.js`),
        'buildHomelabTagQuery(useRepoFiles: true) must select surviving renamed shared blob'
    );
    assert.ok(
        !tagRes.rows.some((r) => r.repo_name === repoAName || r.file_path === `src/${origNameA}.js` || r.file_path === 'src/ghost.js'),
        'buildHomelabTagQuery must exclude deleted original owner and inactive ghost membership'
    );

    const bfQ = buildBackfillQuery({ projectFilter: repoBName, useRepoFiles: true });
    const bfRes = await query(bfQ.queryText, bfQ.params);
    assert.ok(
        bfRes.rows.some((r) => r.id === sharedBlobId && r.repo_name === repoBName && r.file_path === `src/${renamedNameB}.js`),
        'buildBackfillQuery(useRepoFiles: true) must select surviving renamed unembedded shared blob'
    );
    assert.ok(
        !bfRes.rows.some((r) => r.repo_name === repoAName || r.file_path === `src/${origNameA}.js` || r.file_path === 'src/ghost.js'),
        'buildBackfillQuery must exclude deleted original owner and inactive ghost membership'
    );

    // Verify FTS superset prefilter never drops unsplit camelCase->lowercase lexeme matches (fooBar -> foobar)
    // AND never double-stems English lexemes (defenSive -> defensive)
    await query(`UPDATE blobs SET summary = 'handles foobar normalization cleanly with defensive checks' WHERE id = $1`, [sharedBlobId]);
    const camelHits = await searchBlobs('fooBar', 10, snapB.repoId, {
        search_type: 'keyword',
        include_bridges: false
    });
    assert.ok(
        camelHits.some((r) => r.id === sharedBlobId),
        'FTS prefilter must preserve unsplit simple/english lexeme matches like fooBar -> foobar'
    );
    const stemHits = await searchBlobs('defenSive', 10, snapB.repoId, {
        search_type: 'keyword',
        include_bridges: false
    });
    assert.ok(
        stemHits.some((r) => r.id === sharedBlobId),
        'FTS prefilter must not double-stem English lexemes like defenSive -> defensive'
    );

    // No-op deleteRepositorySafely must include gcCommits: 0
    const noopDel = await deleteRepositorySafely(2147483000);
    assert.deepEqual(noopDel, { deleted: false, gcCommits: 0, gcTrees: 0, gcBlobs: 0 });
});

test('snapshot membership: delete, rename, directory removal, and migration 006 replay never resurrect pruned paths', { skip: SKIP_EPHEMERAL }, async (t) => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const repoName = `l0_prune_${suffix}`;
    const dir = await makeTempDir('kg-l0-prune-');

    t.after(async () => {
        await cleanupRepos([repoName]);
        await fs.rm(dir, { recursive: true, force: true });
    });

    const oldSym = alphaTag('staleOld');
    const keepTok = alphaTag('keepFile');
    const goneTok = alphaTag('goneDir');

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

    await fs.rename(path.join(dir, 'pkg/old.js'), path.join(dir, 'pkg/renamed.js'));
    await fs.rm(path.join(dir, 'removed-dir'), { recursive: true, force: true });

    await snapshotDirectory(dir, opts);

    const filesAfter = (await query(`SELECT file_path FROM repo_files WHERE repository_id = $1 ORDER BY file_path`, [snap1.repoId])).rows.map((r) => r.file_path);
    assert.deepEqual(filesAfter, ['pkg/keep.js', 'pkg/renamed.js']);

    // Replay migration 006 Sections 5 and 6 (avoids DDL ACCESS EXCLUSIVE locks during parallel test runs)
    // Verify BOTH pruned paths are not resurrected AND a managed-empty repo stays active_snapshot_id IS NULL
    const managedEmptyName = `l0_managed_empty_${suffix}`;
    const managedEmptyId = (await query(
        `INSERT INTO repositories (name, description) VALUES ($1, 'managed empty') RETURNING id`,
        [managedEmptyName]
    )).rows[0].id;
    t.after(async () => {
        await query(`DELETE FROM repositories WHERE id = $1`, [managedEmptyId]);
    });
    const dummyBlobId = (await query(`SELECT blob_id FROM repo_files WHERE repository_id = $1 LIMIT 1`, [snap1.repoId])).rows[0].blob_id;
    await query(`INSERT INTO repo_snapshots (repository_id, status, error_message) VALUES ($1, 'aborted', 'failed')`, [managedEmptyId]);
    await query(`INSERT INTO repo_files (repository_id, file_path, file_name, blob_id) VALUES ($1, 'residual.js', 'residual.js', $2)`, [managedEmptyId, dummyBlobId]);

    const migSql = await fs.readFile(MIGRATION_006_PATH, 'utf-8');
    const backfillStart = migSql.indexOf('-- 5. Idempotent backfill');
    assert.ok(backfillStart !== -1, 'Could not locate migration 006 Section 5 backfill');
    await query(migSql.slice(backfillStart));

    const filesAfterReplay = (await query(`SELECT file_path FROM repo_files WHERE repository_id = $1 ORDER BY file_path`, [snap1.repoId])).rows.map((r) => r.file_path);
    assert.deepEqual(filesAfterReplay, ['pkg/keep.js', 'pkg/renamed.js'], 'Migration 006 replay must not resurrect pruned paths');

    const managedEmptyAfter = (await query(`SELECT active_snapshot_id FROM repositories WHERE id = $1`, [managedEmptyId])).rows[0];
    assert.equal(managedEmptyAfter.active_snapshot_id, null, 'Migration 006 Section 6 must not reactivate a managed-empty repository');

    const goneSearch = await searchBlobs(goneTok, 10, snap1.repoId, {
        search_type: 'keyword',
        include_bridges: false
    });
    assert.equal(goneSearch.length, 0, 'Deleted directory file must not appear in search');

    const oldSymRows = await searchSymbols(oldSym, 10, snap1.repoId, { semantic: false });
    assert.ok(oldSymRows.some((s) => s.symbol_name === oldSym && s.file_path === 'pkg/renamed.js'));
    assert.ok(oldSymRows.every((s) => s.file_path !== 'pkg/old.js'));

    const oldGraph = await getSymbolGraph('pkg/old.js', snap1.repoId);
    assert.equal(oldGraph.symbols.length, 0);
    assert.equal(oldGraph.imports.length, 0);
});

test('snapshot membership: empty repo snapshot clears files, trees, symbols, real import edges, and main branch', { skip: SKIP_EPHEMERAL }, async (t) => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const repoName = `l0_empty_${suffix}`;
    const dir = await makeTempDir('kg-l0-empty-');

    t.after(async () => {
        await cleanupRepos([repoName]);
        await fs.rm(dir, { recursive: true, force: true });
    });

    await writeFixtureFile(dir, 'dep.js', `export function depFn() { return 42; }\n`);
    await writeFixtureFile(dir, 'a.js', `import { depFn } from './dep.js';\nexport function tempA() { return depFn(); }\n`);
    const opts = {
        repoName,
        embedCentroidFn: fakeEmbedCentroid,
        embedBatchFn: fakeEmbedBatch,
        embedSymbols: false
    };

    const snap1 = await snapshotDirectory(dir, opts);
    const beforeCounts = (await query(`
        SELECT
            (SELECT COUNT(*)::int FROM repo_files WHERE repository_id = $1) AS files,
            (SELECT COUNT(*)::int FROM code_symbols WHERE repository_id = $1) AS syms,
            (SELECT COUNT(*)::int FROM code_symbol_edges WHERE repository_id = $1) AS edges
    `, [snap1.repoId])).rows[0];
    assert.equal(beforeCounts.files, 2);
    assert.ok(beforeCounts.syms > 0, 'Must seed symbols before emptying');
    assert.ok(beforeCounts.edges > 0, 'Must seed real import edge before emptying');

    await fs.rm(path.join(dir, 'dep.js'));
    await fs.rm(path.join(dir, 'a.js'));
    await snapshotDirectory(dir, opts);

    const counts = (await query(`
        SELECT
            (SELECT COUNT(*)::int FROM repo_files WHERE repository_id = $1) AS files,
            (SELECT COUNT(*)::int FROM repo_trees WHERE repository_id = $1) AS trees,
            (SELECT COUNT(*)::int FROM code_symbols WHERE repository_id = $1) AS syms,
            (SELECT COUNT(*)::int FROM code_symbol_edges WHERE repository_id = $1) AS edges,
            (SELECT COUNT(*)::int FROM branches WHERE repository_id = $1 AND name = 'main') AS main_branch
    `, [snap1.repoId])).rows[0];
    assert.deepEqual(counts, { files: 0, trees: 0, syms: 0, edges: 0, main_branch: 0 });
});

test('snapshot membership: mid-traversal abort preserves same-path SHA, symbols, and imports; failed first snapshot hides partial data', { skip: SKIP_EPHEMERAL }, async (t) => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const repoName = `l0_abort_${suffix}`;
    const firstFailRepo = `l0_first_fail_${suffix}`;
    const dir = await makeTempDir('kg-l0-abort-');
    const firstDir = await makeTempDir('kg-l0-first-');

    t.after(async () => {
        await cleanupRepos([repoName, firstFailRepo]);
        await fs.rm(dir, { recursive: true, force: true });
        await fs.rm(firstDir, { recursive: true, force: true });
    });

    const origSymOne = alphaTag('origOne');
    const origSymTwo = alphaTag('origTwo');
    const newSymOne = alphaTag('newOne');
    const newSymTwo = alphaTag('newTwo');
    const firstPartialSym = alphaTag('firstPart');

    await writeFixtureFile(dir, 'one.js', `import { ${origSymTwo} } from './two.js';\nexport function ${origSymOne}() { return ${origSymTwo}(); }\n`);
    await writeFixtureFile(dir, 'two.js', `export function ${origSymTwo}() { return 2; }\n`);

    const opts = {
        repoName,
        embedCentroidFn: fakeEmbedCentroid,
        embedBatchFn: fakeEmbedBatch,
        embedSymbols: false
    };

    const snap1 = await snapshotDirectory(dir, opts);
    const activeBefore = (await query(`SELECT active_snapshot_id FROM repositories WHERE id = $1`, [snap1.repoId])).rows[0].active_snapshot_id;
    const origBlobOne = (await query(`SELECT blob_id FROM repo_files WHERE repository_id = $1 AND file_path = 'one.js'`, [snap1.repoId])).rows[0].blob_id;

    // Modify BOTH existing files (changing symbols and imports), fail on 2nd callback
    await writeFixtureFile(dir, 'one.js', `import { ${newSymTwo} } from './new-dep.js';\nexport function ${newSymOne}() { return ${newSymTwo}(); }\n`);
    await writeFixtureFile(dir, 'two.js', `export function ${newSymTwo}() { return 99; }\n`);

    let seen = 0;
    await assert.rejects(
        () => snapshotDirectory(dir, {
            ...opts,
            onFile: async () => {
                seen++;
                if (seen === 2) throw new Error('Injected mid-traversal failure');
            }
        }),
        /Injected mid-traversal failure/
    );

    const activeAfter = (await query(`SELECT active_snapshot_id FROM repositories WHERE id = $1`, [snap1.repoId])).rows[0].active_snapshot_id;
    assert.equal(activeAfter, activeBefore);
    const latestSnap = (await query(`SELECT status, error_message FROM repo_snapshots WHERE repository_id = $1 ORDER BY id DESC LIMIT 1`, [snap1.repoId])).rows[0];
    assert.equal(latestSnap.status, 'aborted');

    // Original SHA, original symbols, and original imports must remain intact (zero staged AST leakage!)
    const blobOneAfter = (await query(`SELECT blob_id FROM repo_files WHERE repository_id = $1 AND file_path = 'one.js'`, [snap1.repoId])).rows[0].blob_id;
    assert.equal(blobOneAfter, origBlobOne);
    const graphOne = await getSymbolGraph('one.js', snap1.repoId);
    assert.ok(graphOne.symbols.some((s) => s.symbol_name === origSymOne));
    assert.ok(!graphOne.symbols.some((s) => s.symbol_name === newSymOne));
    assert.ok(graphOne.imports.some((i) => i.target_path === './two.js'));
    assert.ok(!graphOne.imports.some((i) => i.target_path === './new-dep.js'));
    assert.equal((await searchSymbols(newSymOne, 5, snap1.repoId, { semantic: false })).length, 0);

    // Failed FIRST snapshot must NOT expose partial unpublished objects via legacy fallback
    const secondPartialSym = alphaTag('secondPart');
    await writeFixtureFile(firstDir, 'a.js', `export function ${firstPartialSym}() { return 1; }\n`);
    await writeFixtureFile(firstDir, 'b.js', `export function ${secondPartialSym}() { return 2; }\n`);
    let firstSeen = 0;
    let firstProcessedPath = null;
    await assert.rejects(
        () => snapshotDirectory(firstDir, {
            repoName: firstFailRepo,
            embedCentroidFn: fakeEmbedCentroid,
            embedBatchFn: fakeEmbedBatch,
            embedSymbols: false,
            onFile: async (relPath) => {
                firstSeen++;
                if (firstSeen === 1) firstProcessedPath = relPath;
                if (firstSeen === 2) throw new Error('First snapshot failed');
            }
        }),
        /First snapshot failed/
    );
    assert.ok(firstProcessedPath, 'Must capture first processed file path');
    const firstRepoRow = (await query(`SELECT id, active_snapshot_id FROM repositories WHERE name = $1`, [firstFailRepo])).rows[0];
    assert.equal(firstRepoRow.active_snapshot_id, null);

    // Require physical blob row to exist and seed physical AST row to prove read guards (not empty tables) hide it
    const partialBlobRow = (await query(`SELECT id FROM blobs WHERE repository_id = $1 LIMIT 1`, [firstRepoRow.id])).rows[0];
    assert.ok(partialBlobRow?.id, 'First processed blob must physically exist in blobs');
    const hiddenSym = firstProcessedPath === 'a.js' ? firstPartialSym : secondPartialSym;
    await query(
        `INSERT INTO code_symbols (blob_id, repository_id, file_path, symbol_name, symbol_type, start_line, end_line, signature, content, symbol_hash)
         VALUES ($1, $2, $3, $4, 'function', 1, 1, $5, $6, 'hiddenhash1234')`,
        [partialBlobRow.id, firstRepoRow.id, firstProcessedPath, hiddenSym, `export function ${hiddenSym}()`, `export function ${hiddenSym}() {}`]
    );

    assert.equal(await getBlob(partialBlobRow.id, query, firstRepoRow.id), null, 'Scoped getBlob must hide failed first snapshot blob');
    assert.equal(await getBlob(partialBlobRow.id), null, 'Unscoped getBlob must hide failed first snapshot blob');
    assert.equal((await searchBlobs(hiddenSym, 5, firstRepoRow.id, { search_type: 'keyword', include_bridges: false })).length, 0);
    assert.equal((await searchSymbols(hiddenSym, 5, firstRepoRow.id, { semantic: false })).length, 0);
    const partialGraph = await getSymbolGraph(firstProcessedPath, firstRepoRow.id);
    assert.deepEqual(partialGraph.symbols, []);
});

test('snapshot membership: concurrent divergent publishes & NULL-head branch update produce one coherent snapshot', { skip: SKIP_EPHEMERAL }, async (t) => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const repoName = `l0_concurrent_${suffix}`;
    const dirA = await makeTempDir('kg-l0-conc-a-');
    const dirB = await makeTempDir('kg-l0-conc-b-');

    t.after(async () => {
        await cleanupRepos([repoName]);
        await fs.rm(dirA, { recursive: true, force: true });
        await fs.rm(dirB, { recursive: true, force: true });
    });

    const symA = alphaTag('winnerA');
    const symB = alphaTag('winnerB');
    await writeFixtureFile(dirA, 'depA.js', `export function helperA() { return 1; }\n`);
    await writeFixtureFile(dirA, 'index.js', `import { helperA } from './depA.js';\nexport function ${symA}() { return helperA(); }\n`);

    await writeFixtureFile(dirB, 'depB.js', `export function helperB() { return 2; }\n`);
    await writeFixtureFile(dirB, 'index.js', `import { helperB } from './depB.js';\nexport function ${symB}() { return helperB(); }\n`);

    // Synchronize both concurrent first-snapshot writers with a barrier to exercise both
    // atomic repo upsert (no 23505) and serialized coherent publish
    let arrived = 0;
    let releaseBarrier;
    const barrier = new Promise((resolve) => {
        releaseBarrier = resolve;
    });
    const waitAtBarrier = async () => {
        arrived++;
        if (arrived === 2) releaseBarrier();
        await barrier;
    };

    const [r1, r2] = await Promise.all([
        snapshotDirectory(dirA, { repoName, embedCentroidFn: fakeEmbedCentroid, embedBatchFn: fakeEmbedBatch, embedSymbols: false, onFile: async (rel) => { if (rel === 'index.js') await waitAtBarrier(); } }),
        snapshotDirectory(dirB, { repoName, embedCentroidFn: fakeEmbedCentroid, embedBatchFn: fakeEmbedBatch, embedSymbols: false, onFile: async (rel) => { if (rel === 'index.js') await waitAtBarrier(); } })
    ]);
    assert.equal(r1.repoId, r2.repoId);

    const activeRes = (await query(`SELECT active_snapshot_id FROM repositories WHERE id = $1`, [r1.repoId])).rows[0];
    const activeId = String(activeRes.active_snapshot_id);
    const winningA = activeId === String(r1.snapshotId);
    assert.ok(winningA || activeId === String(r2.snapshotId));

    const filePaths = (await query(`SELECT file_path FROM repo_files WHERE repository_id = $1 ORDER BY file_path`, [r1.repoId])).rows.map((r) => r.file_path);
    const expectedFiles = winningA ? ['depA.js', 'index.js'] : ['depB.js', 'index.js'];
    assert.deepEqual(filePaths, expectedFiles, 'repo_files must match the single winning fixture');

    const distinctFileSnaps = (await query(`SELECT DISTINCT snapshot_id::text AS sid FROM repo_files WHERE repository_id = $1`, [r1.repoId])).rows.map((r) => r.sid);
    assert.deepEqual(distinctFileSnaps, [activeId]);
    const distinctTreeSnaps = (await query(`SELECT DISTINCT snapshot_id::text AS sid FROM repo_trees WHERE repository_id = $1`, [r1.repoId])).rows.map((r) => r.sid);
    assert.deepEqual(distinctTreeSnaps, [activeId]);

    const idxGraph = await getSymbolGraph('index.js', r1.repoId);
    assert.ok(idxGraph.symbols.some((s) => s.symbol_name === (winningA ? symA : symB)));
    assert.ok(!idxGraph.symbols.some((s) => s.symbol_name === (winningA ? symB : symA)));
    assert.ok(idxGraph.imports.some((i) => i.target_path === (winningA ? './depA.js' : './depB.js')));

    const branchCommit = (await query(`SELECT commit_id FROM branches WHERE repository_id = $1 AND name = 'main'`, [r1.repoId])).rows[0]?.commit_id;
    assert.equal(branchCommit, winningA ? r1.commitSha : r2.commitSha);

    // NULL-head branch row must update cleanly via ON CONFLICT without 23505
    await query(`UPDATE branches SET commit_id = NULL WHERE repository_id = $1 AND name = 'main'`, [r1.repoId]);
    await writeFixtureFile(dirA, 'extra.js', `export function extraAfterNull() { return 7; }\n`);
    const snapAfterNull = await snapshotDirectory(dirA, {
        repoName,
        embedCentroidFn: fakeEmbedCentroid,
        embedBatchFn: fakeEmbedBatch,
        embedSymbols: false
    });
    const branchAfterNull = (await query(`SELECT commit_id FROM branches WHERE repository_id = $1 AND name = 'main'`, [r1.repoId])).rows[0]?.commit_id;
    assert.equal(branchAfterNull, snapAfterNull.commitSha);
});

test('snapshot membership: deleting first repo sharing a commit preserves surviving repo branch commit', { skip: SKIP_EPHEMERAL }, async (t) => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const repoA = `l0_commit_a_${suffix}`;
    const repoB = `l0_commit_b_${suffix}`;
    const sharedCommit = `com${suffix.replace(/[^a-z0-9]/gi, '').padEnd(37, '0').slice(0, 37)}`;
    const sharedTree = `tre${suffix.replace(/[^a-z0-9]/gi, '').padEnd(37, '0').slice(0, 37)}`;

    const idA = (await query(`INSERT INTO repositories (name, description) VALUES ($1, 'A') RETURNING id`, [repoA])).rows[0].id;
    const idB = (await query(`INSERT INTO repositories (name, description) VALUES ($1, 'B') RETURNING id`, [repoB])).rows[0].id;
    t.after(async () => {
        await cleanupRepos([repoA, repoB]);
    });

    await query(`INSERT INTO trees (id, repository_id) VALUES ($1, $2)`, [sharedTree, idA]);
    await query(`INSERT INTO commits (id, repository_id, tree_id, parent_id, message, author) VALUES ($1, $2, $3, NULL, 'shared', 'test')`, [sharedCommit, idA, sharedTree]);
    await query(`INSERT INTO branches (repository_id, name, commit_id) VALUES ($1, 'main', $2)`, [idA, sharedCommit]);
    await query(`INSERT INTO branches (repository_id, name, commit_id) VALUES ($1, 'main', $2)`, [idB, sharedCommit]);

    await deleteRepositorySafely(idA);

    const bBranch = (await query(`SELECT commit_id FROM branches WHERE repository_id = $1 AND name = 'main'`, [idB])).rows[0];
    assert.equal(bBranch.commit_id, sharedCommit, 'Deleting first repo must not cascade-null second repo branch commit_id');
});
