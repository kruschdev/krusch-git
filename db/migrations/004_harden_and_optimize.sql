-- Migration 004: CrushGit Hardening & Index Acceleration (INV-GIT-01, INV-GIT-02, INV-GIT-04)

-- 1. Enable trigram extension for fast ILIKE substring matching
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 2. Add per-symbol SHA-256 hash column
ALTER TABLE code_symbols ADD COLUMN IF NOT EXISTS symbol_hash VARCHAR(64);

-- 3. Remove stale historical symbol rows from superseded blob SHAs for the same (repository_id, file_path)
--    Skip repositories already managed by repo_snapshots when replayed on migrated databases.
DO $$
BEGIN
    IF to_regclass('public.repo_snapshots') IS NOT NULL THEN
        EXECUTE $sql$
            WITH latest_blobs AS (
                SELECT DISTINCT ON (b.repository_id, b.file_path) b.id, b.repository_id, b.file_path
                FROM blobs b
                WHERE b.file_path IS NOT NULL
                  AND NOT EXISTS (
                      SELECT 1
                      FROM public.repo_snapshots rs
                      WHERE rs.repository_id = b.repository_id
                  )
                ORDER BY b.repository_id, b.file_path, b.last_seen_at DESC NULLS LAST, b.created_at DESC NULLS LAST, b.id DESC
            )
            DELETE FROM code_symbols s
            USING latest_blobs lb
            WHERE s.repository_id = lb.repository_id
              AND s.file_path = lb.file_path
              AND s.blob_id IS DISTINCT FROM lb.id
        $sql$;
    ELSE
        WITH latest_blobs AS (
            SELECT DISTINCT ON (repository_id, file_path) id, repository_id, file_path
            FROM blobs
            WHERE file_path IS NOT NULL
            ORDER BY repository_id, file_path, last_seen_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
        )
        DELETE FROM code_symbols s
        USING latest_blobs lb
        WHERE s.repository_id = lb.repository_id
          AND s.file_path = lb.file_path
          AND s.blob_id IS DISTINCT FROM lb.id;
    END IF;
END $$;

-- 4. Remove exact duplicate symbol rows within the same (repository_id, file_path, symbol_name, symbol_type, start_line)
DELETE FROM code_symbols a
USING code_symbols b
WHERE a.id < b.id
  AND a.repository_id = b.repository_id
  AND a.file_path = b.file_path
  AND a.symbol_name = b.symbol_name
  AND a.symbol_type = b.symbol_type
  AND a.start_line = b.start_line;

-- 5. Remove stale historical edge rows from superseded blob SHAs for the same (repository_id, source_path)
--    Skip repositories already managed by repo_snapshots when replayed on migrated databases.
DO $$
BEGIN
    IF to_regclass('public.repo_snapshots') IS NOT NULL THEN
        EXECUTE $sql$
            WITH latest_blobs AS (
                SELECT DISTINCT ON (b.repository_id, b.file_path) b.id, b.repository_id, b.file_path
                FROM blobs b
                WHERE b.file_path IS NOT NULL
                  AND NOT EXISTS (
                      SELECT 1
                      FROM public.repo_snapshots rs
                      WHERE rs.repository_id = b.repository_id
                  )
                ORDER BY b.repository_id, b.file_path, b.last_seen_at DESC NULLS LAST, b.created_at DESC NULLS LAST, b.id DESC
            )
            DELETE FROM code_symbol_edges e
            USING latest_blobs lb
            WHERE e.repository_id = lb.repository_id
              AND e.source_path = lb.file_path
              AND e.source_blob_id IS DISTINCT FROM lb.id
        $sql$;
    ELSE
        WITH latest_blobs AS (
            SELECT DISTINCT ON (repository_id, file_path) id, repository_id, file_path
            FROM blobs
            WHERE file_path IS NOT NULL
            ORDER BY repository_id, file_path, last_seen_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
        )
        DELETE FROM code_symbol_edges e
        USING latest_blobs lb
        WHERE e.repository_id = lb.repository_id
          AND e.source_path = lb.file_path
          AND e.source_blob_id IS DISTINCT FROM lb.id;
    END IF;
END $$;

-- 6. Merge distinct non-null symbols into the surviving MAX(id) edge row before removing duplicates
WITH grouped AS (
    SELECT
        repository_id,
        source_path,
        target_path,
        relation,
        MAX(id) AS keep_id
    FROM code_symbol_edges
    GROUP BY repository_id, source_path, target_path, relation
    HAVING COUNT(*) > 1
),
merged_symbols AS (
    SELECT
        g.keep_id,
        ARRAY(
            SELECT DISTINCT sym
            FROM code_symbol_edges e
            CROSS JOIN LATERAL unnest(e.symbols) AS sym
            WHERE e.repository_id = g.repository_id
              AND e.source_path = g.source_path
              AND e.target_path = g.target_path
              AND e.relation = g.relation
              AND sym IS NOT NULL
            ORDER BY sym
        ) AS symbols
    FROM grouped g
)
UPDATE code_symbol_edges target
SET symbols = CASE WHEN cardinality(ms.symbols) > 0 THEN ms.symbols ELSE target.symbols END
FROM merged_symbols ms
WHERE target.id = ms.keep_id;

DELETE FROM code_symbol_edges a
USING code_symbol_edges b
WHERE a.id < b.id
  AND a.repository_id = b.repository_id
  AND a.source_path = b.source_path
  AND a.target_path = b.target_path
  AND a.relation = b.relation;

-- 7. Backfill missing symbol_hash values deterministically
UPDATE code_symbols
SET symbol_hash = encode(sha256(convert_to(coalesce(content, signature, symbol_name, ''), 'UTF8')), 'hex')
WHERE symbol_hash IS NULL;

-- 8. Create functional B-Tree and GIN trigram indexes to eliminate sequential scans
CREATE INDEX IF NOT EXISTS idx_code_symbols_lower_name ON code_symbols (LOWER(symbol_name));
CREATE INDEX IF NOT EXISTS idx_code_symbols_name_trgm ON code_symbols USING gin (symbol_name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_edges_target_trgm ON code_symbol_edges USING gin (target_path gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_blobs_path_trgm ON blobs USING gin (file_path gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_blobs_name_trgm ON blobs USING gin (file_name gin_trgm_ops);
