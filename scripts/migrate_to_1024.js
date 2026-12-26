#!/usr/bin/env node

/**
 * Dimension-aware, transactional vector(1024) migration scoped exclusively to krusch-git `blobs`.
 *
 * Safeguards (P0-02):
 * - Inspects existing `blobs.embedding` column type via `pg_attribute` / `format_type`.
 * - No-ops cleanly if already `vector(1024)` (never drops existing vectors).
 * - Refuses to drop non-1024 populated embeddings unless `force: true` (`--force`) is explicitly passed.
 * - Does NOT alter unrelated tables (e.g., `ide_agent_memory`, `ide_agent_nuggets`).
 * - Wraps DDL in BEGIN/COMMIT/ROLLBACK.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../db/pool.js';

export async function migrateVectorColumn({ client, force = false } = {}) {
    if (!client || typeof client.query !== 'function') {
        throw new TypeError('client with query() is required');
    }

    const colRes = await client.query(`
        SELECT format_type(a.atttypid, a.atttypmod) AS col_type
        FROM pg_attribute a
        JOIN pg_class c ON a.attrelid = c.oid
        JOIN pg_namespace n ON c.relnamespace = n.oid
        WHERE c.relname = 'blobs'
          AND a.attname = 'embedding'
          AND a.attnum > 0
          AND NOT a.attisdropped
          AND n.nspname = current_schema()
        LIMIT 1
    `);

    const currentType = colRes.rows[0]?.col_type || null;
    if (currentType === 'vector(1024)') {
        return { status: 'already_1024', previousType: currentType };
    }

    if (currentType && !force) {
        const countRes = await client.query(`SELECT count(*)::int AS cnt FROM blobs WHERE embedding IS NOT NULL`);
        const populatedCount = Number(countRes.rows[0]?.cnt || 0);
        if (populatedCount > 0) {
            throw new Error(
                `Refusing to drop blobs.embedding (${currentType}) containing ${populatedCount} populated vector(s). Re-run with --force after backup.`
            );
        }
    }

    await client.query('BEGIN');
    try {
        await client.query('DROP INDEX IF EXISTS blobs_embedding_idx');
        if (currentType) {
            await client.query('ALTER TABLE blobs DROP COLUMN embedding');
        }
        await client.query('ALTER TABLE blobs ADD COLUMN embedding vector(1024)');
        await client.query('CREATE INDEX blobs_embedding_idx ON blobs USING hnsw (embedding vector_cosine_ops)');
        await client.query('COMMIT');
        return { status: 'migrated', previousType: currentType };
    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch (rbErr) {
            console.error('[migrate_to_1024] Rollback failed:', rbErr.message);
        }
        throw err;
    }
}

async function migrate(cliArgs = process.argv.slice(2)) {
    const force = cliArgs.includes('--force');
    console.log('Connecting to database...');
    const client = await pool.connect();
    try {
        const result = await migrateVectorColumn({ client, force });
        if (result.status === 'already_1024') {
            console.log('✅ blobs.embedding is already vector(1024); no-op.');
        } else {
            console.log(`✅ Migrated blobs.embedding (${result.previousType || 'absent'} -> vector(1024)).`);
        }
    } catch (err) {
        console.error('❌ Migration failed:', err.message);
        process.exitCode = 1;
    } finally {
        client.release();
        await pool.end();
    }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
    migrate();
}
