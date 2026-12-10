-- Schema for the pg-boss job queue.
--
-- pg-boss installs and upgrades its own tables when it starts, and creates a
-- table per queue at runtime, so the role that runs it needs CREATE on its
-- schema. docchat_app gets CREATE here and nowhere else: it still owns
-- nothing in public or auth and cannot bypass RLS (Db.assertSafeRole checks
-- both). Running pg-boss as docchat_app lets an upload insert its job in the
-- same transaction as the document rows.
--
-- Job payloads hold IDs only, never document content.

CREATE SCHEMA pgboss;
GRANT USAGE, CREATE ON SCHEMA pgboss TO docchat_app;
