-- Extensions, roles and schema privileges.
--
-- Roles (see docs/security.md):
--   owner         runs migrations and owns every object. The app never uses it.
--   docchat_app   the only role the app connects as. Created by the migration
--                 runner before this file, because its password comes from env.
--                 No SUPERUSER, no BYPASSRLS, owns nothing.
--   docchat_auth  owns the two auth lookup functions (0004). Cannot log in.

CREATE EXTENSION IF NOT EXISTS vector;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'docchat_auth') THEN
    CREATE ROLE docchat_auth NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$$;

-- Nobody but the owner creates objects. Access is granted explicitly per object.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO docchat_app, docchat_auth;
