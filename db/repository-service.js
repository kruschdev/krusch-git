import { query, pool } from './pool.js';

export async function createRepository(name, description = '') {
    try {
        const res = await query(
            `INSERT INTO repositories (name, description) VALUES ($1, $2) RETURNING *`,
            [name, description]
        );
        return res.rows[0];
    } catch (err) {
        if (err && err.code === '23505') {
            console.warn('createRepository warning: Repository name already exists');
            const duplicateErr = new Error('Repository already exists');
            duplicateErr.code = '23505';
            duplicateErr.status = 400;
            throw duplicateErr;
        }
        console.error('createRepository error:', err?.message || 'Database error');
        throw err;
    }
}

export async function getRepositories() {
    try {
        const res = await query(`SELECT * FROM repositories ORDER BY created_at DESC`);
        return res.rows;
    } catch (err) {
        console.error('getRepositories error:', err);
        throw err;
    }
}

export async function getRepository(id) {
    try {
        const res = await query(`SELECT * FROM repositories WHERE id = $1`, [id]);
        return res.rows[0];
    } catch (err) {
        console.error('getRepository error:', err);
        throw err;
    }
}

/**
 * Garbage-collect immutable trees and blobs that are no longer referenced by any
 * repository membership, commit, tree entry, symbol, or dependency edge.
 * Callers running outside an existing GC transaction should omit `options.client`.
 *
 * @param {{ client?: object, poolImpl?: object }} [options={}]
 * @returns {Promise<{ gcTrees: number, gcBlobs: number }>}
 */
export async function gcUnreferencedObjects({ client = null, poolImpl = pool } = {}) {
    const ownsClient = !client;
    const dbClient = client || (await poolImpl.connect());
    try {
        if (ownsClient) {
            await dbClient.query('BEGIN');
            await dbClient.query(`SELECT pg_advisory_xact_lock(hashtext('krusch_git_gc'))`);
        }

        // 0. Atomically expire stale staging snapshots and sweep pins from expired or aborted snapshots
        await dbClient.query(`
            WITH expired AS (
                UPDATE repo_snapshots
                   SET status = 'aborted',
                       error_message = COALESCE(error_message, 'Staging lease expired during GC')
                 WHERE status = 'staging'
                   AND lease_expires_at <= clock_timestamp()
                RETURNING id
            )
            DELETE FROM repo_snapshot_staging_objects so
             WHERE so.snapshot_id IN (SELECT id FROM expired)
                OR EXISTS (
                    SELECT 1 FROM repo_snapshots rs
                     WHERE rs.id = so.snapshot_id AND rs.status = 'aborted'
                )
        `);

        // 1. Delete unreferenced commits bottom-up (checking branches, snapshots, parent ancestry, and active staging leases)
        let gcCommits = 0;
        while (true) {
            const commitDel = await dbClient.query(`
                DELETE FROM commits c
                 WHERE NOT EXISTS (SELECT 1 FROM branches br WHERE br.commit_id = c.id)
                   AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.commit_id = c.id)
                   AND NOT EXISTS (SELECT 1 FROM commits child WHERE child.parent_id = c.id)
                   AND NOT EXISTS (
                       SELECT 1 FROM repo_snapshot_staging_objects so
                        JOIN repo_snapshots rs ON rs.id = so.snapshot_id
                        WHERE rs.status = 'staging'
                          AND rs.lease_expires_at > clock_timestamp()
                          AND so.object_type = 'commit'
                          AND so.object_id = c.id
                   )
                   AND (
                       c.repository_id IS NULL
                       OR EXISTS (
                           SELECT 1 FROM repositories r
                            WHERE r.id = c.repository_id
                              AND (
                                  r.active_snapshot_id IS NOT NULL
                                  OR EXISTS (SELECT 1 FROM repo_snapshots rs_own WHERE rs_own.repository_id = r.id)
                              )
                       )
                   )
                RETURNING c.id
            `);
            const count = commitDel.rowCount ?? (Array.isArray(commitDel.rows) ? commitDel.rows.length : 0);
            gcCommits += count;
            if (count === 0) break;
        }

        // 2. Delete unreferenced trees bottom-up (iteratively in case parent trees held child refs)
        let gcTrees = 0;
        while (true) {
            const treeDel = await dbClient.query(`
                DELETE FROM trees t
                 WHERE NOT EXISTS (SELECT 1 FROM repo_trees rt WHERE rt.tree_id = t.id)
                   AND NOT EXISTS (SELECT 1 FROM commits c WHERE c.tree_id = t.id)
                   AND NOT EXISTS (SELECT 1 FROM tree_entries te WHERE te.type = 'tree' AND te.object_id = t.id)
                   AND NOT EXISTS (
                       SELECT 1 FROM repo_snapshot_staging_objects so
                        JOIN repo_snapshots rs ON rs.id = so.snapshot_id
                        WHERE rs.status = 'staging'
                          AND rs.lease_expires_at > clock_timestamp()
                          AND so.object_type = 'tree'
                          AND so.object_id = t.id
                   )
                   AND (
                       t.repository_id IS NULL
                       OR EXISTS (
                           SELECT 1 FROM repositories r
                            WHERE r.id = t.repository_id
                              AND (
                                  r.active_snapshot_id IS NOT NULL
                                  OR EXISTS (SELECT 1 FROM repo_snapshots rs_own WHERE rs_own.repository_id = r.id)
                              )
                       )
                   )
                RETURNING t.id
            `);
            const count = treeDel.rowCount ?? (Array.isArray(treeDel.rows) ? treeDel.rows.length : 0);
            gcTrees += count;
            if (count === 0) break;
        }

        // 3. Delete unreferenced blobs (respecting repo_files, tree_entries, symbols/edges, and active staging leases)
        const blobDel = await dbClient.query(`
            DELETE FROM blobs b
             WHERE NOT EXISTS (SELECT 1 FROM repo_files rf WHERE rf.blob_id = b.id)
               AND NOT EXISTS (SELECT 1 FROM tree_entries te WHERE te.type = 'blob' AND te.object_id = b.id)
               AND NOT EXISTS (SELECT 1 FROM code_symbols cs WHERE cs.blob_id = b.id)
               AND NOT EXISTS (SELECT 1 FROM code_symbol_edges cse WHERE cse.source_blob_id = b.id)
               AND NOT EXISTS (
                   SELECT 1 FROM repo_snapshot_staging_objects so
                    JOIN repo_snapshots rs ON rs.id = so.snapshot_id
                    WHERE rs.status = 'staging'
                      AND rs.lease_expires_at > clock_timestamp()
                      AND so.object_type = 'blob'
                      AND so.object_id = b.id
               )
               AND (
                   b.repository_id IS NULL
                   OR (
                       b.file_path IS NOT NULL
                       AND EXISTS (
                           SELECT 1 FROM repositories r
                            WHERE r.id = b.repository_id
                              AND (
                                  r.active_snapshot_id IS NOT NULL
                                  OR EXISTS (SELECT 1 FROM repo_snapshots rs_own WHERE rs_own.repository_id = r.id)
                              )
                       )
                   )
               )
            RETURNING b.id
        `);
        const gcBlobs = blobDel.rowCount ?? (Array.isArray(blobDel.rows) ? blobDel.rows.length : 0);

        if (ownsClient) {
            await dbClient.query('COMMIT');
        }
        return { gcCommits, gcTrees, gcBlobs };
    } catch (err) {
        if (ownsClient) {
            try {
                await dbClient.query('ROLLBACK');
            } catch (rbErr) {
                console.error('[gcUnreferencedObjects] Rollback failed:', rbErr.message);
            }
        }
        throw err;
    } finally {
        if (ownsClient) {
            dbClient.release();
        }
    }
}

