import {
  INGEST_QUEUE,
  ingestJobSchema,
  SUMMARY_QUEUE,
  summaryJobSchema,
  type IngestJob,
  type Logger,
  type SummaryJob,
} from '@docchat/shared';
import { PgBoss } from 'pg-boss';
import type { UserTx } from './db';

export interface QueueOptions {
  /** The app role's connection string (APP_DATABASE_URL). */
  connectionString: string;
  applicationName: string;
  /** Run pg-boss maintenance (deleting old jobs). The worker does; the api doesn't. */
  supervise: boolean;
  logger: Logger;
  /** Seconds between polls for new jobs (pg-boss default 2). Tests lower it. */
  pollingIntervalSeconds?: number;
  /**
   * Tests only: a queue of their own, so a worker in one test file doesn't
   * wait behind jobs that other files enqueued. Defaults to INGEST_QUEUE.
   * The summary queue is named after it.
   */
  queueName?: string;
}

export interface Queue {
  /**
   * Enqueues an ingestion job inside the caller's transaction, so the job
   * exists exactly when the document rows do.
   */
  sendIngest(tx: UserTx, job: IngestJob): Promise<string>;
  /**
   * Enqueues a summary job, inside the caller's transaction if one is given.
   * startAfter delays it, for when the daily LLM cap is used up.
   */
  sendSummary(job: SummaryJob, options?: { tx?: UserTx; startAfter?: Date }): Promise<string>;
  /** Runs handler for summary jobs, one at a time in this process. */
  workSummary(handler: (job: SummaryJob) => Promise<void>): Promise<void>;
  /** Runs handler for ingestion jobs, at most `concurrency` at a time in this process. */
  workIngest(concurrency: number, handler: (job: IngestJob) => Promise<void>): Promise<void>;
  /** Stops this process taking jobs and waits for running ones. */
  stopWorking(): Promise<void>;
  stop(): Promise<void>;
}

// Ingestion jobs. Completed jobs are deleted after an hour: they hold only
// IDs, and Phase 8 also deletes a document's jobs when the document goes.
const INGEST_QUEUE_OPTIONS = {
  retryLimit: 2,
  retryDelay: 30,
  retryBackoff: true,
  // A long scanned PDF with OCR can take a while on a small host.
  expireInSeconds: 30 * 60,
  deleteAfterSeconds: 60 * 60,
} as const;

// Summaries. A busy LLM is retried; a used-up daily cap is handled by the
// job itself, which queues a new job for the next day.
const SUMMARY_QUEUE_OPTIONS = {
  retryLimit: 3,
  retryDelay: 60,
  retryBackoff: true,
  expireInSeconds: 5 * 60,
  deleteAfterSeconds: 60 * 60,
} as const;

export async function startQueue(options: QueueOptions): Promise<Queue> {
  const boss = new PgBoss({
    connectionString: options.connectionString,
    application_name: options.applicationName,
    schema: 'pgboss',
    // The schema exists (migration 0006). pg-boss creates its tables in it.
    createSchema: false,
    migrate: true,
    supervise: options.supervise,
    schedule: false,
    max: 3,
  });
  // pg-boss reports background errors as events. Without a listener an
  // 'error' event would crash the process. Log the code only.
  boss.on('error', (error: Error & { code?: string }) => {
    options.logger.error('queue error', { error: error.name, code: error.code ?? null });
  });
  await boss.start();
  const queueName = options.queueName ?? INGEST_QUEUE;
  const summaryQueueName = options.queueName ? `${options.queueName}-summary` : SUMMARY_QUEUE;
  if (!(await boss.getQueue(queueName))) {
    await boss.createQueue(queueName, INGEST_QUEUE_OPTIONS);
  }
  if (!(await boss.getQueue(summaryQueueName))) {
    await boss.createQueue(summaryQueueName, SUMMARY_QUEUE_OPTIONS);
  }
  const inTx = (tx: UserTx) => ({
    executeSql: async (text: string, values: unknown[]) => {
      const result = await tx.query(text, values);
      return { rows: result.rows };
    },
  });

  return {
    async sendIngest(tx, job) {
      const data = ingestJobSchema.parse(job);
      // The ingestion_jobs row and the pg-boss job share one id.
      const id = await boss.send(queueName, data, {
        id: data.ingestionJobId,
        db: inTx(tx),
      });
      if (!id) {
        throw new Error('queue: send returned no job id');
      }
      return id;
    },
    async workIngest(concurrency, handler) {
      await boss.work<unknown>(
        queueName,
        {
          batchSize: 1,
          localConcurrency: concurrency,
          ...(options.pollingIntervalSeconds !== undefined
            ? { pollingIntervalSeconds: options.pollingIntervalSeconds }
            : {}),
        },
        async ([job]) => {
          if (!job) {
            return;
          }
          await handler(ingestJobSchema.parse(job.data));
        },
      );
    },
    async sendSummary(job, sendOptions = {}) {
      const data = summaryJobSchema.parse(job);
      const id = await boss.send(summaryQueueName, data, {
        ...(sendOptions.tx ? { db: inTx(sendOptions.tx) } : {}),
        ...(sendOptions.startAfter ? { startAfter: sendOptions.startAfter } : {}),
      });
      if (!id) {
        throw new Error('queue: send returned no job id');
      }
      return id;
    },
    async workSummary(handler) {
      await boss.work<unknown>(
        summaryQueueName,
        {
          batchSize: 1,
          localConcurrency: 1,
          ...(options.pollingIntervalSeconds !== undefined
            ? { pollingIntervalSeconds: options.pollingIntervalSeconds }
            : {}),
        },
        async ([job]) => {
          if (!job) {
            return;
          }
          await handler(summaryJobSchema.parse(job.data));
        },
      );
    },
    async stopWorking() {
      await Promise.all([
        boss.offWork(queueName, { wait: true }),
        boss.offWork(summaryQueueName, { wait: true }),
      ]);
    },
    async stop() {
      await boss.stop({ graceful: true, timeout: 10_000 });
    },
  };
}
