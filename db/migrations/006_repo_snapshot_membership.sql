-- Migration 006: Repository Snapshot Membership & Safe Immutable Object Ownership (P0-03, P1-01, P1-04)
-- Additive and idempotent: preserves all existing blobs, embeddings, summaries, symbols, and edges.

-- 1. Convert legacy cascade FKs on immutable objects (blobs, trees) to ON DELETE SET NULL
DO $$
DECLARE
    fk_name TEXT;
BEGIN
    SELECT tc.constraint_name INTO fk_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name
       AND tc.table_schema = kcu.table_schema
     WHERE tc.table_schema = current_schema()
       AND tc.table_name = 'blobs'
       AND kcu.column_name = 'repository_id'
       AND tc.constraint_type = 'FOREIGN KEY'
     LIMIT 1;
    IF fk_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE blobs DROP CONSTRAINT %I', fk_name);
    END IF;
    ALTER TABLE blobs
      ADD CONSTRAINT blobs_repository_id_fkey
      FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE SET NULL;

    fk_name := NULL;
    SELECT tc.constraint_name INTO fk_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name
       AND tc.table_schema = kcu.table_schema
     WHERE tc.table_schema = current_schema()
       AND tc.table_name = 'trees'
       AND kcu.column_name = 'repository_id'
       AND tc.constraint_type = 'FOREIGN KEY'
     LIMIT 1;
    IF fk_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE trees DROP CONSTRAINT %I', fk_name);
    END IF;
    ALTER TABLE trees
      ADD CONSTRAINT trees_repository_id_fkey
      FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE SET NULL;

    fk_name := NULL;
    SELECT tc.constraint_name INTO fk_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name
       AND tc.table_schema = kcu.table_schema
     WHERE tc.table_schema = current_schema()
       AND tc.table_name = 'commits'
       AND kcu.column_name = 'repository_id'
       AND tc.constraint_type = 'FOREIGN KEY'
     LIMIT 1;
    IF fk_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE commits DROP CONSTRAINT %I', fk_name);
    END IF;
    ALTER TABLE commits
      ADD CONSTRAINT commits_repository_id_fkey
      FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE SET NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_commits_parent_id ON commits (parent_id);
CREATE INDEX IF NOT EXISTS idx_commits_tree_id ON commits (tree_id);

-- 2. Snapshot lifecycle table & staging lease object pins
CREATE TABLE IF NOT EXISTS repo_snapshots (
    id BIGSERIAL PRIMARY KEY,
    repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
    status VARCHAR(16) NOT NULL CHECK (status IN ('staging', 'published', 'aborted')),
    root_tree_id VARCHAR(40),
    commit_id VARCHAR(40),
    error_message TEXT,
    started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    lease_expires_at TIMESTAMPTZ NOT NULL DEFAULT (CURRENT_TIMESTAMP + INTERVAL '30 minutes'),
    published_at TIMESTAMPTZ
);
ALTER TABLE repo_snapshots
    ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ NOT NULL DEFAULT (CURRENT_TIMESTAMP + INTERVAL '30 minutes');
CREATE INDEX IF NOT EXISTS idx_repo_snapshots_repo_status
    ON repo_snapshots (repository_id, status, id DESC);

CREATE TABLE IF NOT EXISTS repo_snapshot_staging_objects (
    snapshot_id BIGINT NOT NULL REFERENCES repo_snapshots(id) ON DELETE CASCADE,
    object_type VARCHAR(10) NOT NULL CHECK (object_type IN ('blob', 'tree', 'commit')),
    object_id VARCHAR(40) NOT NULL,
    PRIMARY KEY (snapshot_id, object_type, object_id)
);
CREATE INDEX IF NOT EXISTS idx_staging_objects_lookup
    ON repo_snapshot_staging_objects (object_type, object_id);

ALTER TABLE repositories
    ADD COLUMN IF NOT EXISTS active_snapshot_id BIGINT REFERENCES repo_snapshots(id) ON DELETE SET NULL;

