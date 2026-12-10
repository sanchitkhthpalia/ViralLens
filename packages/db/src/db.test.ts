import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { testAppUrl, testOwnerUrl } from '../test/env';
import { createTestUser, newTokenHash, sleep } from '../test/helpers';
import { createDb, UnsafeRoleError } from './db';
import { getDocument, listDocuments } from './repositories/documents';
import {
  deleteEndedSessions,
  insertSession,
  revokeAllSessions,
  revokeSession,
} from './repositories/sessions';
import {
  getCurrentUser,
  getPasswordHash,
  insertUser,
  updatePasswordHash,
} from './repositories/users';

const db = createDb(testAppUrl, { applicationName: 'docchat-test', max: 3 });

afterAll(async () => {
  await db.close();
});

describe('withUser', () => {
  it('rejects a user id that is not a UUID, before touching the database', async () => {
    await expect(db.withUser("x' OR true --", () => Promise.resolve(1))).rejects.toThrow(TypeError);
  });

  it('rejects an out-of-range timeout', async () => {
    await expect(
      db.withUser(randomUUID(), () => Promise.resolve(1), { timeoutMs: 0 }),
    ).rejects.toThrow(RangeError);
  });

  it('scopes the transaction to the given user', async () => {
    const userId = randomUUID();
    const seen = await db.withUser(userId, async (tx) => {
      const { rows } = await tx.query<{ id: string }>('SELECT app_current_user_id() AS id');
      return rows[0]?.id;
    });
    expect(seen).toBe(userId);
  });

  it('commits on success', async () => {
    const user = await createTestUser(db);
    const me = await db.withUser(user.id, (tx) => getCurrentUser(tx));
    expect(me).toMatchObject({ id: user.id, email: user.email });
  });

  it('rolls back when fn throws', async () => {
    const userId = randomUUID();
    await expect(
      db.withUser(userId, async (tx) => {
        await insertUser(tx, { email: `${userId}@example.test`, passwordHash: 'h' });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await db.withUser(userId, (tx) => getCurrentUser(tx))).toBeNull();
  });

  it('refuses queries after the transaction has finished', async () => {
    let escaped: Parameters<Parameters<typeof db.withUser>[1]>[0] | undefined;
    await db.withUser(randomUUID(), (tx) => {
      escaped = tx;
      return Promise.resolve();
    });
    await expect(escaped?.query('SELECT 1')).rejects.toThrow(/already finished/);
  });

  it('fails fast when something slow is awaited inside it (default-style timeout)', async () => {
    // Stands in for an LLM call inside withUser: the idle gap exceeds the timeout.
    await expect(
      db.withUser(
        randomUUID(),
        async (tx) => {
          await sleep(800);
          await tx.query('SELECT 1');
        },
        { timeoutMs: 300 },
      ),
    ).rejects.toThrow();
    // The pool recovers: the broken connection was destroyed, not reused.
    await expect(db.withUser(randomUUID(), (tx) => tx.query('SELECT 1'))).resolves.toBeDefined();
  });

  it('cancels a statement that runs longer than the timeout', async () => {
    await expect(
      db.withUser(randomUUID(), (tx) => tx.query('SELECT pg_sleep(1)'), { timeoutMs: 200 }),
    ).rejects.toMatchObject({ code: '57014' });
  });

  it('allows a longer timeout when the caller asks for one (ingestion)', async () => {
    await expect(
      db.withUser(
        randomUUID(),
        async (tx) => {
          await sleep(400);
          return tx.query('SELECT pg_sleep(0.3)');
        },
        { timeoutMs: 2_000 },
      ),
    ).resolves.toBeDefined();
  });

  it('lets the app role turn on pgvector iterative index scans', async () => {
    const value = await db.withUser(randomUUID(), async (tx) => {
      await tx.query('SET LOCAL hnsw.iterative_scan = relaxed_order');
      const { rows } = await tx.query<{ value: string }>(
        "SELECT current_setting('hnsw.iterative_scan') AS value",
      );
      return rows[0]?.value;
    });
    expect(value).toBe('relaxed_order');
  });
});

describe('assertSafeRole', () => {
  it('passes for docchat_app', async () => {
    await expect(db.assertSafeRole()).resolves.toBeUndefined();
  });

  it('fails for the owner role', async () => {
    const ownerDb = createDb(testOwnerUrl, { applicationName: 'docchat-test', max: 1 });
    try {
      await expect(ownerDb.assertSafeRole()).rejects.toThrow(UnsafeRoleError);
    } finally {
      await ownerDb.close();
    }
  });
});

describe('auth lookups', () => {
  it('resolve a user by email and by live session token hash', async () => {
    const user = await createTestUser(db);
    const tokenHash = newTokenHash();
    await db.withUser(user.id, (tx) =>
      insertSession(tx, { tokenHash, expiresAt: new Date(Date.now() + 60_000) }),
    );
    expect(await db.auth.userIdByEmail(`  ${user.email.toUpperCase()} `)).toBe(user.id);
    expect(await db.auth.sessionUserId(tokenHash)).toBe(user.id);
    expect(await db.auth.userIdByEmail('missing@example.test')).toBeNull();
  });
});

describe('users repository', () => {
  it('stores the email lowercased and reads the password hash only for the scoped user', async () => {
    const id = randomUUID();
    await db.withUser(id, (tx) =>
      insertUser(tx, { email: `MiXeD-${id}@Example.test`, passwordHash: 'argon-hash' }),
    );
    const me = await db.withUser(id, (tx) => getCurrentUser(tx));
    expect(me?.email).toBe(`mixed-${id}@example.test`);
    expect(await db.withUser(id, (tx) => getPasswordHash(tx))).toBe('argon-hash');
    expect(await db.withUser(randomUUID(), (tx) => getPasswordHash(tx))).toBeNull();
  });
});

describe('users repository: rehash', () => {
  it('replaces the scoped user’s password hash', async () => {
    const user = await createTestUser(db);
    await db.withUser(user.id, (tx) => updatePasswordHash(tx, 'new-hash'));
    expect(await db.withUser(user.id, (tx) => getPasswordHash(tx))).toBe('new-hash');
  });
});

describe('sessions repository', () => {
  it('deletes sessions that ended over a day ago, and keeps live ones', async () => {
    const user = await createTestUser(db);
    const live = newTokenHash();
    await db.withUser(user.id, async (tx) => {
      await insertSession(tx, { tokenHash: live, expiresAt: new Date(Date.now() + 60_000) });
      await insertSession(tx, {
        tokenHash: newTokenHash(),
        expiresAt: new Date(Date.now() - 2 * 86_400_000),
      });
      await tx.query(
        `INSERT INTO sessions (user_id, token_hash, expires_at, revoked_at)
         VALUES ($1, $2, now() + interval '1 day', now() - interval '2 days')`,
        [tx.userId, newTokenHash()],
      );
    });
    expect(await db.withUser(user.id, (tx) => deleteEndedSessions(tx))).toBe(2);
    expect(await db.auth.sessionUserId(live)).toBe(user.id);
  });

  it('revokes one session or all of them', async () => {
    const user = await createTestUser(db);
    const [first, second, third] = [newTokenHash(), newTokenHash(), newTokenHash()];
    const expiresAt = new Date(Date.now() + 60_000);
    await db.withUser(user.id, async (tx) => {
      for (const tokenHash of [first, second, third]) {
        await insertSession(tx, { tokenHash, expiresAt });
      }
    });
    expect(await db.withUser(user.id, (tx) => revokeSession(tx, first))).toBe(true);
    expect(await db.auth.sessionUserId(first)).toBeNull();
    expect(await db.auth.sessionUserId(second)).toBe(user.id);
    expect(await db.withUser(user.id, (tx) => revokeAllSessions(tx))).toBe(2);
    expect(await db.auth.sessionUserId(third)).toBeNull();
  });

  it('cannot revoke another user’s session', async () => {
    const [a, b] = [await createTestUser(db), await createTestUser(db)];
    const tokenHash = newTokenHash();
    await db.withUser(a.id, (tx) =>
      insertSession(tx, { tokenHash, expiresAt: new Date(Date.now() + 60_000) }),
    );
    expect(await db.withUser(b.id, (tx) => revokeSession(tx, tokenHash))).toBe(false);
    expect(await db.auth.sessionUserId(tokenHash)).toBe(a.id);
  });
});

describe('documents repository', () => {
  it('lists and gets only the scoped user’s documents', async () => {
    const [a, b] = [await createTestUser(db), await createTestUser(db)];
    const docId = await db.withUser(a.id, async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        "INSERT INTO documents (user_id, title) VALUES ($1, 'Lease') RETURNING id",
        [tx.userId],
      );
      const id = rows[0]?.id ?? '';
      await tx.query(
        `INSERT INTO document_versions
           (user_id, document_id, version_number, is_current, original_filename, mime_type, size_bytes, sha256)
         VALUES ($1, $2, 1, true, 'lease.pdf', 'application/pdf', 10, $3)`,
        [tx.userId, id, Buffer.alloc(32)],
      );
      return id;
    });

    const listA = await db.withUser(a.id, (tx) => listDocuments(tx));
    expect(listA).toHaveLength(1);
    expect(listA[0]).toMatchObject({
      id: docId,
      title: 'Lease',
      versions: [{ versionNumber: 1, isCurrent: true, status: 'queued', sizeBytes: 10 }],
    });
    expect(await db.withUser(b.id, (tx) => listDocuments(tx))).toEqual([]);
    expect(await db.withUser(b.id, (tx) => getDocument(tx, docId))).toBeNull();
    expect(await db.withUser(a.id, (tx) => getDocument(tx, 'not-a-uuid'))).toBeNull();
  });
});
