import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testAppUrl } from '../test/env';
import { createTestUser } from '../test/helpers';
import { createDb, type UserTx } from './db';
import { createDocument } from './repositories/documents';
import { replaceChunks, type NewChunk } from './repositories/chunks';
import { findCandidates, loadChunks } from './repositories/retrieval';

const db = createDb(testAppUrl, { applicationName: 'docchat-retrieval-test', max: 3 });

afterAll(async () => {
  await db.close();
});

const DIMS = 384;

/** A unit vector pointing mostly along `axis`, tilted by `tilt` toward axis + 1. */
function unit(axis: number, tilt = 0): number[] {
  const v = new Array<number>(DIMS).fill(0);
  v[axis % DIMS] = Math.cos(tilt);
  v[(axis + 1) % DIMS] = Math.sin(tilt);
  return v;
}

const chunk = (content: string, embedding: number[]): NewChunk => ({
  content,
  contentType: 'text',
  pageStart: 1,
  pageEnd: 1,
  locator: { kind: 'page', pageStart: 1, pageEnd: 1 },
  boxMap: null,
  headingPath: ['Section'],
  tokenCount: 10,
  embedding,
});

async function addDocument(
  tx: UserTx,
  title: string,
  chunks: NewChunk[],
): Promise<{ documentId: string; versionId: string }> {
  const ids = await createDocument(tx, {
    title,
    filename: `${title}.txt`,
    mimeType: 'text/plain',
    sizeBytes: 1,
    sha256: randomBytes(32),
  });
  await replaceChunks(tx, { ...ids, chunks });
  return ids;
}

