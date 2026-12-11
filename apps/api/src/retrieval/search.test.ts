import { createHash, randomBytes } from 'node:crypto';
import { chunks, createDb, documents, type UserTx } from '@docchat/db';
import { createTestUser, testAppUrl } from '@docchat/db/testing';
import { createEmbedder, createReranker, passageText, type Embedder } from '@docchat/models';
import { loadServerConfig } from '@docchat/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reciprocalRankFusion, RRF_K, search, type SearchDeps } from './search';

const config = loadServerConfig({ APP_DATABASE_URL: testAppUrl, SESSION_SECRET: 'x'.repeat(32) });
const db = createDb(testAppUrl, { applicationName: 'docchat-search-test', max: 3 });
const embedder = createEmbedder({ model: config.EMBEDDING_MODEL });
const reranker = createReranker({ model: config.RERANKER_MODEL });
const withReranker: SearchDeps = { db, embedder, reranker, config };
const withoutReranker: SearchDeps = { ...withReranker, reranker: null };

afterAll(async () => {
  await db.close();
});

interface Passage {
  heading: string[];
  text: string;
}

async function addDocument(
  tx: UserTx,
  title: string,
  passages: Passage[],
  model: Embedder = embedder,
): Promise<{ documentId: string; versionId: string }> {
  const ids = await documents.createDocument(tx, {
    title,
    filename: `${title}.txt`,
    mimeType: 'text/plain',
    sizeBytes: 1,
    sha256: createHash('sha256').update(randomBytes(8)).digest(),
  });
  const drafts = passages.map((p) => ({ headingPath: p.heading, content: p.text }));
  const vectors = await model.embedDocuments(drafts.map(passageText));
  await chunks.replaceChunks(tx, {
    ...ids,
    chunks: drafts.map((d, i) => ({
      ...d,
      contentType: 'text' as const,
      pageStart: 1,
      pageEnd: 1,
      locator: { kind: 'page', pageStart: 1, pageEnd: 1 },
      boxMap: null,
      tokenCount: 20,
      embedding: vectors[i] ?? [],
    })),
  });
  return ids;
}

// Text from the worker's test fixtures (lease.docx, report.pdf).
const LEASE: Passage[] = [
  {
    heading: ['Residential Lease Agreement', '2. Rent'],
    text: '2. Rent\n\nThe monthly rent is 1,200 EUR. It is due on the first day of each month by bank transfer.',
  },
  {
    heading: ['Residential Lease Agreement', '4. Ending the tenancy'],
    text: '4. Ending the tenancy\n\nEither party may end this agreement with two months’ written notice.',
  },
];
const REPORT: Passage[] = [
  {
    heading: ['Tenancy Report', '3. Condition of the property'],
    text: 'The heating system was serviced in October 2025. Smoke alarms were tested on the day of the inspection and work correctly.',
  },
  {
    heading: ['Tenancy Report', '4. Notes'],
    text: 'The tenant may not sublet the flat without written consent from the landlord. Pets are allowed with prior written consent.',
  },
  {
    heading: ['Tenancy Report', '5. Payments'],
    text: 'Reference PAY-7731-QX covers the April 2024 payment, which arrived nine days late.',
  },
];

describe('reciprocalRankFusion', () => {
  it('rewards ids that both lists rank, by rank only', () => {
    const fused = reciprocalRankFusion([
      ['a', 'b', 'c'],
      ['c', 'd'],
    ]);
    expect([...fused.keys()]).toEqual(['c', 'a', 'b', 'd']);
    expect(fused.get('c')).toBeCloseTo(1 / (RRF_K + 3) + 1 / (RRF_K + 1));
  });
});

