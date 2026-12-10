/**
 * Cross-user isolation. Users A and B each get one row in every user-owned
 * table, written through withUser as docchat_app. Then B tries to read,
 * change, delete, reassign and reference A's rows, and the app role tries to
 * get around RLS altogether. A table missing from TABLES fails the coverage
 * test, so new tables can't skip these checks.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testAppUrl, testOwnerUrl } from '../test/env';
import { createDb, type UserTx } from './db';
import { createPool } from './pool';
import { insertUser } from './repositories/users';

const db = createDb(testAppUrl, { applicationName: 'docchat-test', max: 4 });
const owner = createPool(testOwnerUrl, { applicationName: 'docchat-test', max: 1 });
const rawApp = createPool(testAppUrl, { applicationName: 'docchat-test', max: 1 });

interface Seed {
  userId: string;
  sessionId: string;
  documentId: string;
  versionId: string;
  chunkId: string;
  conversationId: string;
  messageId: string;
  citationId: string;
  jobId: string;
  usageEventId: string;
}

interface TableSpec {
  table: string;
  /** Primary key column. */
  id: string;
  /** Column RLS compares with the user (users uses its own id). */
  owner: string;
  /** Column used for a no-op UPDATE. */
  touch: string;
  seedId: (seed: Seed) => string;
}

const TABLES: TableSpec[] = [
  { table: 'users', id: 'id', owner: 'id', touch: 'email', seedId: (s) => s.userId },
  {
    table: 'sessions',
    id: 'id',
    owner: 'user_id',
    touch: 'expires_at',
    seedId: (s) => s.sessionId,
  },
  { table: 'documents', id: 'id', owner: 'user_id', touch: 'title', seedId: (s) => s.documentId },
  {
    table: 'document_versions',
    id: 'id',
    owner: 'user_id',
    touch: 'status',
    seedId: (s) => s.versionId,
  },
  {
    table: 'document_files',
    id: 'version_id',
    owner: 'user_id',
    touch: 'size_bytes',
    seedId: (s) => s.versionId,
  },
  { table: 'chunks', id: 'id', owner: 'user_id', touch: 'content', seedId: (s) => s.chunkId },
  {
    table: 'conversations',
    id: 'id',
    owner: 'user_id',
    touch: 'title',
    seedId: (s) => s.conversationId,
  },
  { table: 'messages', id: 'id', owner: 'user_id', touch: 'content', seedId: (s) => s.messageId },
  { table: 'citations', id: 'id', owner: 'user_id', touch: 'quote', seedId: (s) => s.citationId },
  { table: 'ingestion_jobs', id: 'id', owner: 'user_id', touch: 'stage', seedId: (s) => s.jobId },
  {
    table: 'usage_events',
    id: 'id',
    owner: 'user_id',
    touch: 'kind',
    seedId: (s) => s.usageEventId,
  },
];

const NON_USER_TABLES = ['schema_migrations', 'llm_daily_usage', 'auth_rate_limits'];

const randomEmbedding = () =>
  `[${Array.from({ length: 384 }, () => Math.random().toFixed(5)).join(',')}]`;

async function insertId(tx: UserTx, sql: string, params: unknown[]): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(sql, params);
  const id = rows[0]?.id;
  if (!id) {
    throw new Error('seed insert returned no id');
  }
  return id;
}

