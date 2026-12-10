import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testAppUrl, testOwnerUrl } from '../test/env';
import { createPool } from './pool';

// The owner is a superuser in the test database, so it can seed rows
// directly. The app role is used for everything that is being tested.
const owner = createPool(testOwnerUrl, { applicationName: 'docchat-test', max: 2 });
const app = createPool(testAppUrl, { applicationName: 'docchat-test', max: 2 });

const userId = randomUUID();
const email = `${userId}@example.test`;
const tokens = {
  valid: randomBytes(32),
  revoked: randomBytes(32),
  expired: randomBytes(32),
};
const sha256 = (token: Buffer) => createHash('sha256').update(token).digest();

beforeAll(async () => {
  await owner.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [
    userId,
    email,
    'secret-password-hash',
  ]);
  await owner.query(
    `INSERT INTO sessions (user_id, token_hash, expires_at, revoked_at) VALUES
       ($1, $2, now() + interval '1 day', NULL),
       ($1, $3, now() + interval '1 day', now()),
       ($1, $4, now() - interval '1 second', NULL)`,
    [userId, sha256(tokens.valid), sha256(tokens.revoked), sha256(tokens.expired)],
  );
});

afterAll(async () => {
  await owner.query('DELETE FROM users WHERE id = $1', [userId]);
  await Promise.all([owner.end(), app.end()]);
});

async function asApp<T extends pg.QueryResultRow>(text: string, params: unknown[] = []) {
  return (await app.query<T>(text, params)).rows;
}

describe('auth.user_id_by_email', () => {
  it('returns the user id for a known email, case-insensitively', async () => {
    expect(await asApp('SELECT auth.user_id_by_email($1) AS id', [email])).toEqual([
      { id: userId },
    ]);
    expect(await asApp('SELECT auth.user_id_by_email($1) AS id', [email.toUpperCase()])).toEqual([
      { id: userId },
    ]);
  });

  it('returns NULL for an unknown email and for NULL input', async () => {
    expect(await asApp('SELECT auth.user_id_by_email($1) AS id', ['nobody@example.test'])).toEqual([
      { id: null },
    ]);
    expect(await asApp('SELECT auth.user_id_by_email(NULL) AS id')).toEqual([{ id: null }]);
  });
});

describe('auth.session_user_id', () => {
  it('returns the user id for a live session', async () => {
    expect(await asApp('SELECT auth.session_user_id($1) AS id', [sha256(tokens.valid)])).toEqual([
      { id: userId },
    ]);
  });

  it('returns NULL for revoked, expired and unknown sessions', async () => {
    for (const hash of [sha256(tokens.revoked), sha256(tokens.expired), randomBytes(32)]) {
      expect(await asApp('SELECT auth.session_user_id($1) AS id', [hash])).toEqual([{ id: null }]);
    }
  });

  it('does not match the raw token, only its hash', async () => {
    expect(await asApp('SELECT auth.session_user_id($1) AS id', [tokens.valid])).toEqual([
      { id: null },
    ]);
  });
});

describe('auth function definitions', () => {
  it('return a single uuid, run as docchat_auth with an empty search_path, and are not executable by PUBLIC', async () => {
    const { rows } = await owner.query<{
      proname: string;
      returns: string;
      proretset: boolean;
      prosecdef: boolean;
      proconfig: string[];
      owner: string;
      public_execute: boolean;
    }>(`
      SELECT p.proname, p.prorettype::regtype::text AS returns, p.proretset, p.prosecdef,
             p.proconfig, p.proowner::regrole::text AS owner,
             EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public_execute
      FROM pg_proc p
      WHERE p.pronamespace = 'auth'::regnamespace
      ORDER BY p.proname`);
    expect(rows.map((row) => row.proname)).toEqual(['session_user_id', 'user_id_by_email']);
    for (const row of rows) {
      expect(row).toMatchObject({
        returns: 'uuid',
        proretset: false,
        prosecdef: true,
        proconfig: ['search_path=""'],
        owner: 'docchat_auth',
        public_execute: false,
      });
    }
  });
});

describe('docchat_auth privileges', () => {
  async function asAuthRole(sql: string): Promise<unknown> {
    const client = await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE docchat_auth');
      return (await client.query(sql)).rows;
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }

  it('can read users(id, email) and nothing else on users', async () => {
    await expect(asAuthRole('SELECT id, email FROM users LIMIT 1')).resolves.toBeDefined();
    await expect(asAuthRole('SELECT password_hash FROM users')).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('cannot read any other table, or write anywhere', async () => {
    for (const sql of [
      'SELECT * FROM documents',
      'SELECT * FROM document_files',
      'SELECT * FROM chunks',
      'SELECT * FROM messages',
      'SELECT id FROM sessions',
      "UPDATE users SET email = email WHERE id = '00000000-0000-0000-0000-000000000000'",
      'DELETE FROM sessions',
    ]) {
      await expect(asAuthRole(sql), sql).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('cannot log in', async () => {
    const { rows } = await owner.query<{ rolcanlogin: boolean }>(
      "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'docchat_auth'",
    );
    expect(rows[0]?.rolcanlogin).toBe(false);
  });
});

describe('the app role without a user context', () => {
  it('sees no users, so it cannot read password hashes directly', async () => {
    expect(await asApp('SELECT password_hash FROM users')).toEqual([]);
  });
});