describe('search', () => {
  let alice: string;
  let bob: string;
  let leaseId: string;
  let reportId: string;

  beforeAll(async () => {
    alice = (await createTestUser(db)).id;
    bob = (await createTestUser(db)).id;
    await db.withUser(alice, async (tx) => {
      const lease = await addDocument(tx, 'Lease', [
        { heading: ['Lease', 'Rent'], text: 'The monthly rent is 900 EUR under the old lease.' },
      ]);
      leaseId = lease.documentId;
      // Version 2 replaces version 1.
      await tx.query('UPDATE document_versions SET is_current = false WHERE document_id = $1', [
        leaseId,
      ]);
      const v2 = await tx.query<{ id: string }>(
        `INSERT INTO document_versions (user_id, document_id, version_number, is_current, status,
           original_filename, mime_type, size_bytes, sha256)
         VALUES ($1, $2, 2, true, 'ready', 'lease.docx', 'text/plain', 1, $3) RETURNING id`,
        [tx.userId, leaseId, randomBytes(32)],
      );
      const drafts = LEASE.map((p) => ({ headingPath: p.heading, content: p.text }));
      const vectors = await embedder.embedDocuments(drafts.map(passageText));
      await chunks.replaceChunks(tx, {
        documentId: leaseId,
        versionId: v2.rows[0]?.id ?? '',
        chunks: drafts.map((d, i) => ({
          ...d,
          contentType: 'text',
          pageStart: null,
          pageEnd: null,
          locator: { kind: 'section', section: d.headingPath.at(-1) },
          boxMap: null,
          tokenCount: 20,
          embedding: vectors[i] ?? [],
        })),
      });
      reportId = (await addDocument(tx, 'Tenancy report', REPORT)).documentId;
    });
    await db.withUser(bob, (tx) =>
      addDocument(tx, 'Bob secret', [
        { heading: ['Bob'], text: "Bob's monthly rent is 3,000 EUR. Reference PAY-7731-QX." },
      ]),
    );
  }, 60_000);

  for (const [label, deps] of [
    ['with the reranker', withReranker],
    ['without the reranker', withoutReranker],
  ] as const) {
    describe(label, () => {
      it('finds an exact reference code (keyword search)', async () => {
        const result = await search(deps, alice, 'PAY-7731-QX');
        expect(result.hits[0]?.content).toContain('PAY-7731-QX');
        expect(result.hits[0]?.documentName).toBe('Tenancy report');
      });

      it('finds a paraphrased question that shares no words with the answer (vector search)', async () => {
        const result = await search(deps, alice, 'Can I have a dog in my apartment?');
        expect(result.hits[0]?.content).toContain('Pets are allowed');
        expect(result.confident).toBe(true);
      });

      it('never returns a superseded version', async () => {
        const result = await search(deps, alice, 'How much is the monthly rent?');
        const contents = result.hits.map((h) => h.content).join('\n');
        expect(contents).not.toContain('900 EUR');
        expect(result.hits[0]?.content).toContain('1,200 EUR');
        expect(result.hits[0]).toMatchObject({ versionNumber: 2, documentName: 'Lease' });
      });

      it("never returns another user's chunks", async () => {
        const result = await search(deps, alice, "Bob's monthly rent 3,000 EUR PAY-7731-QX");
        for (const hit of result.hits) {
          expect(hit.content).not.toContain('Bob');
        }
        const bobs = await search(deps, bob, 'monthly rent');
        expect(bobs.hits.map((h) => h.documentName)).toEqual(['Bob secret']);
      });

      it('filters to the given documents', async () => {
        const result = await search(deps, alice, 'monthly rent', { documentIds: [reportId] });
        expect(result.hits.length).toBeGreaterThan(0);
        expect(new Set(result.hits.map((h) => h.documentName))).toEqual(
          new Set(['Tenancy report']),
        );
      });

      it('is not confident about an off-topic question', async () => {
        const result = await search(deps, alice, 'What is the capital of Mongolia?');
        expect(result.confident).toBe(false);
        expect(result.topRelevance).toBeLessThan(result.threshold);
      });
    });
  }

  it('reports which score the threshold applies to', async () => {
    const on = await search(withReranker, alice, 'rent');
    const off = await search(withoutReranker, alice, 'rent');
    expect(on).toMatchObject({ scoreKind: 'rerank', threshold: config.RETRIEVAL_MIN_RERANK_SCORE });
    expect(off).toMatchObject({
      scoreKind: 'similarity',
      threshold: config.RETRIEVAL_MIN_SIMILARITY,
    });
    expect(off.hits.every((h) => h.rerankScore === null && h.relevance === h.similarity)).toBe(
      true,
    );
    expect(on.hits.length).toBeLessThanOrEqual(config.RETRIEVAL_TOP_K);
  });

  it("finds a user's few chunks among many closer ones of another user", async () => {
    const query = 'When is the heating serviced?';
    const queryVector = await embedder.embedQuery(query);
    // Dave's 1,500 chunks all sit right on the query vector.
    const dave = (await createTestUser(db)).id;
    const onQuery: Embedder = {
      dimensions: 384,
      embedQuery: () => Promise.resolve(queryVector),
      embedDocuments: (texts) => Promise.resolve(texts.map(() => queryVector)),
    };
    await db.withUser(
      dave,
      (tx) =>
        addDocument(
          tx,
          'Dave',
          Array.from({ length: 1500 }, (_, i) => ({ heading: [], text: `filler ${i}` })),
          onQuery,
        ),
      { timeoutMs: 60_000 },
    );
    const carol = (await createTestUser(db)).id;
    await db.withUser(carol, (tx) => addDocument(tx, 'Carol report', REPORT.slice(0, 1)));
    const result = await search(withReranker, carol, query);
    expect(result.hits.map((h) => h.documentName)).toEqual(['Carol report']);
    expect(result.confident).toBe(true);
  }, 60_000);
});
