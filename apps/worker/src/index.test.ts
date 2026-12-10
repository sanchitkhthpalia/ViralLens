import { randomUUID } from 'node:crypto';
import {
  createDb,
  documents,
  ingestion,
  postgresStorage,
  startQueue,
  type Queue,
} from '@docchat/db';
import { createTestUser, sleep, testAppUrl } from '@docchat/db/testing';
import { loadServerConfig, silentLogger, type IngestJob } from '@docchat/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { processIngestJob, startWorker } from './index';

const config = loadServerConfig({ APP_DATABASE_URL: testAppUrl, SESSION_SECRET: 'x'.repeat(32) });
const db = createDb(testAppUrl, { applicationName: 'docchat-worker-test', max: 3 });
let queue: Queue;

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
});

/** Creates a document with a queued version, as an upload does, without enqueueing it. */
async function queuedDocument(): Promise<IngestJob> {
  const user = await createTestUser(db);
  return db.withUser(user.id, async (tx) => {
    const { documentId, versionId } = await documents.createDocument(tx, {
      title: 'Notes',
      filename: 'notes.txt',
      mimeType: 'text/plain',
      sizeBytes: 5,
      sha256: Buffer.alloc(32),
    });
    await postgresStorage.put(tx, versionId, Buffer.from('hello'));
    const ingestionJobId = randomUUID();
    await ingestion.createJob(tx, { id: ingestionJobId, versionId });
    return { userId: user.id, documentId, versionId, ingestionJobId };
  });
}

const statusOf = (job: IngestJob) =>
  db.withUser(job.userId, (tx) => documents.getIngestionStatus(tx, job.documentId));

describe('processIngestJob', () => {
  it('marks a queued version ready', async () => {
    const job = await queuedDocument();
    expect(await statusOf(job)).toMatchObject({ status: 'queued', stage: 'queued' });
    await processIngestJob(db, silentLogger, job);
    expect(await statusOf(job)).toMatchObject({ status: 'ready', stage: 'done' });
  });

  it('skips a job whose document was deleted', async () => {
    const job = await queuedDocument();
    await db.withUser(job.userId, (tx) =>
      tx.query('DELETE FROM documents WHERE id = $1', [job.documentId]),
    );
    await expect(processIngestJob(db, silentLogger, job)).resolves.toBeUndefined();
  });

  it("can't touch another user's version through a forged payload", async () => {
    const job = await queuedDocument();
    const other = await createTestUser(db);
    await processIngestJob(db, silentLogger, { ...job, userId: other.id });
    expect(await statusOf(job)).toMatchObject({ status: 'queued' });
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
    await expect(worker.stop()).resolves.toBeUndefined();
  });
});