/** Adds version 2 to a document and makes it current, as an upload of a new version will. */
async function addVersion(tx: UserTx, documentId: string, chunks: NewChunk[]): Promise<string> {
  await tx.query('UPDATE document_versions SET is_current = false WHERE document_id = $1', [
    documentId,
  ]);
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO document_versions (user_id, document_id, version_number, is_current, status,
       original_filename, mime_type, size_bytes, sha256)
     VALUES ($1, $2, 2, true, 'ready', 'v2.txt', 'text/plain', 1, $3) RETURNING id`,
    [tx.userId, documentId, randomBytes(32)],
  );
  const versionId = rows[0]?.id ?? '';
  await replaceChunks(tx, { documentId, versionId, chunks });
  return versionId;
}

const contentsOf = async (tx: UserTx, ids: string[]) =>
  (await loadChunks(tx, ids, unit(0))).map((c) => c.content).sort();

describe('findCandidates', () => {
  let alice: string;
  let bob: string;
  let leaseId: string;

  beforeAll(async () => {
    alice = (await createTestUser(db)).id;
    bob = (await createTestUser(db)).id;
    await db.withUser(alice, async (tx) => {
      const lease = await addDocument(tx, 'Lease', [
        chunk('Old rent: the rent is 900 per month.', unit(10)),
      ]);
      leaseId = lease.documentId;
      await addVersion(tx, lease.documentId, [
        chunk('New rent: the rent is 950 per month, due on the first.', unit(10, 0.1)),
        chunk('Invoice INV-2024-0042 has a late fee of 45.', unit(20)),
      ]);
      await addDocument(tx, 'Manual', [chunk('The boiler is serviced every autumn.', unit(30))]);
    });
    await db.withUser(bob, (tx) =>
      addDocument(tx, 'Bob lease', [
        chunk("Bob's rent is 2000 per month. Invoice INV-2024-0042.", unit(10, 0.05)),
      ]),
    );
  });

  it('finds the nearest chunks by embedding, best first', async () => {
    const found = await db.withUser(alice, async (tx) => {
      const c = await findCandidates(tx, { embedding: unit(10), text: 'xyz', limit: 2 });
      return loadChunks(tx, c.vector, unit(10));
    });
    expect(found.map((c) => c.content)).toEqual([
      'New rent: the rent is 950 per month, due on the first.',
      expect.any(String),
    ]);
    expect(found[0]?.similarity).toBeCloseTo(Math.cos(0.1), 4);
  });

  it('finds exact codes and numbers by keyword, even inside a question', async () => {
    const ids = await db.withUser(alice, (tx) =>
      findCandidates(tx, {
        embedding: unit(99),
        text: 'What is the late fee on invoice INV-2024-0042?',
        limit: 10,
      }),
    );
    const contents = await db.withUser(alice, (tx) => contentsOf(tx, ids.keyword));
    expect(contents[0]).toContain('INV-2024-0042');
    // Only words that occur count; a question of stop words finds nothing.
    const none = await db.withUser(alice, (tx) =>
      findCandidates(tx, { embedding: unit(99), text: 'what is it?', limit: 10 }),
    );
    expect(none.keyword).toEqual([]);
  });

  it('never returns a superseded version', async () => {
    const all = await db.withUser(alice, async (tx) => {
      const c = await findCandidates(tx, { embedding: unit(10), text: 'rent month', limit: 50 });
      return contentsOf(tx, [...c.vector, ...c.keyword]);
    });
    expect(all.join(' ')).not.toContain('Old rent');
    expect(all.join(' ')).toContain('New rent');
  });

  it("never returns another user's chunks, and loadChunks drops their ids", async () => {
    const [aliceSees, bobIds] = await Promise.all([
      db.withUser(alice, async (tx) => {
        const c = await findCandidates(tx, {
          embedding: unit(10, 0.05),
          text: 'Bob rent INV-2024-0042',
          limit: 50,
        });
        return contentsOf(tx, [...c.vector, ...c.keyword]);
      }),
      db.withUser(bob, async (tx) => {
        const c = await findCandidates(tx, { embedding: unit(10), text: 'rent', limit: 50 });
        return c.vector;
      }),
    ]);
    expect(aliceSees.join(' ')).not.toContain('Bob');
    // Bob's own chunk id, asked for by Alice.
    const loaded = await db.withUser(alice, (tx) => loadChunks(tx, bobIds, unit(10)));
    expect(loaded).toEqual([]);
  });

  it('filters to the given documents', async () => {
    const contents = await db.withUser(alice, async (tx) => {
      const c = await findCandidates(tx, {
        embedding: unit(30),
        text: 'boiler rent',
        limit: 50,
        documentIds: [leaseId],
      });
      return contentsOf(tx, [...c.vector, ...c.keyword]);
    });
    expect(contents.length).toBeGreaterThan(0);
    expect(contents.join(' ')).not.toContain('boiler');
  });
});

describe('vector search with few chunks among many', () => {
  let carol: string;
  const query = unit(200);

  beforeAll(async () => {
    // Dave has 2,000 chunks, all closer to the query than any of Carol's.
    const dave = (await createTestUser(db)).id;
    await db.withUser(
      dave,
      (tx) =>
        addDocument(
          tx,
          'Big',
          Array.from({ length: 2000 }, (_, i) => chunk(`dave ${i}`, unit(200, 0.0001 * i))),
        ),
      { timeoutMs: 120_000 },
    );
    carol = (await createTestUser(db)).id;
    await db.withUser(carol, (tx) =>
      addDocument(tx, 'Small', [chunk('carol a', unit(200, 1.2)), chunk('carol b', unit(201))]),
    );
  }, 180_000);

  /**
   * On a small table the planner reads the user's rows through
   * chunks_user_version_idx and sorts them exactly, which RLS can't empty.
   * On a large one it picks the HNSW index. These settings force that plan.
   */
  const forceHnsw = async (tx: UserTx) => {
    for (const setting of [
      'enable_seqscan',
      'enable_sort',
      'enable_hashjoin',
      'enable_mergejoin',
    ]) {
      await tx.query(`SET LOCAL ${setting} = off`);
    }
  };

  const search = (settings: string[]) =>
    db.withUser(carol, async (tx) => {
      await forceHnsw(tx);
      const found = await findCandidates(tx, { embedding: query, text: 'zzz', limit: 5 });
      for (const s of settings) await tx.query(s);
      const plan = await tx.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT c.id FROM chunks c
         JOIN document_versions v ON v.id = c.version_id AND v.user_id = c.user_id
         WHERE v.is_current ORDER BY c.embedding <=> $1::vector LIMIT 5`,
        [`[${query.join(',')}]`],
      );
      const rerun = await findCandidates(tx, { embedding: query, text: 'zzz', limit: 5 });
      return {
        found: await contentsOf(tx, found.vector),
        plan: plan.rows.map((r) => r['QUERY PLAN']).join('\n'),
        rerun: rerun.vector.length,
      };
    });

  it('still finds the user’s own chunks through the HNSW index', async () => {
    const { found, plan } = await search([]);
    expect(plan).toContain('chunks_embedding_hnsw_idx');
    expect(found).toEqual(['carol a', 'carol b']);
  });

  it('would find nothing without iterative scans (why they are on)', async () => {
    // findCandidates sets its own settings each call, so the rerun shows
    // that they win over a session that turned iterative scans off.
    const { rerun } = await search(["SET LOCAL hnsw.iterative_scan = 'off'"]);
    expect(rerun).toBe(2);
    const without = await db.withUser(carol, async (tx) => {
      await forceHnsw(tx);
      await tx.query("SET LOCAL hnsw.iterative_scan = 'off'");
      const { rows } = await tx.query(
        `SELECT c.id FROM chunks c
         JOIN document_versions v ON v.id = c.version_id AND v.user_id = c.user_id
         WHERE v.is_current ORDER BY c.embedding <=> $1::vector LIMIT 5`,
        [`[${query.join(',')}]`],
      );
      return rows.length;
    });
    expect(without).toBe(0);
  });
});
