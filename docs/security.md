# Security: tenant isolation in Postgres

No user can see another user's documents, chunks, answers or anything derived from them. That
promise is enforced by Postgres Row-Level Security (RLS), not by `WHERE` clauses in application
code. A query that forgets to filter by user still returns only the current user's rows.

The SQL lives in `packages/db/migrations/`, the access layer in `packages/db/src/db.ts`, and the
tests in `packages/db/src/*.test.ts`.

## Roles

| Role                                                 | Login | Purpose                                                                                                                                                                          |
| ---------------------------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| owner (`docchat` in compose, `neondb_owner` on Neon) | yes   | Runs migrations and owns every table. The api and worker never get its credentials: `DATABASE_URL` is read only by `npm run db:migrate`, and compose blanks it for app services. |
| `docchat_app`                                        | yes   | The only role the app connects as. No `SUPERUSER`, no `BYPASSRLS`, owns nothing, cannot create objects. SELECT, INSERT, UPDATE and DELETE on user tables only.                   |
| `docchat_auth`                                       | no    | Owns the two auth lookup functions. Can read only the columns those lookups need.                                                                                                |

The migration runner creates `docchat_app` with SQL and sets its password from `APP_DB_PASSWORD`.
On Neon this matters: roles created in the Neon console or API become members of `neon_superuser`,
which has `BYPASSRLS`. Roles created with SQL do not
([Neon docs](https://neon.com/docs/manage/roles)).

`docchat_app` has no `TRUNCATE` on any table, because `TRUNCATE` ignores RLS.

### Startup check

The api calls `Db.assertSafeRole()` before it listens. It refuses to start if the connected role:

- is a superuser or has `BYPASSRLS`,
- is a member of any role that is a superuser or has `BYPASSRLS` (role attributes aren't
  inherited, but a member can `SET ROLE` to that role), or
- owns any table in `public` or `auth` (an owner could disable RLS).

So pointing `APP_DATABASE_URL` at the owner by mistake stops the api instead of quietly turning
isolation off.

## Policies

Every user-owned table has a `user_id` column (`users` uses its own `id`), and:

```sql
ALTER TABLE t ENABLE ROW LEVEL SECURITY;
ALTER TABLE t FORCE ROW LEVEL SECURITY;  -- applies to the table owner too
CREATE POLICY t_isolation ON t TO docchat_app
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());
```

`USING` filters what the role can read, update and delete. `WITH CHECK` stops it from writing a row
for another user, including moving one of its own rows to another user.

`app_current_user_id()` returns `NULLIF(current_setting('app.user_id', true), '')::uuid`. With no
user context the setting is NULL, or `''` on a pooled connection where an earlier transaction set
it. Both become NULL, and `user_id = NULL` matches no rows. A missing context fails closed.

## withUser

All access to user data goes through `withUser(userId, fn, { timeoutMs })` from `packages/db`:

1. It checks that `userId` is a UUID.
2. It opens a transaction and runs `set_config('app.user_id', $1, true)`. The `true` makes it local
   to the transaction, the same as `SET LOCAL`, but with a bound parameter instead of string
   building.
3. In the same statement it sets `statement_timeout` and `idle_in_transaction_session_timeout` to
   `timeoutMs` (default 10 s). If an LLM call or other slow work is awaited inside `withUser`,
   Postgres ends the transaction and the call fails. Ingestion passes 60 s explicitly
   (`INGESTION_TX_TIMEOUT_MS`), because it writes many chunks and the file in one transaction.
4. It commits, or rolls back on any error. The `tx` object refuses queries once the block ends.

`createDb()` never exposes its connection pool. Repository functions take a branded `UserTx` that
only `withUser` can create, so they can't run outside a user context.

## Composite foreign keys

Child tables reference their parent with `(parent_id, user_id)`, and each parent has
`UNIQUE (id, user_id)` as the target. For example:

```sql
FOREIGN KEY (document_id, user_id) REFERENCES documents (id, user_id) ON DELETE CASCADE
```

A row's `user_id` therefore always equals its parent's. A user can't attach a version, chunk,
message or citation to another user's parent, even when its own `user_id` passes `WITH CHECK`.
Foreign key checks run without RLS, so this is a separate guarantee. `chunks` uses
`(version_id, document_id, user_id)`, so a chunk's document always matches its version's.

`citations` keeps the document name, version number and quote, and links to its chunk, version and
document with `ON DELETE SET NULL (column)`. Only the parent id is cleared and `user_id` stays, so
a citation survives when an old version's chunks are deleted, and stays under RLS.

## current_chunks view

Retrieval reads `current_chunks`, the chunks of current versions only. It is created
`WITH (security_invoker = true)`. A view normally runs with its owner's rights, which would skip
RLS. With `security_invoker` the reader's policies apply.

## Auth bootstrap: two SECURITY DEFINER functions

Login and session lookup happen before the app knows who the user is, so they can't run under a
user context. These two functions are the only way past RLS:

```sql
auth.user_id_by_email(p_email text) RETURNS uuid
auth.session_user_id(p_token_hash bytea) RETURNS uuid  -- live sessions only
```

Neither can return anything beyond an ID:

- **The return type is a single `uuid`.** Neither function returns `SETOF`, a record or extra
  columns.
- **They run as `docchat_auth`, which can read almost nothing.** It cannot log in. It has
  column-level SELECT on `users(id, email)` and `sessions(user_id, token_hash, expires_at,
revoked_at)` and nothing else: no password hashes, no documents, no writes. Even a broken
  function body couldn't read more. A read-only policy `TO docchat_auth` on those two tables lets
  it through FORCE RLS. This doesn't depend on whether the Neon owner role has `BYPASSRLS`, which
  Neon's docs don't say.
- **No injection or shadowing.** The bodies are static SQL with bound parameters.
  `SET search_path = ''` and schema-qualified names mean no other schema can shadow `users` or
  `lower()`.
- **Narrow inputs.** The email lookup needs the exact address. The session lookup needs the SHA-256
  of a 256-bit random token. The database stores only that hash, never the token.
- **Only the app can call them.** `EXECUTE` is revoked from `PUBLIC` and granted to `docchat_app`.

After the lookup, the app reads the password hash with `withUser(id)` under normal RLS. Signup
inserts the user with `withUser(newId)`. No definer function writes anything.

## Tables without RLS

- `schema_migrations`: migration bookkeeping. `docchat_app` has no access to it.
- `llm_daily_usage`: the global daily LLM call counter. It holds a date and a number, no user
  data.

A test fails if any other table in `public` lacks RLS, FORCE or a policy, or is missing from the
isolation tests.

## Embedding dimension

`chunks.embedding` is `vector(384)`, the size of the bge-small / e5-small class. Changing to a
model with a different size needs a migration and re-embedding every chunk. That's a deliberate
trade-off: a fixed dimension is what lets pgvector build the HNSW index, and the model is chosen
once.

## Known limits

- Primary keys are random v4 UUIDs, unique across all users. Inserting a row with an id another
  user already has fails with a unique violation, which reveals that the id exists. That requires
  already knowing a 122-bit random id, so it is not a practical way to discover data.
- Database backups (Neon) and data already sent to the LLM provider (Groq) are outside what
  deletion can cover. See the README.

## What the tests prove

| Test file                | What it shows                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `isolation.test.ts`      | For every user-owned table, user B's `SELECT`, `UPDATE` and `DELETE` with no `WHERE` clause touch none of A's rows. B can't delete A's row by id, reassign rows to A, insert rows claiming A's id, or point rows at A's parents. With no context the app role sees nothing. `row_security = off`, policy changes, `TRUNCATE`, `SET ROLE`, `ALTER ROLE ... BYPASSRLS` and `CREATE` are denied. A coverage check covers every table. |
| `rls.test.ts`            | ENABLE, FORCE and a policy on every user table. No TRUNCATE, REFERENCES or TRIGGER grants, no CREATE on `public`.                                                                                                                                                                                                                                                                                                                  |
| `auth-functions.test.ts` | Function definitions (uuid return, SECURITY DEFINER, empty search_path, owner, no PUBLIC execute). Expired, revoked and unknown sessions return NULL. `docchat_auth` is denied password hashes, other tables and all writes.                                                                                                                                                                                                       |
| `db.test.ts`             | `withUser` scoping, commit, rollback, the closed `tx`, both timeouts, and `assertSafeRole` passing for `docchat_app` and failing for the owner.                                                                                                                                                                                                                                                                                    |
| `schema.test.ts`         | `security_invoker` on `current_chunks`, the HNSW and GIN indexes, one current version per document, composite keys on every child table.                                                                                                                                                                                                                                                                                           |

The tests were checked against deliberate breakage: removing RLS from `chunks` fails 7 of them,
and dropping `security_invoker` from `current_chunks` fails 2.
