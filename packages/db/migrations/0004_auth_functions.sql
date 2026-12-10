-- Auth bootstrap lookups. Login (by email) and session lookup (by token hash)
-- happen before the app knows the user id, so they can't run under RLS. These
-- two SECURITY DEFINER functions are the only way around it, and each returns
-- a single uuid or NULL. See docs/security.md.
--
-- They run as docchat_auth, which cannot log in and can only SELECT the
-- columns the lookups need:
--   users(id, email)
--   sessions(user_id, token_hash, expires_at, revoked_at)
-- It has no access to password hashes, documents or any other table, so even
-- a broken function body couldn't return more than these columns.
-- search_path is empty and every name is schema-qualified, so no other schema
-- can shadow a table or function.

CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth TO docchat_app;

GRANT SELECT (id, email) ON users TO docchat_auth;
GRANT SELECT (user_id, token_hash, expires_at, revoked_at) ON sessions TO docchat_auth;
-- FORCE RLS applies to docchat_auth too, so it gets read-only policies on
-- exactly these two tables. Column grants above limit what it can read.
CREATE POLICY users_auth_lookup ON users FOR SELECT TO docchat_auth USING (true);
CREATE POLICY sessions_auth_lookup ON sessions FOR SELECT TO docchat_auth USING (true);

CREATE FUNCTION auth.user_id_by_email(p_email text) RETURNS uuid
  LANGUAGE sql STABLE STRICT SECURITY DEFINER
  SET search_path = ''
  AS $$ SELECT u.id FROM public.users u WHERE u.email = pg_catalog.lower(p_email) $$;

CREATE FUNCTION auth.session_user_id(p_token_hash bytea) RETURNS uuid
  LANGUAGE sql STABLE STRICT SECURITY DEFINER
  SET search_path = ''
  AS $$
    SELECT s.user_id FROM public.sessions s
    WHERE s.token_hash = p_token_hash
      AND s.revoked_at IS NULL
      AND s.expires_at > pg_catalog.now()
  $$;

-- New functions are executable by PUBLIC by default. Only the app may call these.
REVOKE ALL ON FUNCTION auth.user_id_by_email(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.session_user_id(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.user_id_by_email(text) TO docchat_app;
GRANT EXECUTE ON FUNCTION auth.session_user_id(bytea) TO docchat_app;

-- Hand ownership to docchat_auth. A non-superuser owner (Neon) must be a
-- member of the new owning role, and that role needs CREATE on the schema
-- while ownership changes. CREATE is taken back straight after. The owner
-- keeps its membership so later migrations can replace these functions.
GRANT docchat_auth TO CURRENT_USER;
GRANT CREATE ON SCHEMA auth TO docchat_auth;
ALTER FUNCTION auth.user_id_by_email(text) OWNER TO docchat_auth;
ALTER FUNCTION auth.session_user_id(bytea) OWNER TO docchat_auth;
REVOKE CREATE ON SCHEMA auth FROM docchat_auth;
