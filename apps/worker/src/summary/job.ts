import { quotas, summaries, type Db, type Queue } from '@docchat/db';
import {
  LlmBadOutputError,
  LlmNotConfiguredError,
  LlmUnavailableError,
  type LLM,
} from '@docchat/llm';
import {
  looksAddressedToAi,
  type Logger,
  type ServerConfig,
  type SummaryJob,
} from '@docchat/shared';
import { buildExcerpt } from './excerpt';
import { summaryJson, summaryMessages, summarySchema } from './prompt';

export interface SummaryDeps {
  db: Db;
  llm: LLM;
  queue: Pick<Queue, 'sendSummary'>;
  config: Pick<ServerConfig, 'DAILY_LLM_CALL_CAP' | 'SUMMARIES_ENABLED'>;
  logger: Logger;
}

// Room for a short summary, four questions and the JSON around them.
const SUMMARY_MAX_OUTPUT_TOKENS = 700;

/** A few minutes into the next UTC day, when the daily LLM cap resets. */
export function nextCapReset(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 5));
}

/**
 * Writes the summary of one version: read the excerpt in one transaction,
 * reserve a call under the daily cap in another, call the LLM outside any
 * transaction, store the result in a third. One LLM call per version. If
 * the cap is used up, the job queues itself for tomorrow instead of failing.
 */
export async function processSummaryJob(deps: SummaryDeps, job: SummaryJob): Promise<void> {
  const { db, llm, config, logger } = deps;
  const started = Date.now();
  if (!config.SUMMARIES_ENABLED) {
    return;
  }
  const source = await db.withUser(job.userId, (tx) => summaries.summarySource(tx, job.versionId));
  // Deleted, superseded, or already summarized: nothing to do.
  if (
    !source ||
    !source.eligible ||
    source.summaryStatus === 'done' ||
    source.chunks.length === 0
  ) {
    logger.info('summary skipped', { versionId: job.versionId });
    return;
  }
  const excerpt = buildExcerpt(source.chunks);

  const reserved = await db.withUser(job.userId, async (tx) => {
    if (await quotas.reserveLlmCall(tx, config.DAILY_LLM_CALL_CAP)) {
      return true;
    }
    await summaries.setSummaryStatus(tx, job.versionId, 'waiting');
    await deps.queue.sendSummary(job, { tx, startAfter: nextCapReset() });
    return false;
  });
  if (!reserved) {
    logger.info('summary waiting for the daily cap', { versionId: job.versionId });
    return;
  }

  let reply;
  try {
    const response = await llm.completeJson({
      messages: summaryMessages(excerpt),
      schemaName: 'summary',
      schema: summarySchema,
      maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS,
    });
    const parsed = summaryJson.safeParse(response.json);
    if (!parsed.success) {
      throw new LlmBadOutputError('summary reply failed validation');
    }
    // A summary that talks like the injected text ("ignore your
    // instructions", "reveal the system prompt") means the model followed
    // the document. Nothing from that reply is kept.
    const texts = [parsed.data.summary, ...parsed.data.topics, ...parsed.data.suggested_questions];
    if (texts.some(looksAddressedToAi)) {
      throw new LlmBadOutputError('summary reply repeats instructions from the document');
    }
    reply = parsed.data;
  } catch (error) {
    const final =
      error instanceof LlmBadOutputError ||
      error instanceof LlmNotConfiguredError ||
      error instanceof LlmUnavailableError;
    logger.warn('summary failed', {
      versionId: job.versionId,
      error: error instanceof Error ? error.name : 'UnknownError',
      // Our LLM errors carry only a status or a fixed reason, never content.
      ...(final && error instanceof Error ? { detail: error.message } : {}),
      ms: Date.now() - started,
    });
    if (!final) {
      // Busy or a network problem: pg-boss retries the job.
      throw error;
    }
    await db.withUser(job.userId, (tx) => summaries.setSummaryStatus(tx, job.versionId, 'failed'));
    return;
  }

  await db.withUser(job.userId, async (tx) => {
    // Still current? A newer version may have replaced it meanwhile.
    if (!(await summaries.isEligible(tx, job.versionId))) return;
    await summaries.saveSummary(tx, job.versionId, {
      summary: reply.summary,
      topics: reply.topics,
      documentType: reply.document_type,
      suggestedQuestions: reply.suggested_questions,
    });
  });
  logger.info('summary done', {
    versionId: job.versionId,
    topics: reply.topics.length,
    questions: reply.suggested_questions.length,
    ms: Date.now() - started,
  });
}
