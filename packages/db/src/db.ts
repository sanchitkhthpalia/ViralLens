import type pg from 'pg';
import { createPool } from './pool';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/** Request handlers get this. It is short on purpose: see withUser. */
export const DEFAULT_TX_TIMEOUT_MS = 10_000;
const MAX_TX_TIMEOUT_MS = 300_000;

declare const userTxBrand: unique symbol;

/**
 * A transaction scoped to one user. Only withUser creates one, and repository
 * functions require it, so they cannot run outside a user context.
 */
export interface UserTx {
  readonly userId: string;
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params?: readonly unknown[],
  ): Promise<pg.QueryResult<R>>;
  readonly [userTxBrand]: true;
}

export interface WithUserOptions {
  /**
   * Caps each statement and each idle gap inside the transaction. The default
   * suits request handlers and makes a slow external call (an LLM) awaited
   * inside withUser fail fast. Ingestion passes a longer value explicitly.
   */
  timeoutMs?: number;
}

export interface AuthLookups {
  /** auth.user_id_by_email: the user id, or null. */
  userIdByEmail(email: string): Promise<string | null>;
  /** auth.session_user_id: the user id for a live session, or null. */
  sessionUserId(tokenHash: Buffer): Promise<string | null>;
}

export interface RateLimitHit {
  /** Hits in the current window, this one included. */
  hits: number;
  resetAt: Date;
}

/**
 * Attempt counters for login and signup (auth_rate_limits). Not user data:
 * keys are HMACs of an IP or email, so these queries run outside withUser.
 */
export interface RateLimitStore {
  /** Counts one hit against key in a fixed window of windowSeconds. */
  hit(key: Buffer, windowSeconds: number): Promise<RateLimitHit>;
  /** Deletes counters whose window started more than olderThanSeconds ago. */
  purge(olderThanSeconds: number): Promise<number>;
}

export interface Db {
  withUser<T>(
    userId: string,
    fn: (tx: UserTx) => Promise<T>,
    options?: WithUserOptions,
  ): Promise<T>;
  readonly auth: AuthLookups;
  readonly rateLimits: RateLimitStore;
  /** Throws unless the connected role is unable to bypass RLS. */
  assertSafeRole(): Promise<void>;
  close(): Promise<void>;
}

export class UnsafeRoleError extends Error {
  override name = 'UnsafeRoleError';
}

export interface DbOptions {
  applicationName: string;
  max?: number;
}

/**
 * Connects as the app role. The pool itself is never exposed: user data is
 * reachable only through withUser. The only queries outside it are the two
 * auth lookups and the rate-limit counters, which hold no user data.
 */
