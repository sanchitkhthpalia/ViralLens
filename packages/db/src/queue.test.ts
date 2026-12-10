import { randomUUID } from 'node:crypto';
import { silentLogger, type IngestJob } from '@docchat/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testAppUrl } from '../test/env';
import { sleep } from '../test/helpers';
import { createDb } from './db';
import { startQueue, type Queue } from './queue';

const db = createDb(testAppUrl, { applicationName: 'docchat-test', max: 3 });
let queue: Queue;
const QUEUE = 'ingest-test-db';

beforeAll(async () => {
  queue = await startQueue({
    connectionString: testAppUrl,
    applicationName: 'docchat-test-queue',
    supervise: false,
    logger: silentLogger,
    pollingIntervalSeconds: 0.5,
    queueName: QUEUE,
  });
});

afterAll(async () => {
  await queue.stop();
  await db.close();
});

const newJob = (): IngestJob => ({
  userId: randomUUID(),
  documentId: randomUUID(),
  versionId: randomUUID(),
  ingestionJobId: randomUUID(),
});

async function jobsFor(versionId: string) {
  return db.withUser(randomUUID(), async (tx) => {
    const { rows } = await tx.query<{ id: string; data: Record<string, unknown>; state: string }>(
      "SELECT id, data, state FROM pgboss.job WHERE name = $2 AND data->>'versionId' = $1",
      [versionId, QUEUE],
    );
    return rows;
  });
}

describe('queue', () => {
  it('stores a job sent in a committed transaction, with IDs only', async () => {
    const job = newJob();
    await db.withUser(job.userId, (tx) => queue.sendIngest(tx, job));
    const rows = await jobsFor(job.versionId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(job.ingestionJobId);
    expect(Object.keys(rows[0]?.data ?? {}).sort()).toEqual(
      ['documentId', 'ingestionJobId', 'userId', 'versionId'].sort(),
    );
  });

  it('drops a job sent in a transaction that rolls back', async () => {
    const job = newJob();
    await expect(
      db.withUser(job.userId, async (tx) => {
        await queue.sendIngest(tx, job);
        throw new Error('upload failed');
      }),
    ).rejects.toThrow('upload failed');
    expect(await jobsFor(job.versionId)).toEqual([]);
  });

  it('refuses a payload with anything but the four IDs', async () => {
    const job = { ...newJob(), filename: 'secret-plans.pdf' } as IngestJob;
    await expect(db.withUser(job.userId, (tx) => queue.sendIngest(tx, job))).rejects.toThrow();
  });

  it('delivers jobs to the worker handler', async () => {
    const received: IngestJob[] = [];
    const job = newJob();
    await queue.workIngest(1, (payload) => {
      if (payload.versionId === job.versionId) {
        received.push(payload);
      }
      return Promise.resolve();
    });
    await db.withUser(job.userId, (tx) => queue.sendIngest(tx, job));
    for (let i = 0; i < 40 && received.length === 0; i++) {
      await sleep(100);
    }
    expect(received).toEqual([job]);
  });

  it('leaves the app role unable to bypass RLS after pg-boss created its tables', async () => {
    await expect(db.assertSafeRole()).resolves.toBeUndefined();
  });
});