-- 3. Per-repository active file membership (decouples path ownership from content SHA)
CREATE TABLE IF NOT EXISTS repo_files (
    repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
    file_path TEXT NOT NULL,
    file_name VARCHAR(255) NOT NULL,
    blob_id VARCHAR(40) NOT NULL REFERENCES blobs(id) ON DELETE RESTRICT,
    snapshot_id BIGINT REFERENCES repo_snapshots(id) ON DELETE SET NULL,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (repository_id, file_path)
);
CREATE INDEX IF NOT EXISTS idx_repo_files_blob_id ON repo_files (blob_id);
CREATE INDEX IF NOT EXISTS idx_repo_files_repo_name ON repo_files (repository_id, file_name);
CREATE INDEX IF NOT EXISTS idx_repo_files_repo_snapshot ON repo_files (repository_id, snapshot_id);
CREATE INDEX IF NOT EXISTS idx_repo_files_path_trgm ON repo_files USING gin (file_path gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_repo_files_name_trgm ON repo_files USING gin (file_name gin_trgm_ops);

-- Content-derived FTS on immutable blobs (no original-owner file_name/file_path leakage)
-- and membership-derived FTS on repo_files (current repository path/name only).
ALTER TABLE blobs ADD COLUMN IF NOT EXISTS content_tsv tsvector
    GENERATED ALWAYS AS (
        setweight(to_tsvector('english', translate(regexp_replace(coalesce(symbol_spine, ''), '([a-z0-9])([A-Z])', '\1 \2', 'g'), '_/.-', '    ')), 'A') ||
        setweight(to_tsvector('simple', coalesce(symbol_spine, '')), 'B') ||
        setweight(to_tsvector('english', coalesce(summary, '')), 'C')
    ) STORED;
CREATE INDEX IF NOT EXISTS idx_blobs_content_tsv ON blobs USING gin(content_tsv);

ALTER TABLE repo_files ADD COLUMN IF NOT EXISTS path_tsv tsvector
    GENERATED ALWAYS AS (
        setweight(to_tsvector('simple', coalesce(file_name, '') || ' ' || coalesce(file_path, '')), 'A') ||
        setweight(to_tsvector('english', translate(regexp_replace(coalesce(file_name, '') || ' ' || coalesce(file_path, ''), '([a-z0-9])([A-Z])', '\1 \2', 'g'), '_/.-', '    ')), 'A')
    ) STORED;
CREATE INDEX IF NOT EXISTS idx_repo_files_path_tsv ON repo_files USING gin(path_tsv);

-- 4. Per-repository tree membership
CREATE TABLE IF NOT EXISTS repo_trees (
    repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
    tree_id VARCHAR(40) NOT NULL REFERENCES trees(id) ON DELETE RESTRICT,
    snapshot_id BIGINT REFERENCES repo_snapshots(id) ON DELETE SET NULL,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (repository_id, tree_id)
);
CREATE INDEX IF NOT EXISTS idx_repo_trees_tree_id ON repo_trees (tree_id);

-- 5. Idempotent backfill from existing blobs/trees for repos that have never entered snapshot management
INSERT INTO repo_files (repository_id, file_path, file_name, blob_id, last_seen_at)
SELECT DISTINCT ON (b.repository_id, b.file_path)
       b.repository_id,
       b.file_path,
       COALESCE(b.file_name, b.id),
       b.id,
       COALESCE(b.last_seen_at, b.created_at, CURRENT_TIMESTAMP)
  FROM blobs b
 WHERE b.repository_id IS NOT NULL
   AND b.file_path IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = b.repository_id)
 ORDER BY b.repository_id, b.file_path,
          COALESCE(b.last_seen_at, b.created_at) DESC NULLS LAST,
          b.id DESC
ON CONFLICT (repository_id, file_path) DO NOTHING;

INSERT INTO repo_trees (repository_id, tree_id, last_seen_at)
SELECT DISTINCT t.repository_id, t.id, COALESCE(t.created_at, CURRENT_TIMESTAMP)
  FROM trees t
 WHERE t.repository_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = t.repository_id)
ON CONFLICT (repository_id, tree_id) DO NOTHING;

-- 6. Seed an initial published snapshot row for backfilled repos lacking active_snapshot_id
DO $$
DECLARE
    r RECORD;
    snap_id BIGINT;
BEGIN
    FOR r IN
        SELECT repo.id
          FROM repositories repo
         WHERE repo.active_snapshot_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = repo.id)
           AND (
               EXISTS (SELECT 1 FROM repo_files rf WHERE rf.repository_id = repo.id)
               OR EXISTS (SELECT 1 FROM repo_trees rt WHERE rt.repository_id = repo.id)
           )
    LOOP
        INSERT INTO repo_snapshots (repository_id, status, root_tree_id, commit_id, published_at)
        SELECT r.id, 'published', c.tree_id, c.id, CURRENT_TIMESTAMP
          FROM branches br
          JOIN commits c ON c.id = br.commit_id
         WHERE br.repository_id = r.id AND br.name = 'main'
         LIMIT 1
        RETURNING id INTO snap_id;

        IF snap_id IS NULL THEN
            INSERT INTO repo_snapshots (repository_id, status, published_at)
            VALUES (r.id, 'published', CURRENT_TIMESTAMP)
            RETURNING id INTO snap_id;
        END IF;

        UPDATE repo_files SET snapshot_id = snap_id WHERE repository_id = r.id AND snapshot_id IS NULL;
        UPDATE repo_trees SET snapshot_id = snap_id WHERE repository_id = r.id AND snapshot_id IS NULL;
        UPDATE repositories SET active_snapshot_id = snap_id WHERE id = r.id;
    END LOOP;
END $$;
