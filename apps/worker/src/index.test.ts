import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  chunks,
  createDb,
  documents,
  ingestion,
  postgresStorage,
  startQueue,
  type Queue,
} from '@docchat/db';
import { createTestUser, sleep, testAppUrl } from '@docchat/db/testing';
import { loadServerConfig, MIME_TYPES, silentLogger, type IngestJob } from '@docchat/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INGESTION_FAILED_MESSAGE, processIngestJob, startWorker } from './index';
import { INGEST_MESSAGES } from './ingest/errors';
import { stopOcr } from './ingest/ocr';

const baseEnv = { APP_DATABASE_URL: testAppUrl, SESSION_SECRET: 'x'.repeat(32) };
const config = loadServerConfig(baseEnv);
const db = createDb(testAppUrl, { applicationName: 'docchat-worker-test', max: 3 });
const deps = { db, logger: silentLogger, config };
let queue: Queue;

const fixture = (name: string) =>
  readFileSync(path.join(import.meta.dirname, '../test/fixtures', name));

beforeAll(async () => {
  queue = await startQueue({
    connectionString: testAppUrl,
    applicationName: 'docchat-worker-test-queue',
    supervise: false,
    logger: silentLogger,
    pollingIntervalSeconds: 0.5,
    queueName: 'ingest-test-worker',
  });
});

afterAll(async () => {
  await queue.stop();
  await db.close();
  await stopOcr();
});

/** Creates a document with a queued version, as an upload does, without enqueueing it. */
async function queuedDocument(
  bytes: Buffer = Buffer.from('The tenant pays rent monthly.'),
  mimeType: string = MIME_TYPES.txt,
): Promise<IngestJob> {
  const user = await createTestUser(db);
  return db.withUser(user.id, async (tx) => {
    const { documentId, versionId } = await documents.createDocument(tx, {
      title: 'Fixture',
      filename: 'fixture',
      mimeType,
      sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest(),
    });
    await postgresStorage.put(tx, versionId, bytes);
    const ingestionJobId = randomUUID();
    await ingestion.createJob(tx, { id: ingestionJobId, versionId });
    return { userId: user.id, documentId, versionId, ingestionJobId };
  });
}

const statusOf = (job: IngestJob) =>
  db.withUser(job.userId, (tx) => documents.getIngestionStatus(tx, job.documentId));
const chunksOf = (job: IngestJob) =>
  db.withUser(job.userId, (tx) => chunks.listChunks(tx, job.versionId));
const versionOf = (job: IngestJob) =>
  db.withUser(job.userId, (tx) => documents.getVersion(tx, job.documentId, job.versionId));

