-- Row-Level Security and grants for docchat_app.
--
-- withUser() in packages/db sets app.user_id for the current transaction only
-- (set_config(..., true), the same as SET LOCAL). Every policy compares
-- against app_current_user_id(). With no context the setting is NULL or ''
-- (a pooled connection keeps the GUC defined as '' after a transaction that
-- set it), both of which become NULL here and match no rows.

CREATE FUNCTION app_current_user_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(pg_catalog.current_setting('app.user_id', true), '')::uuid $$;

-- ENABLE turns RLS on. FORCE applies it to the table owner too. The policies
-- name docchat_app, so any other non-bypassing role sees nothing.

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY users_isolation ON users TO docchat_app
  USING (id = app_current_user_id()) WITH CHECK (id = app_current_user_id());

ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY sessions_isolation ON sessions TO docchat_app
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents FORCE ROW LEVEL SECURITY;
CREATE POLICY documents_isolation ON documents TO docchat_app
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

ALTER TABLE document_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY document_versions_isolation ON document_versions TO docchat_app
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

ALTER TABLE document_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_files FORCE ROW LEVEL SECURITY;
CREATE POLICY document_files_isolation ON document_files TO docchat_app
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

ALTER TABLE chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE chunks FORCE ROW LEVEL SECURITY;
CREATE POLICY chunks_isolation ON chunks TO docchat_app
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversations FORCE ROW LEVEL SECURITY;
CREATE POLICY conversations_isolation ON conversations TO docchat_app
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages FORCE ROW LEVEL SECURITY;
CREATE POLICY messages_isolation ON messages TO docchat_app
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

ALTER TABLE citations ENABLE ROW LEVEL SECURITY;
ALTER TABLE citations FORCE ROW LEVEL SECURITY;
CREATE POLICY citations_isolation ON citations TO docchat_app
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

ALTER TABLE ingestion_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ingestion_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY ingestion_jobs_isolation ON ingestion_jobs TO docchat_app
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

ALTER TABLE usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_events FORCE ROW LEVEL SECURITY;
CREATE POLICY usage_events_isolation ON usage_events TO docchat_app
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

-- No TRUNCATE (it ignores RLS), no REFERENCES, no TRIGGER.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  users, sessions, documents, document_versions, document_files, chunks,
  conversations, messages, citations, ingestion_jobs, usage_events
  TO docchat_app;

-- security_invoker: the underlying tables' RLS applies to the reader.
GRANT SELECT ON current_chunks TO docchat_app;

-- Global counter, no user data.
GRANT SELECT, INSERT, UPDATE ON llm_daily_usage TO docchat_app;