export function createDb(appDatabaseUrl: string, options: DbOptions): Db {
  const pool = createPool(appDatabaseUrl, options);

  async function withUser<T>(
    userId: string,
    fn: (tx: UserTx) => Promise<T>,
    { timeoutMs = DEFAULT_TX_TIMEOUT_MS }: WithUserOptions = {},
  ): Promise<T> {
    if (!isUuid(userId)) {
      throw new TypeError('withUser: userId must be a UUID');
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TX_TIMEOUT_MS) {
      throw new RangeError(`withUser: timeoutMs must be an integer from 1 to ${MAX_TX_TIMEOUT_MS}`);
    }

    const client = await pool.connect();
    // A checked-out client has no pool error listener. If the server ends the
    // connection (for example the idle timeout below), pg emits 'error' on
    // the client, which would crash the process without a listener.
    let broken = false;
    const onError = () => {
      broken = true;
    };
    client.on('error', onError);
    let open = true;

    try {
      await client.query('BEGIN');
      // set_config(..., true) is SET LOCAL with a bound parameter: the values
      // last until the end of this transaction only.
      await client.query(
        `SELECT set_config('app.user_id', $1, true),
                set_config('statement_timeout', $2, true),
                set_config('idle_in_transaction_session_timeout', $2, true)`,
        [userId, String(timeoutMs)],
      );
      const tx = {
        userId,
        query<R extends pg.QueryResultRow>(text: string, params?: readonly unknown[]) {
          if (!open) {
            return Promise.reject(new Error('withUser: transaction already finished'));
          }
          return client.query<R>(text, params as unknown[] | undefined);
        },
      } as UserTx;
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {
        broken = true;
      });
      throw error;
    } finally {
      open = false;
      client.removeListener('error', onError);
      // A broken connection is destroyed instead of going back to the pool.
      client.release(broken ? true : undefined);
    }
  }

  const auth: AuthLookups = {
    async userIdByEmail(email) {
      const { rows } = await pool.query<{ id: string | null }>(
        'SELECT auth.user_id_by_email($1) AS id',
        [email.trim().toLowerCase()],
      );
      return rows[0]?.id ?? null;
    },
    async sessionUserId(tokenHash) {
      const { rows } = await pool.query<{ id: string | null }>(
        'SELECT auth.session_user_id($1) AS id',
        [tokenHash],
      );
      return rows[0]?.id ?? null;
    },
  };

  const rateLimits: RateLimitStore = {
    async hit(key, windowSeconds) {
      if (key.length !== 32) {
        throw new RangeError('rateLimits.hit: key must be 32 bytes');
      }
      // One atomic upsert. In the SET clause r.* is the existing row, so an
      // expired window restarts at 1 and a live one counts up.
      const { rows } = await pool.query<{ hits: number; reset_at: Date }>(
        `INSERT INTO auth_rate_limits AS r (key, window_start, hits)
         VALUES ($1, now(), 1)
         ON CONFLICT (key) DO UPDATE SET
           hits = CASE WHEN r.window_start <= now() - make_interval(secs => $2)
                       THEN 1 ELSE r.hits + 1 END,
           window_start = CASE WHEN r.window_start <= now() - make_interval(secs => $2)
                               THEN now() ELSE r.window_start END
         RETURNING hits, window_start + make_interval(secs => $2) AS reset_at`,
        [key, windowSeconds],
      );
      const row = rows[0];
      if (!row) {
        throw new Error('rateLimits.hit: no row returned');
      }
      return { hits: row.hits, resetAt: row.reset_at };
    },
    async purge(olderThanSeconds) {
      const { rowCount } = await pool.query(
        'DELETE FROM auth_rate_limits WHERE window_start < now() - make_interval(secs => $1)',
        [olderThanSeconds],
      );
      return rowCount ?? 0;
    },
  };

  async function assertSafeRole(): Promise<void> {
    // Role attributes are not inherited, but a member can SET ROLE to a more
    // privileged role, so membership counts too. A superuser is a member of
    // every role, so it fails here as well. Owning a table would allow
    // ALTER TABLE ... DISABLE ROW LEVEL SECURITY.
    const { rows } = await pool.query<{
      role: string;
      can_bypass: boolean;
      owns_tables: boolean;
    }>(`
      SELECT current_user AS role,
        EXISTS (
          SELECT 1 FROM pg_roles r
          WHERE pg_has_role(current_user, r.oid, 'MEMBER') AND (r.rolsuper OR r.rolbypassrls)
        ) AS can_bypass,
        EXISTS (
          SELECT 1 FROM pg_class c
          WHERE c.relnamespace IN ('public'::regnamespace, 'auth'::regnamespace)
            AND pg_has_role(current_user, c.relowner, 'MEMBER')
        ) AS owns_tables`);
    const row = rows[0];
    if (!row || row.can_bypass || row.owns_tables) {
      throw new UnsafeRoleError(
        `Database role "${row?.role ?? 'unknown'}" can bypass row-level security. ` +
          'Connect the app as docchat_app (APP_DATABASE_URL), never as the owner.',
      );
    }
  }

  return {
    withUser,
    auth,
    rateLimits,
    assertSafeRole,
    close: () => pool.end(),
  };
}
