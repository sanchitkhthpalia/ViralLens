import {
  chunks,
  documents,
  ingestion,
  postgresStorage,
  type Db,
  type Queue,
  type Storage,
  summaries,
  type UserTx,
  versions,
} from '@docchat/db';
import { createLlm, type LLM } from '@docchat/llm';
import { passageText, sharedEmbedder, type Embedder } from '@docchat/models';
import {
  bestVersionMatch,
  looksAddressedToAi,
  type IngestJob,
  type Logger,
  type ServerConfig,
} from '@docchat/shared';
import { IngestError } from './ingest/errors';
import { runPipeline } from './ingest/pipeline';
import { processSummaryJob } from './summary/job';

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
  /** Queues the summary after ingestion. Without it, no summary is queued. */
  queue?: Pick<Queue, 'sendSummary'>;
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
      // By id alone: a merge can move the version to another document after
      // the job was queued.
      const version = await documents.getVersionById(tx, job.versionId);
      const bytes = version ? await storage.get(tx, version.id) : null;
      return version && bytes
        ? { mimeType: version.mimeType, filename: version.filename, bytes }
        : null;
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

    const saved = await db.withUser(
      job.userId,
      async (tx) => {
        // Locks the document's versions. Null if the document was deleted
        // while this job ran.
        const family = await versions.lockFamily(tx, job.versionId);
        if (!family) {
          return null;
        }
        await ingestion.updateProgress(tx, job.ingestionJobId, {
          stage: 'saving',
          pagesDone: result.pageCount ?? 0,
          pagesTotal: result.pageCount,
        });
        await chunks.replaceChunks(tx, {
          documentId: family.documentId,
          versionId: job.versionId,
          chunks: result.chunks.map((chunk, i) => ({
            ...chunk,
            embedding: embeddings[i] ?? [],
          })),
        });
        await ingestion.markDone(tx, job.ingestionJobId, job.versionId, result.pageCount);
        // The switch happens here, in the same transaction as the chunks:
        // until now the previous version stayed current and searchable.
        const switched = await versions.makeCurrent(tx, job.versionId, {
          keepFiles: config.VERSION_HISTORY_ENABLED,
        });
        if (family.versions.length === 1) {
          await refreshSuggestion(tx, family.documentId, input.filename);
        }
        await summaries.setMentionsAi(
          tx,
          job.versionId,
          result.chunks.some((chunk) => looksAddressedToAi(chunk.content)),
        );
        // Queued in this transaction, so it exists exactly when the chunks do.
        if (config.SUMMARIES_ENABLED && deps.queue && switched.current) {
          await summaries.setSummaryStatus(tx, job.versionId, 'pending');
          await deps.queue.sendSummary({ userId: job.userId, versionId: job.versionId }, { tx });
        }
        return switched;
      },
      txOptions,
    );
    if (!saved) {
      logger.info('ingest skipped', { jobId: job.ingestionJobId, reason: 'gone' });
      return;
    }
    logger.info('ingest done', {
      jobId: job.ingestionJobId,
      current: saved.current,
      superseded: saved.superseded.length,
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
 * A new document's content is known now, so check again whether it is
 * probably a new version of another document. Content can add a suggestion
 * the file name missed, or remove one the name suggested wrongly.
 */
async function refreshSuggestion(tx: UserTx, documentId: string, filename: string): Promise<void> {
  const doc = await documents.getDocument(tx, documentId);
  if (!doc) {
    return;
  }
  const candidates = await versions.versionCandidates(tx, documentId);
  await versions.setSuggestion(
    tx,
    documentId,
    bestVersionMatch({ title: doc.title, filename }, candidates),
  );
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
  llm,
}: WorkerOptions & { llm?: LLM }): Promise<WorkerHandle> {
  await queue.workIngest(config.INGESTION_CONCURRENCY, (job) =>
    processIngestJob({ db, logger, config, queue }, job),
  );
  if (config.SUMMARIES_ENABLED) {
    const summaryLlm = llm ?? createLlm(config);
    await queue.workSummary((job) =>
      processSummaryJob({ db, llm: summaryLlm, queue, config, logger }, job),
    );
  }
  logger.info('worker started', {
    concurrency: config.INGESTION_CONCURRENCY,
    summaries: config.SUMMARIES_ENABLED,
  });
  return {
    async stop() {
      await queue.stopWorking();
      logger.info('worker stopped');
    },
  };
}