/** One row in every user-owned table, written as the app would write it. */
async function seedUser(): Promise<Seed> {
  const userId = randomUUID();
  return db.withUser(userId, async (tx) => {
    await insertUser(tx, { email: `${userId}@example.test`, passwordHash: 'seed-hash' });
    const sessionId = await insertId(
      tx,
      `INSERT INTO sessions (user_id, token_hash, expires_at)
       VALUES ($1, $2, now() + interval '1 day') RETURNING id`,
      [userId, createHash('sha256').update(randomBytes(32)).digest()],
    );
    const documentId = await insertId(
      tx,
      'INSERT INTO documents (user_id, title) VALUES ($1, $2) RETURNING id',
      [userId, `Private document of ${userId}`],
    );
    const versionId = await insertId(
      tx,
      `INSERT INTO document_versions
         (user_id, document_id, version_number, is_current, original_filename, mime_type, size_bytes, sha256)
       VALUES ($1, $2, 1, true, 'private.pdf', 'application/pdf', 64, $3) RETURNING id`,
      [userId, documentId, randomBytes(32)],
    );
    await tx.query(
      'INSERT INTO document_files (version_id, user_id, content, size_bytes) VALUES ($1, $2, $3, 64)',
      [versionId, userId, Buffer.from(`file bytes of ${userId}`)],
    );
    const chunkId = await insertId(
      tx,
      `INSERT INTO chunks
         (user_id, document_id, version_id, chunk_index, content, content_type, page_start, page_end, token_count, embedding)
       VALUES ($1, $2, $3, 0, $4, 'text', 1, 1, 6, $5::vector) RETURNING id`,
      [userId, documentId, versionId, `Secret clause belonging to ${userId}`, randomEmbedding()],
    );
    const conversationId = await insertId(
      tx,
      "INSERT INTO conversations (user_id, title) VALUES ($1, 'Private chat') RETURNING id",
      [userId],
    );
    const messageId = await insertId(
      tx,
      `INSERT INTO messages (user_id, conversation_id, role, content)
       VALUES ($1, $2, 'assistant', $3) RETURNING id`,
      [userId, conversationId, `Answer for ${userId}`],
    );
    const citationId = await insertId(
      tx,
      `INSERT INTO citations
         (user_id, message_id, ordinal, chunk_id, version_id, document_id, document_name, version_number, quote)
       VALUES ($1, $2, 1, $3, $4, $5, 'private.pdf', 1, $6) RETURNING id`,
      [userId, messageId, chunkId, versionId, documentId, `Secret clause belonging to ${userId}`],
    );
    const jobId = await insertId(
      tx,
      "INSERT INTO ingestion_jobs (user_id, version_id, stage) VALUES ($1, $2, 'parsing') RETURNING id",
      [userId, versionId],
    );
    const usageEventId = await insertId(
      tx,
      "INSERT INTO usage_events (user_id, kind) VALUES ($1, 'question') RETURNING id",
      [userId],
    );
    return {
      userId,
      sessionId,
      documentId,
      versionId,
      chunkId,
      conversationId,
      messageId,
      citationId,
      jobId,
      usageEventId,
    };
  });
}

/** Runs fn as the user, then rolls back whatever it did. */
async function inRolledBackTx<T>(userId: string, fn: (tx: UserTx) => Promise<T>): Promise<T> {
  const sentinel = new Error('rollback');
  let result: T | undefined;
  await db
    .withUser(userId, async (tx) => {
      result = await fn(tx);
      throw sentinel;
    })
    .catch((error: unknown) => {
      if (error !== sentinel) {
        throw error;
      }
    });
  return result as T;
}

async function countVisible(tx: UserTx, table: string): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
  return rows[0]?.n ?? -1;
}

let A: Seed;
let B: Seed;
/** A version of A's with no file row, so a file insert reaches the foreign key check. */
let aSpareVersionId: string;

beforeAll(async () => {
  [A, B] = await Promise.all([seedUser(), seedUser()]);
  aSpareVersionId = await db.withUser(A.userId, (tx) =>
    insertId(
      tx,
      `INSERT INTO document_versions
         (user_id, document_id, version_number, original_filename, mime_type, size_bytes, sha256)
       VALUES ($1, $2, 2, 'private-v2.pdf', 'application/pdf', 1, $3) RETURNING id`,
      [A.userId, A.documentId, randomBytes(32)],
    ),
  );
});

afterAll(async () => {
  await Promise.all([db.close(), owner.end(), rawApp.end()]);
});

