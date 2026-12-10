import { ingestion, type Db, type Queue } from '@docchat/db';
import type { IngestJob, Logger, ServerConfig } from '@docchat/shared';

/**
 * withUser timeout for ingestion writes: hundreds of chunks with embeddings
 * go in one transaction, which the 10 s request default would cut off. Pass
 * it explicitly: withUser(id, fn, { timeoutMs }).
 */
export const INGESTION_TX_TIMEOUT_MS = 60_000;

/** Shown to the user when ingestion fails. Never includes parser output. */
export const INGESTION_FAILED_MESSAGE =
  "We couldn't process this file. Try uploading it again, or save it in another format.";

export interface WorkerHandle {
  stop(): Promise<void>;
}

export interface WorkerOptions {
  config: ServerConfig;
  logger: Logger;
  db: Db;
  queue: Queue;
}

/**
 * Handles one ingestion job. Phase 3 only moves the status from queued to
 * ready. Phase 4 parses, chunks and embeds between the two transactions,
 * outside any transaction.
 */
export async function processIngestJob(db: Db, logger: Logger, job: IngestJob): Promise<void> {
  const started = Date.now();
  const running = await db.withUser(
    job.userId,
    (tx) => ingestion.markRunning(tx, job.ingestionJobId, job.versionId),
    { timeoutMs: INGESTION_TX_TIMEOUT_MS },
  );
  if (!running) {
    // The document was deleted after the job was queued.
    logger.info('ingest skipped', { jobId: job.ingestionJobId, reason: 'gone' });
    return;
  }
  try {
    await db.withUser(
      job.userId,
      (tx) => ingestion.markDone(tx, job.ingestionJobId, job.versionId),
      { timeoutMs: INGESTION_TX_TIMEOUT_MS },
    );
    logger.info('ingest done', { jobId: job.ingestionJobId, ms: Date.now() - started });
  } catch (error) {
    logger.error('ingest failed', {
      jobId: job.ingestionJobId,
      error: error instanceof Error ? error.name : 'UnknownError',
    });
    // pg-boss retries the job; a retry sets the status back to processing.
    await db.withUser(job.userId, (tx) =>
      ingestion.markFailed(tx, job.ingestionJobId, job.versionId, INGESTION_FAILED_MESSAGE),
    );
    throw error;
  }
}

/**
 * Starts taking ingestion jobs. Runs as its own process (compose) or inside
 * the api process when RUN_WORKER_IN_API=true (the free host has no
 * always-on worker). The caller owns db and queue and closes them.
 */
export async function startWorker({
  config,
  logger,
  db,
  queue,
}: WorkerOptions): Promise<WorkerHandle> {
  await queue.workIngest(config.INGESTION_CONCURRENCY, (job) => processIngestJob(db, logger, job));
  logger.info('worker started', { concurrency: config.INGESTION_CONCURRENCY });
  return {
    async stop() {
      await queue.stopWorking();
      logger.info('worker stopped');
    },
  };
}
