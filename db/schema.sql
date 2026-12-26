-- PostgreSQL Schema for PG-Git

CREATE TABLE IF NOT EXISTS repositories (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) UNIQUE NOT NULL,
    description TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS commits (
    id VARCHAR(40) PRIMARY KEY, -- SHA1 hash
    repository_id INTEGER REFERENCES repositories(id) ON DELETE SET NULL,
    tree_id VARCHAR(40) NOT NULL,
    parent_id VARCHAR(40) REFERENCES commits(id) ON DELETE SET NULL,
    message TEXT NOT NULL,
    author VARCHAR(255) NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS branches (
    id SERIAL PRIMARY KEY,
    repository_id INTEGER REFERENCES repositories(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    commit_id VARCHAR(40) REFERENCES commits(id) ON DELETE SET NULL,
    UNIQUE(repository_id, name)
);

CREATE TABLE IF NOT EXISTS trees (
    id VARCHAR(40) PRIMARY KEY,
    repository_id INTEGER REFERENCES repositories(id) ON DELETE SET NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS tree_entries (
    id SERIAL PRIMARY KEY,
    tree_id VARCHAR(40) REFERENCES trees(id) ON DELETE CASCADE,
    type VARCHAR(10) NOT NULL, -- 'blob' or 'tree'
    name VARCHAR(255) NOT NULL,
    object_id VARCHAR(40) NOT NULL, -- points to either a blob or a tree
    UNIQUE(tree_id, name)
);

CREATE TABLE IF NOT EXISTS blobs (
    id VARCHAR(40) PRIMARY KEY,
    repository_id INTEGER REFERENCES repositories(id) ON DELETE SET NULL,
    content BYTEA NULL,
    size INTEGER NOT NULL,
    file_name VARCHAR(255),
    file_path TEXT,
    summary TEXT,
    symbol_spine TEXT,
    embed_model VARCHAR(128),
    storage_mode VARCHAR(10) DEFAULT 'full',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);


-- Optimization Indexes
CREATE INDEX IF NOT EXISTS idx_commits_repo ON commits(repository_id);
CREATE INDEX IF NOT EXISTS idx_commits_parent_id ON commits(parent_id);
CREATE INDEX IF NOT EXISTS idx_commits_tree_id ON commits(tree_id);
CREATE INDEX IF NOT EXISTS idx_tree_entries_tree ON tree_entries(tree_id);

-- Semantic Embedding & Full-Text Extensions
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
ALTER TABLE blobs ADD COLUMN IF NOT EXISTS embedding vector(1024);
ALTER TABLE blobs ADD COLUMN IF NOT EXISTS embed_model VARCHAR(128);
ALTER TABLE blobs ADD COLUMN IF NOT EXISTS symbol_spine TEXT;
ALTER TABLE blobs ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE blobs ADD COLUMN IF NOT EXISTS tsv tsvector
    GENERATED ALWAYS AS (
        setweight(to_tsvector('simple', coalesce(file_name, '') || ' ' || coalesce(file_path, '')), 'A') ||
        setweight(to_tsvector('english', translate(regexp_replace(coalesce(file_name, '') || ' ' || coalesce(file_path, '') || ' ' || coalesce(symbol_spine, ''), '([a-z0-9])([A-Z])', '\1 \2', 'g'), '_/.-', '    ')), 'A') ||
        setweight(to_tsvector('simple', coalesce(symbol_spine, '')), 'B') ||
        setweight(to_tsvector('english', coalesce(summary, '')), 'C')
    ) STORED;

CREATE INDEX IF NOT EXISTS blobs_embedding_idx ON blobs USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS blobs_tsv_idx ON blobs USING gin(tsv);
CREATE INDEX IF NOT EXISTS idx_blobs_repo_path ON blobs(repository_id, file_path);
CREATE INDEX IF NOT EXISTS idx_blobs_repo_path_seen ON blobs (repository_id, file_path, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_blobs_embed_model ON blobs (embed_model);
CREATE INDEX IF NOT EXISTS idx_blobs_repo_name ON blobs(repository_id, file_name);
CREATE INDEX IF NOT EXISTS idx_blobs_path_trgm ON blobs USING gin (file_path gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_blobs_name_trgm ON blobs USING gin (file_name gin_trgm_ops);

-- Code Symbols (Functions, Classes, Methods, Routes, Sections)
CREATE TABLE IF NOT EXISTS code_symbols (
    id SERIAL PRIMARY KEY,
    blob_id VARCHAR(40) REFERENCES blobs(id) ON DELETE CASCADE,
    repository_id INTEGER REFERENCES repositories(id) ON DELETE CASCADE,
    file_path TEXT NOT NULL,
    symbol_name VARCHAR(255) NOT NULL,
    symbol_type VARCHAR(50) NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    signature TEXT,
    content TEXT,
    symbol_hash VARCHAR(64),
    embedding vector(1024),
    embed_model VARCHAR(128),
    tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(symbol_name, '') || ' ' || coalesce(signature, '') || ' ' || coalesce(content, ''))) STORED,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE code_symbols ADD COLUMN IF NOT EXISTS embed_model VARCHAR(128);

CREATE INDEX IF NOT EXISTS idx_code_symbols_blob ON code_symbols(blob_id);
CREATE INDEX IF NOT EXISTS idx_code_symbols_repo_name ON code_symbols(repository_id, symbol_name);
CREATE INDEX IF NOT EXISTS idx_code_symbols_repo_path ON code_symbols(repository_id, file_path);
CREATE INDEX IF NOT EXISTS idx_code_symbols_type ON code_symbols(symbol_type);
CREATE INDEX IF NOT EXISTS idx_code_symbols_lower_name ON code_symbols (LOWER(symbol_name));
CREATE INDEX IF NOT EXISTS idx_code_symbols_name_trgm ON code_symbols USING gin (symbol_name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_code_symbols_tsv ON code_symbols USING gin(tsv);
CREATE INDEX IF NOT EXISTS idx_code_symbols_embedding ON code_symbols USING hnsw (embedding vector_cosine_ops);

-- Code Symbol / Dependency Edges (Imports, Requires, References)
CREATE TABLE IF NOT EXISTS code_symbol_edges (
    id SERIAL PRIMARY KEY,
    repository_id INTEGER REFERENCES repositories(id) ON DELETE CASCADE,
    source_blob_id VARCHAR(40) REFERENCES blobs(id) ON DELETE CASCADE,
    source_path TEXT NOT NULL,
    target_path TEXT NOT NULL,
    relation VARCHAR(50) NOT NULL,
    symbols TEXT[],
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_edges_source_blob ON code_symbol_edges(source_blob_id);
CREATE INDEX IF NOT EXISTS idx_edges_repo_target ON code_symbol_edges(repository_id, target_path);
CREATE INDEX IF NOT EXISTS idx_edges_repo_source ON code_symbol_edges(repository_id, source_path);
CREATE INDEX IF NOT EXISTS idx_edges_target_trgm ON code_symbol_edges USING gin (target_path gin_trgm_ops);

ALTER TABLE blobs ADD COLUMN IF NOT EXISTS content_tsv tsvector
    GENERATED ALWAYS AS (
        setweight(to_tsvector('english', translate(regexp_replace(coalesce(symbol_spine, ''), '([a-z0-9])([A-Z])', '\1 \2', 'g'), '_/.-', '    ')), 'A') ||
        setweight(to_tsvector('simple', coalesce(symbol_spine, '')), 'B') ||
        setweight(to_tsvector('english', coalesce(summary, '')), 'C')
    ) STORED;
CREATE INDEX IF NOT EXISTS idx_blobs_content_tsv ON blobs USING gin(content_tsv);

-- Snapshot Membership & Immutable Object Ownership (Migration 006)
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

CREATE TABLE IF NOT EXISTS repo_files (
    repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
    file_path TEXT NOT NULL,
    file_name VARCHAR(255) NOT NULL,
    blob_id VARCHAR(40) NOT NULL REFERENCES blobs(id) ON DELETE RESTRICT,
    snapshot_id BIGINT REFERENCES repo_snapshots(id) ON DELETE SET NULL,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (repository_id, file_path)
);
ALTER TABLE repo_files ADD COLUMN IF NOT EXISTS path_tsv tsvector
    GENERATED ALWAYS AS (
        setweight(to_tsvector('simple', coalesce(file_name, '') || ' ' || coalesce(file_path, '')), 'A') ||
        setweight(to_tsvector('english', translate(regexp_replace(coalesce(file_name, '') || ' ' || coalesce(file_path, ''), '([a-z0-9])([A-Z])', '\1 \2', 'g'), '_/.-', '    ')), 'A')
    ) STORED;
CREATE INDEX IF NOT EXISTS idx_repo_files_blob_id ON repo_files (blob_id);
CREATE INDEX IF NOT EXISTS idx_repo_files_repo_name ON repo_files (repository_id, file_name);
CREATE INDEX IF NOT EXISTS idx_repo_files_repo_snapshot ON repo_files (repository_id, snapshot_id);
CREATE INDEX IF NOT EXISTS idx_repo_files_path_trgm ON repo_files USING gin (file_path gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_repo_files_name_trgm ON repo_files USING gin (file_name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_repo_files_path_tsv ON repo_files USING gin(path_tsv);

CREATE TABLE IF NOT EXISTS repo_trees (
    repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
    tree_id VARCHAR(40) NOT NULL REFERENCES trees(id) ON DELETE RESTRICT,
    snapshot_id BIGINT REFERENCES repo_snapshots(id) ON DELETE SET NULL,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (repository_id, tree_id)
);
CREATE INDEX IF NOT EXISTS idx_repo_trees_tree_id ON repo_trees (tree_id);