describe('processIngestJob', () => {
  it('parses a PDF into stored chunks and marks the version ready', async () => {
    const job = await queuedDocument(fixture('report.pdf'), MIME_TYPES.pdf);
    expect(await statusOf(job)).toMatchObject({ status: 'queued', stage: 'queued' });
    await processIngestJob(deps, job);

    expect(await statusOf(job)).toMatchObject({
      status: 'ready',
      stage: 'done',
      pagesDone: 2,
      pagesTotal: 2,
    });
    expect((await versionOf(job))?.pageCount).toBe(2);
    const stored = await chunksOf(job);
    expect(stored.map((c) => c.chunkIndex)).toEqual(stored.map((_, i) => i));
    expect(stored.filter((c) => c.contentType === 'table')).toHaveLength(2);
    expect(stored[0]).toMatchObject({
      pageStart: 1,
      headingPath: ['Tenancy Report', '1. Overview'],
      locator: { kind: 'page', pageStart: 1, pageEnd: 1 },
    });
    expect(stored[0]?.boxMap?.length).toBeGreaterThan(0);
    // Every chunk is embedded: a unit-length vector of the right size.
    const vectors = await db.withUser(job.userId, (tx) =>
      tx.query<{ dims: number; norm: number }>(
        'SELECT vector_dims(embedding) AS dims, vector_norm(embedding) AS norm FROM chunks WHERE version_id = $1',
        [job.versionId],
      ),
    );
    expect(vectors.rows).toHaveLength(stored.length);
    for (const row of vectors.rows) {
      expect(row.dims).toBe(384);
      expect(row.norm).toBeCloseTo(1, 3);
    }
  });

  it('stores section locators for a DOCX', async () => {
    const job = await queuedDocument(fixture('lease.docx'), MIME_TYPES.docx);
    await processIngestJob(deps, job);
    const stored = await chunksOf(job);
    expect(stored.map((c) => c.locator)).toContainEqual({
      kind: 'section',
      section: '3. Charges',
      paragraphStart: 1,
      paragraphEnd: 1,
    });
    expect((await versionOf(job))?.pageCount).toBeNull();
  });

  it('is idempotent: a retried job replaces its chunks', async () => {
    const job = await queuedDocument(fixture('report.pdf'), MIME_TYPES.pdf);
    await processIngestJob(deps, job);
    const first = await chunksOf(job);
    await processIngestJob(deps, job);
    const second = await chunksOf(job);
    expect(second).toEqual(first);
  });

  it('fails with a user-safe message and no retry when the file is unreadable', async () => {
    const job = await queuedDocument(fixture('protected.pdf'), MIME_TYPES.pdf);
    await expect(processIngestJob(deps, job)).resolves.toBeUndefined();
    expect(await statusOf(job)).toMatchObject({
      status: 'failed',
      stage: 'failed',
      errorMessage: INGEST_MESSAGES.passwordProtected,
    });
    expect(await chunksOf(job)).toEqual([]);
  });

  it('applies the page limit from config', async () => {
    const job = await queuedDocument(fixture('report.pdf'), MIME_TYPES.pdf);
    const limited = { ...deps, config: loadServerConfig({ ...baseEnv, PDF_MAX_PAGES: '1' }) };
    await processIngestJob(limited, job);
    expect(await statusOf(job)).toMatchObject({
      status: 'failed',
      errorMessage: INGEST_MESSAGES.tooManyPages(2, 1),
    });
  });

  it('stores a generic message and rethrows an unexpected error, so pg-boss retries', async () => {
    const job = await queuedDocument();
    const failing = {
      ...deps,
      pipeline: () => Promise.reject(new Error('worker ran out of memory')),
    };
    await expect(processIngestJob(failing, job)).rejects.toThrow('worker ran out of memory');
    expect(await statusOf(job)).toMatchObject({
      status: 'failed',
      errorMessage: INGESTION_FAILED_MESSAGE,
    });
    // The retry succeeds and clears the failure.
    await processIngestJob(deps, job);
    expect(await statusOf(job)).toMatchObject({ status: 'ready', errorMessage: null });
  });

  it('reports a damaged DOCX with its own message', async () => {
    const job = await queuedDocument(Buffer.from([0x00, 0x01]), MIME_TYPES.docx);
    await processIngestJob(deps, job);
    expect(await statusOf(job)).toMatchObject({
      status: 'failed',
      errorMessage: INGEST_MESSAGES.unreadableDocx,
    });
  });

  it('skips a job whose document was deleted', async () => {
    const job = await queuedDocument();
    await db.withUser(job.userId, (tx) =>
      tx.query('DELETE FROM documents WHERE id = $1', [job.documentId]),
    );
    await expect(processIngestJob(deps, job)).resolves.toBeUndefined();
  });

  it("can't touch another user's version through a forged payload", async () => {
    const job = await queuedDocument();
    const other = await createTestUser(db);
    await processIngestJob(deps, { ...job, userId: other.id });
    expect(await statusOf(job)).toMatchObject({ status: 'queued' });
    expect(await chunksOf(job)).toEqual([]);
  });
});

describe('startWorker', () => {
  it('processes queued jobs and stops cleanly', async () => {
    const job = await queuedDocument();
    const worker = await startWorker({ config, logger: silentLogger, db, queue });
    await db.withUser(job.userId, (tx) => queue.sendIngest(tx, job));
    let status = await statusOf(job);
    for (let i = 0; i < 50 && status?.status !== 'ready'; i++) {
      await sleep(100);
      status = await statusOf(job);
    }
    expect(status?.status).toBe('ready');
    expect((await chunksOf(job))[0]?.content).toBe('The tenant pays rent monthly.');
    await expect(worker.stop()).resolves.toBeUndefined();
  });
});