describe('coverage', () => {
  it('tests every user-owned table in the schema', async () => {
    const { rows } = await owner.query<{ relname: string }>(
      "SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'",
    );
    const userTables = rows
      .map((row) => row.relname)
      .filter((name) => !NON_USER_TABLES.includes(name))
      .sort();
    expect(userTables).toEqual(TABLES.map((spec) => spec.table).sort());
  });
});

describe.each(TABLES)('$table as user B', (spec) => {
  it("SELECT * with no WHERE clause returns zero of A's rows", async () => {
    const rows = await db.withUser(B.userId, async (tx) => {
      const result = await tx.query<Record<string, unknown>>(
        `SELECT *, ${spec.owner}::text AS isolation_owner, ${spec.id}::text AS isolation_id
         FROM ${spec.table}`,
      );
      return result.rows;
    });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((row) => row.isolation_owner !== B.userId)).toEqual([]);
    expect(rows.map((row) => row.isolation_id)).not.toContain(spec.seedId(A));
    expect(JSON.stringify(rows)).not.toContain(A.userId);
  });

  it("UPDATE with no WHERE clause changes only B's rows", async () => {
    const xminOfA = async () =>
      db.withUser(A.userId, async (tx) => {
        const { rows } = await tx.query<{ xmin: string }>(
          `SELECT xmin::text FROM ${spec.table} WHERE ${spec.id} = $1`,
          [spec.seedId(A)],
        );
        return rows[0]?.xmin;
      });
    const before = await xminOfA();
    const { visible, updated } = await db.withUser(B.userId, async (tx) => {
      const visibleRows = await countVisible(tx, spec.table);
      const result = await tx.query(`UPDATE ${spec.table} SET ${spec.touch} = ${spec.touch}`);
      return { visible: visibleRows, updated: result.rowCount };
    });
    expect(updated).toBe(visible);
    // A row's xmin changes whenever it is updated. A's is untouched.
    expect(before).toBeDefined();
    expect(await xminOfA()).toBe(before);
  });

  it("DELETE cannot remove A's row, by id or with no WHERE clause", async () => {
    const byId = await db.withUser(B.userId, (tx) =>
      tx.query(`DELETE FROM ${spec.table} WHERE ${spec.id} = $1`, [spec.seedId(A)]),
    );
    expect(byId.rowCount).toBe(0);

    const { visible, deleted } = await inRolledBackTx(B.userId, async (tx) => {
      const visibleRows = await countVisible(tx, spec.table);
      const result = await tx.query(`DELETE FROM ${spec.table}`);
      return { visible: visibleRows, deleted: result.rowCount };
    });
    expect(deleted).toBe(visible);

    const stillThere = await db.withUser(A.userId, (tx) =>
      tx.query(`SELECT 1 FROM ${spec.table} WHERE ${spec.id} = $1`, [spec.seedId(A)]),
    );
    expect(stillThere.rowCount).toBe(1);
  });

  it('cannot reassign its own row to A (WITH CHECK)', async () => {
    await expect(
      db.withUser(B.userId, (tx) =>
        tx.query(`UPDATE ${spec.table} SET ${spec.owner} = $1 WHERE ${spec.id} = $2`, [
          A.userId,
          spec.seedId(B),
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe("inserting rows as B that claim to be A's", () => {
  it.each([
    ['documents', "INSERT INTO documents (user_id, title) VALUES ($1, 'x')"],
    ['usage_events', "INSERT INTO usage_events (user_id, kind) VALUES ($1, 'question')"],
    ['conversations', 'INSERT INTO conversations (user_id) VALUES ($1)'],
  ])('%s: rejected by WITH CHECK', async (_table, sql) => {
    await expect(db.withUser(B.userId, (tx) => tx.query(sql, [A.userId]))).rejects.toMatchObject({
      code: '42501',
    });
  });
});

describe("composite foreign keys: B's rows cannot point at A's parents", () => {
  const cases: [string, string, (a: Seed, b: Seed) => unknown[]][] = [
    [
      "version under A's document",
      `INSERT INTO document_versions
         (user_id, document_id, version_number, original_filename, mime_type, size_bytes, sha256)
       VALUES ($1, $2, 99, 'x.pdf', 'application/pdf', 1, $3)`,
      (a, b) => [b.userId, a.documentId, randomBytes(32)],
    ],
    [
      "file bytes for A's version",
      `INSERT INTO document_files (version_id, user_id, content, size_bytes) VALUES ($1, $2, 'x', 1)`,
      (_a, b) => [aSpareVersionId, b.userId],
    ],
    [
      "chunk in A's version",
      `INSERT INTO chunks (user_id, document_id, version_id, chunk_index, content, content_type, token_count)
       VALUES ($1, $2, $3, 99, 'x', 'text', 1)`,
      (a, b) => [b.userId, a.documentId, a.versionId],
    ],
    [
      "chunk in B's version but labelled with A's document",
      `INSERT INTO chunks (user_id, document_id, version_id, chunk_index, content, content_type, token_count)
       VALUES ($1, $2, $3, 99, 'x', 'text', 1)`,
      (a, b) => [b.userId, a.documentId, b.versionId],
    ],
    [
      "message in A's conversation",
      `INSERT INTO messages (user_id, conversation_id, role, content) VALUES ($1, $2, 'user', 'x')`,
      (a, b) => [b.userId, a.conversationId],
    ],
    [
      "citation of A's chunk",
      `INSERT INTO citations (user_id, message_id, ordinal, chunk_id) VALUES ($1, $2, 99, $3)`,
      (a, b) => [b.userId, b.messageId, a.chunkId],
    ],
    [
      "citation of A's document",
      `INSERT INTO citations (user_id, message_id, ordinal, document_id) VALUES ($1, $2, 99, $3)`,
      (a, b) => [b.userId, b.messageId, a.documentId],
    ],
    [
      "citation of A's version",
      `INSERT INTO citations (user_id, message_id, ordinal, version_id) VALUES ($1, $2, 99, $3)`,
      (a, b) => [b.userId, b.messageId, a.versionId],
    ],
    [
      "ingestion job for A's version",
      `INSERT INTO ingestion_jobs (user_id, version_id) VALUES ($1, $2)`,
      (a, b) => [b.userId, a.versionId],
    ],
  ];

  it.each(cases)('%s: rejected', async (_name, sql, params) => {
    await expect(db.withUser(B.userId, (tx) => tx.query(sql, params(A, B)))).rejects.toMatchObject({
      code: '23503',
    });
  });
});

describe('current_chunks view', () => {
  it("shows B only B's chunks of current versions", async () => {
    const { visible, all } = await inRolledBackTx(B.userId, async (tx) => {
      // A second, not yet current version with its own chunk.
      const v2 = await insertId(
        tx,
        `INSERT INTO document_versions
           (user_id, document_id, version_number, is_current, original_filename, mime_type, size_bytes, sha256)
         VALUES ($1, $2, 2, false, 'private-v2.pdf', 'application/pdf', 1, $3) RETURNING id`,
        [B.userId, B.documentId, randomBytes(32)],
      );
      await tx.query(
        `INSERT INTO chunks (user_id, document_id, version_id, chunk_index, content, content_type, token_count)
         VALUES ($1, $2, $3, 0, 'draft text', 'text', 2)`,
        [B.userId, B.documentId, v2],
      );
      const viewRows = await tx.query<{ id: string; user_id: string }>(
        'SELECT id, user_id FROM current_chunks',
      );
      return { visible: viewRows.rows, all: await countVisible(tx, 'chunks') };
    });
    expect(visible.map((row) => row.id)).toEqual([B.chunkId]);
    expect(all).toBe(2);
  });
});

describe('the app role with no user context', () => {
  async function inRawTx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await rawApp.connect();
    try {
      await client.query('BEGIN');
      return await fn(client);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }

  it.each(TABLES)('$table: sees, updates and deletes nothing', async ({ table, touch }) => {
    const result = await inRawTx(async (client) => {
      const select = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
      const update = await client.query(`UPDATE ${table} SET ${touch} = ${touch}`);
      const del = await client.query(`DELETE FROM ${table}`);
      return { seen: select.rows[0]?.n, updated: update.rowCount, deleted: del.rowCount };
    });
    expect(result).toEqual({ seen: 0, updated: 0, deleted: 0 });
  });

  it('sees nothing when app.user_id is an empty string', async () => {
    const seen = await inRawTx(async (client) => {
      await client.query("SELECT set_config('app.user_id', '', true)");
      const { rows } = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM documents',
      );
      return rows[0]?.n;
    });
    expect(seen).toBe(0);
  });

  it('keeps no user context on a pooled connection after a transaction ends', async () => {
    // rawApp has one connection, so both steps use the same backend.
    const client = await rawApp.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.user_id', $1, true)", [A.userId]);
      await client.query('COMMIT');
      const setting = await client.query<{ value: string | null }>(
        "SELECT current_setting('app.user_id', true) AS value",
      );
      const docs = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM documents');
      expect(setting.rows[0]?.value ?? '').toBe('');
      expect(docs.rows[0]?.n).toBe(0);
    } finally {
      client.release();
    }
  });
});

describe('the app role cannot get around RLS', () => {
  const ownerRole = decodeURIComponent(new URL(testOwnerUrl).username);

  async function rawAppQuery(sql: string): Promise<unknown> {
    const client = await rawApp.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.user_id', $1, true)", [B.userId]);
      return (await client.query(sql)).rows;
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }

  it.each([
    ['turning row_security off', 'SET LOCAL row_security = off; SELECT * FROM documents'],
    ['disabling RLS', 'ALTER TABLE documents DISABLE ROW LEVEL SECURITY'],
    ['un-forcing RLS', 'ALTER TABLE documents NO FORCE ROW LEVEL SECURITY'],
    ['dropping a policy', 'DROP POLICY documents_isolation ON documents'],
    ['adding a permissive policy', 'CREATE POLICY open_door ON documents USING (true)'],
    ['TRUNCATE (ignores RLS)', 'TRUNCATE documents'],
    ['switching to the owner role', `SET ROLE "${ownerRole}"`],
    ['switching to docchat_auth', 'SET ROLE docchat_auth'],
    ['granting itself BYPASSRLS', 'ALTER ROLE docchat_app BYPASSRLS'],
    ['creating a table', 'CREATE TABLE evil (id int)'],
    [
      'creating a function',
      'CREATE FUNCTION public.evil() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
    ],
    ['reading schema_migrations', 'SELECT * FROM schema_migrations'],
  ])('%s is denied', async (_name, sql) => {
    await expect(rawAppQuery(sql)).rejects.toMatchObject({ code: '42501' });
  });

  it('is not, and cannot become, a superuser or BYPASSRLS role', async () => {
    const rows = (await rawAppQuery(`
      SELECT r.rolname, r.rolsuper, r.rolbypassrls FROM pg_roles r
      WHERE pg_has_role(current_user, r.oid, 'MEMBER')`)) as {
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }[];
    expect(rows).toEqual([{ rolname: 'docchat_app', rolsuper: false, rolbypassrls: false }]);
  });
});

describe('deleting a user', () => {
  it("removes every one of that user's rows and none of B's", async () => {
    const C = await seedUser();
    const countAll = (userId: string) =>
      db.withUser(userId, async (tx) => {
        const counts: Record<string, number> = {};
        for (const { table } of TABLES) {
          counts[table] = await countVisible(tx, table);
        }
        return counts;
      });
    const bBefore = await countAll(B.userId);

    await db.withUser(C.userId, (tx) => tx.query('DELETE FROM users WHERE id = $1', [C.userId]));

    const cAfter = await countAll(C.userId);
    expect(Object.values(cAfter).every((n) => n === 0)).toBe(true);
    expect(await countAll(B.userId)).toEqual(bBefore);
  });
});
