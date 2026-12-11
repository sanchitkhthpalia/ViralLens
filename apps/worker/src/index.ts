import {
  chunks,
  documents,
  ingestion,
  postgresStorage,
  type Db,
  type Queue,
  type Storage,
} from '@docchat/db';
import { passageText, sharedEmbedder, type Embedder } from '@docchat/models';
import type { IngestJob, Logger, ServerConfig } from '@docchat/shared';
import { IngestError } from './ingest/errors';
import { runPipeline } from './ingest/pipeline';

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

// Write progress at most this often; the UI polls about once a second.
const PROGRESS_INTERVAL_MS = 500;

export interface IngestDeps {
  db: Db;
  logger: Logger;
  config: ServerConfig;
  storage?: Storage;
  /** Defaults to runPipeline. Tests pass a failing one. */
  pipeline?: typeof runPipeline;
  /** Defaults to the process-wide embedder for EMBEDDING_MODEL. */
  embedder?: Embedder;
}

// Chunks per progress update while embedding.
const EMBED_GROUP = 32;

/**
 * Handles one ingestion job: read the file in one transaction, parse and
 * chunk outside any transaction, then replace the version's chunks and mark
 * it ready in another. Safe to retry: chunks are replaced, not appended.
 * Failures the user can act on (IngestError) are not retried.
 */
export async function processIngestJob(deps: IngestDeps, job: IngestJob): Promise<void> {
  const { db, logger, config } = deps;
  const storage = deps.storage ?? postgresStorage;
  const started = Date.now();
  const txOptions = { timeoutMs: INGESTION_TX_TIMEOUT_MS };

  const input = await db.withUser(
    job.userId,
    async (tx) => {
      if (!(await ingestion.markRunning(tx, job.ingestionJobId, job.versionId))) {
        return null;
      }
      const version = await documents.getVersion(tx, job.documentId, job.versionId);
      const bytes = version ? await storage.get(tx, version.id) : null;
      return version && bytes ? { mimeType: version.mimeType, bytes } : null;
    },
    txOptions,
  );
  if (!input) {
    // The document was deleted after the job was queued, or the payload
    // doesn't match its owner.
    logger.info('ingest skipped', { jobId: job.ingestionJobId, reason: 'gone' });
    return;
  }

  let lastProgress = 0;
  try {
    const result = await (deps.pipeline ?? runPipeline)(input.bytes, input.mimeType, {
      ocrEnabled: config.OCR_ENABLED,
      ocrDpi: config.OCR_DPI,
      maxPages: config.PDF_MAX_PAGES,
      maxOcrPages: config.OCR_MAX_PAGES,
      chunk: {
        targetTokens: config.CHUNK_TARGET_TOKENS,
        maxTokens: config.CHUNK_MAX_TOKENS,
        overlapTokens: config.CHUNK_OVERLAP_TOKENS,
      },
      onProgress: async (progress) => {
        const now = Date.now();
        if (
          now - lastProgress < PROGRESS_INTERVAL_MS &&
          progress.pagesDone !== progress.pagesTotal
        ) {
          return;
        }
        lastProgress = now;
        await db.withUser(job.userId, (tx) =>
          ingestion.updateProgress(tx, job.ingestionJobId, progress),
        );
      },
    });

    // Embedding starts only now, after parsing has finished and the PDF
    // reader has stopped the OCR engine, so the two models are never in
    // memory together in this job.
    const embedder = deps.embedder ?? sharedEmbedder(config.EMBEDDING_MODEL);
    const embeddings: number[][] = [];
    for (let i = 0; i < result.chunks.length; i += EMBED_GROUP) {
      const group = result.chunks.slice(i, i + EMBED_GROUP);
      embeddings.push(...(await embedder.embedDocuments(group.map(passageText))));
      // For this stage the counts are chunks, not pages.
      await db.withUser(job.userId, (tx) =>
        ingestion.updateProgress(tx, job.ingestionJobId, {
          stage: 'indexing',
          pagesDone: embeddings.length,
          pagesTotal: result.chunks.length,
        }),
      );
    }

    await db.withUser(
      job.userId,
      async (tx) => {
        await ingestion.updateProgress(tx, job.ingestionJobId, {
          stage: 'saving',
          pagesDone: result.pageCount ?? 0,
          pagesTotal: result.pageCount,
        });
        await chunks.replaceChunks(tx, {
          documentId: job.documentId,
          versionId: job.versionId,
          chunks: result.chunks.map((chunk, i) => ({
            ...chunk,
            embedding: embeddings[i] ?? [],
          })),
        });
        await ingestion.markDone(tx, job.ingestionJobId, job.versionId, result.pageCount);
      },
      txOptions,
    );
    logger.info('ingest done', {
      jobId: job.ingestionJobId,
      chunks: result.chunks.length,
      pages: result.pageCount,
      ocrPages: result.ocrPages.length,
      ms: Date.now() - started,
    });
  } catch (error) {
    const known = error instanceof IngestError;
    logger.warn('ingest failed', {
      jobId: job.ingestionJobId,
      error: error instanceof Error ? error.name : 'UnknownError',
      reason: known ? error.reason : null,
      ms: Date.now() - started,
    });
    await db.withUser(job.userId, (tx) =>
      ingestion.markFailed(
        tx,
        job.ingestionJobId,
        job.versionId,
        known ? error.userMessage : INGESTION_FAILED_MESSAGE,
      ),
    );
    if (!known) {
      // Possibly temporary (database, memory): pg-boss retries, and a retry
      // sets the status back to processing.
      throw error;
    }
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
  await queue.workIngest(config.INGESTION_CONCURRENCY, (job) =>
    processIngestJob({ db, logger, config }, job),
  );
  logger.info('worker started', { concurrency: config.INGESTION_CONCURRENCY });
  return {
    async stop() {
      await queue.stopWorking();
      logger.info('worker stopped');
    },
  };
}
