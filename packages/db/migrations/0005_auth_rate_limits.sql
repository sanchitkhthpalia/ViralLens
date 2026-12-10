-- Fixed-window counters for login and signup attempts.
--
-- key is HMAC-SHA256(SESSION_SECRET, scope:value), for example the client IP
-- or the email being logged in to, so raw IPs and emails are never stored.
-- The table holds no user data, so it has no user_id and no RLS. Rows older
-- than a day are purged by the api.

CREATE TABLE auth_rate_limits (
  key bytea PRIMARY KEY CHECK (length(key) = 32),
  window_start timestamptz NOT NULL,
  hits integer NOT NULL CHECK (hits >= 1)
);
CREATE INDEX auth_rate_limits_window_start_idx ON auth_rate_limits (window_start);

GRANT SELECT, INSERT, UPDATE, DELETE ON auth_rate_limits TO docchat_app;