/**
 * Safely delete a repository without cascading into blobs or trees still referenced
 * by another repository. Deletes repo membership rows and garbage-collects only
 * genuinely unreferenced objects inside a single advisory-locked transaction.
 *
 * @param {number} repoId
 * @param {{ poolImpl?: object }} [options={}]
 * @returns {Promise<{ deleted: boolean, gcTrees: number, gcBlobs: number }>}
 */
export async function deleteRepositorySafely(repoId, { poolImpl = pool } = {}) {
    const id = Number(repoId);
    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new TypeError(`repoId must be a positive safe integer (got ${repoId})`);
    }
    const client = await poolImpl.connect();
    try {
        await client.query('BEGIN');
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('krusch_git_gc'))`);
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('krusch_git_repo_publish'), $1)`, [id]);

        // Clear active_snapshot_id FK before cascading repo_snapshots -> repositories
        await client.query(`UPDATE repositories SET active_snapshot_id = NULL WHERE id = $1`, [id]);
        const delRes = await client.query(`DELETE FROM repositories WHERE id = $1 RETURNING id`, [id]);
        const deleted = (delRes.rowCount ?? (Array.isArray(delRes.rows) ? delRes.rows.length : 0)) > 0;
        if (!deleted) {
            await client.query('COMMIT');
            return { deleted: false, gcCommits: 0, gcTrees: 0, gcBlobs: 0 };
        }

        const { gcCommits, gcTrees, gcBlobs } = await gcUnreferencedObjects({ client });
        await client.query('COMMIT');
        return { deleted: true, gcCommits, gcTrees, gcBlobs };
    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch (rbErr) {
            console.error('[deleteRepositorySafely] Rollback failed:', rbErr.message);
        }
        throw err;
    } finally {
        client.release();
    }
}
