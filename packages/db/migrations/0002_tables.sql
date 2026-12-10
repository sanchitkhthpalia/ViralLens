-- Tables, indexes and the current_chunks view.
--
-- Every user-owned table has user_id (users uses its own id). Child tables
-- reference their parent with a composite key (parent_id, user_id), so a
-- row's user_id always matches its parent's: a row can never point at another
-- user's parent. Parents expose UNIQUE (id, user_id) as the target.

CREATE TABLE users (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 320),
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Only the SHA-256 of the session token is stored, never the token itself.
CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX sessions_user_id_idx ON sessions (user_id);

-- A document is a family of versions.
CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id)
);
CREATE INDEX documents_user_id_idx ON documents (user_id);

CREATE TABLE document_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  document_id uuid NOT NULL,
  version_number integer NOT NULL CHECK (version_number >= 1),
  is_current boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'ready', 'failed')),
  -- User-safe message only, never parser output or document text.
  error_message text,
  original_filename text NOT NULL CHECK (length(original_filename) BETWEEN 1 AND 500),
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  sha256 bytea NOT NULL CHECK (length(sha256) = 32),
  page_count integer CHECK (page_count >= 0),
  summary text,
  created_at timestamptz NOT NULL DEFAULT now(),
  ingested_at timestamptz,
  UNIQUE (id, user_id),
  UNIQUE (id, document_id, user_id),
  UNIQUE (document_id, version_number),
  FOREIGN KEY (document_id, user_id) REFERENCES documents (id, user_id) ON DELETE CASCADE
);
-- At most one current version per document.
CREATE UNIQUE INDEX document_versions_one_current_idx
  ON document_versions (document_id) WHERE is_current;
CREATE INDEX document_versions_user_id_idx ON document_versions (user_id);

-- File bytes, one row per version. PDFs and DOCX are already compressed, so
-- EXTERNAL skips Postgres's own compression attempt.
CREATE TABLE document_files (
  version_id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  content bytea NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (version_id, user_id) REFERENCES document_versions (id, user_id) ON DELETE CASCADE
);
ALTER TABLE document_files ALTER COLUMN content SET STORAGE EXTERNAL;
CREATE INDEX document_files_user_id_idx ON document_files (user_id);

-- document_id is stored alongside version_id for document filters in
-- retrieval. The three-column key keeps it consistent with the version.
-- embedding is 384 dimensions (bge-small / e5-small class). A different
-- model size needs a migration and a full re-embed.
CREATE TABLE chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  document_id uuid NOT NULL,
  version_id uuid NOT NULL,
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  content text NOT NULL,
  content_type text NOT NULL CHECK (content_type IN ('text', 'table')),
  page_start integer CHECK (page_start >= 1),
  page_end integer CHECK (page_end >= page_start),
  -- PDF: page. DOCX/TXT: section and paragraph.
  locator jsonb NOT NULL DEFAULT '{}',
  -- Character offset to bounding box map, for highlighting a quote exactly.
  box_map jsonb,
  heading_path text[] NOT NULL DEFAULT '{}',
  token_count integer NOT NULL CHECK (token_count >= 0),
  embedding vector(384),
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id),
  UNIQUE (version_id, chunk_index),
  FOREIGN KEY (version_id, document_id, user_id)
    REFERENCES document_versions (id, document_id, user_id) ON DELETE CASCADE
);
CREATE INDEX chunks_embedding_hnsw_idx ON chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX chunks_tsv_gin_idx ON chunks USING gin (tsv);
CREATE INDEX chunks_user_version_idx ON chunks (user_id, version_id);
CREATE INDEX chunks_document_id_idx ON chunks (document_id);

-- Retrieval reads this view so it only sees chunks of current versions.
-- security_invoker makes RLS apply as the querying role. Without it a view
-- runs with its owner's rights.
CREATE VIEW current_chunks WITH (security_invoker = true) AS
  SELECT c.*, v.version_number
  FROM chunks c
  JOIN document_versions v ON v.id = c.version_id AND v.user_id = c.user_id
  WHERE v.is_current;

CREATE TABLE conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title text CHECK (length(title) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id)
);
CREATE INDEX conversations_user_id_idx ON conversations (user_id);

CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL,
  status text NOT NULL DEFAULT 'complete'
    CHECK (status IN ('complete', 'abstained', 'removed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id),
  FOREIGN KEY (conversation_id, user_id) REFERENCES conversations (id, user_id) ON DELETE CASCADE
);
CREATE INDEX messages_conversation_idx ON messages (conversation_id, created_at);
CREATE INDEX messages_user_id_idx ON messages (user_id);

-- Document name, version number and quote are copied onto the citation so an
-- old answer can still show "from vN (superseded)" after the old version's
-- chunks are gone. SET NULL (col) clears only the parent id and keeps user_id,
-- so the row stays under RLS. A NULL parent id skips the foreign key check
-- (MATCH SIMPLE).
CREATE TABLE citations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  message_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 1),
  chunk_id uuid,
  version_id uuid,
  document_id uuid,
  document_name text,
  version_number integer CHECK (version_number >= 1),
  quote text,
  locator jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id, ordinal),
  FOREIGN KEY (message_id, user_id) REFERENCES messages (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (chunk_id, user_id) REFERENCES chunks (id, user_id) ON DELETE SET NULL (chunk_id),
  FOREIGN KEY (version_id, user_id)
    REFERENCES document_versions (id, user_id) ON DELETE SET NULL (version_id),
  FOREIGN KEY (document_id, user_id)
    REFERENCES documents (id, user_id) ON DELETE SET NULL (document_id)
);
CREATE INDEX citations_user_id_idx ON citations (user_id);
CREATE INDEX citations_chunk_id_idx ON citations (chunk_id);
CREATE INDEX citations_version_id_idx ON citations (version_id);
CREATE INDEX citations_document_id_idx ON citations (document_id);

CREATE TABLE ingestion_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  version_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  stage text,
  pages_done integer NOT NULL DEFAULT 0 CHECK (pages_done >= 0),
  pages_total integer CHECK (pages_total >= 0),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  error_message text,
  queue_job_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (version_id, user_id) REFERENCES document_versions (id, user_id) ON DELETE CASCADE
);
CREATE INDEX ingestion_jobs_user_id_idx ON ingestion_jobs (user_id);
CREATE INDEX ingestion_jobs_version_id_idx ON ingestion_jobs (version_id);

-- Quota events (questions per hour). Kept apart from messages so deleting a
-- conversation doesn't reset the quota.
CREATE TABLE usage_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('question')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX usage_events_user_kind_time_idx ON usage_events (user_id, kind, created_at);

-- Global daily LLM call counter. Holds no user data, so it has no user_id
-- and no RLS.
CREATE TABLE llm_daily_usage (
  day date PRIMARY KEY,
  calls integer NOT NULL DEFAULT 0 CHECK (calls >= 0)
);
