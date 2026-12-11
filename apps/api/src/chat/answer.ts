import { conversations, quotas, type Db } from '@docchat/db';
import {
  CHAT_MESSAGES,
  type AnswerStage,
  type ChatErrorCode,
  type Logger,
  type ServerConfig,
} from '@docchat/shared';
import type { ZodType } from 'zod';
import {
  LlmBusyError,
  LlmNotConfiguredError,
  type ChatMessage,
  type JsonSchema,
  type LLM,
} from '@docchat/llm';
import type { SearchHit, SearchOptions, SearchResult } from '../retrieval/search';
import {
  ANSWER_SYSTEM_PROMPT,
  answerJson,
  answerSchema,
  answerUserPrompt,
  REWRITE_SYSTEM_PROMPT,
  rewriteJson,
  rewriteSchema,
  rewriteUserPrompt,
  SUPPORT_SYSTEM_PROMPT,
  supportJson,
  supportSchema,
  supportUserPrompt,
  type PromptChunk,
} from './prompts';
import { MAX_REWRITE_TURNS, needsRewrite } from './rewrite';
import { conflictGroups, locatorFor, verifyClaims, type VerifiedClaim } from './verify';

// Closest passages kept with an abstained answer, and how much of each.
const NEARBY_PASSAGES = 3;
const NEARBY_CHARS = 280;

/** Where the opening of text ends: at most max characters, cut at a word. */
function openingEnd(text: string, max: number): number {
  if (text.length <= max) return text.length;
  const space = text.lastIndexOf(' ', max);
  return space > max / 2 ? space : max;
}

export interface AnswerDeps {
  db: Db;
  llm: LLM;
  search: (userId: string, query: string, options: SearchOptions) => Promise<SearchResult>;
  config: Pick<
    ServerConfig,
    'DAILY_LLM_CALL_CAP' | 'LLM_CONTEXT_TOKENS' | 'LLM_MAX_OUTPUT_TOKENS' | 'SUPPORT_CHECK_ENABLED'
  >;
  logger: Logger;
}

export interface AnswerInput {
  userId: string;
  conversationId: string;
  question: string;
  documentIds?: readonly string[] | undefined;
  signal?: AbortSignal | undefined;
  onProgress: (stage: AnswerStage) => void;
}

export type AnswerOutcome =
  | {
      kind: 'answer';
      question: conversations.StoredMessage;
      answer: conversations.StoredMessage;
    }
  | { kind: 'error'; code: ChatErrorCode; message: string };

/** Thrown inside the flow to end it with a message for the user. */
class AnswerStop extends Error {
  constructor(
    readonly code: ChatErrorCode,
    readonly userMessage: string,
  ) {
    super(code);
  }
}

/** The best hits that fit the token budget; always at least one. */
export function selectContext(hits: readonly SearchHit[], budget: number): SearchHit[] {
  const selected: SearchHit[] = [];
  let used = 0;
  for (const hit of hits) {
    if (selected.length > 0 && used + hit.tokenCount > budget) continue;
    selected.push(hit);
    used += hit.tokenCount;
  }
  return selected;
}

/**
 * Answers one question. Order matters for the rules in CLAUDE.md:
 * database work happens in short withUser transactions, and every LLM call
 * happens between them, never inside one. Each LLM call first reserves one
 * call under the global daily cap.
 */
export async function answerQuestion(deps: AnswerDeps, input: AnswerInput): Promise<AnswerOutcome> {
  const { db, llm, config, logger } = deps;
  const started = Date.now();
  const log: Record<string, number | string | boolean | null> = {
    conversationId: input.conversationId,
  };

  const callLlm = async <T>(
    schemaName: string,
    schema: JsonSchema,
    parser: ZodType<T>,
    messages: ChatMessage[],
    retries: number,
  ): Promise<T | null> => {
    for (let attempt = 0; attempt <= retries; attempt++) {
      const reserved = await db.withUser(input.userId, (tx) =>
        quotas.reserveLlmCall(tx, config.DAILY_LLM_CALL_CAP),
      );
      if (!reserved) throw new AnswerStop('quota_daily', CHAT_MESSAGES.dailyLimit);
      const t0 = Date.now();
      const reply = await llm.completeJson({
        messages,
        schemaName,
        schema,
        maxOutputTokens: config.LLM_MAX_OUTPUT_TOKENS,
        signal: input.signal,
      });
      log[`${schemaName}Ms`] = Date.now() - t0;
      log[`${schemaName}PromptTokens`] = reply.usage?.promptTokens ?? null;
      log[`${schemaName}OutputTokens`] = reply.usage?.completionTokens ?? null;
      const parsed = parser.safeParse(reply.json);
      if (parsed.success) return parsed.data;
      log[`${schemaName}Invalid`] = attempt + 1;
    }
    return null;
  };

  try {
    // 1. Rewrite a follow-up into a standalone query, from at most 3 messages.
    let query = input.question;
    const turns = await db.withUser(input.userId, (tx) =>
      conversations.recentTurns(tx, input.conversationId, MAX_REWRITE_TURNS),
    );
    if (turns.length > 0 && needsRewrite(input.question)) {
      input.onProgress('rewriting');
      const rewritten = await callLlm(
        'rewrite',
        rewriteSchema,
        rewriteJson,
        [
          { role: 'system', content: REWRITE_SYSTEM_PROMPT },
          { role: 'user', content: rewriteUserPrompt(turns, input.question) },
        ],
        0,
      );
      // An unusable rewrite falls back to the question as asked.
      query = rewritten?.question ?? input.question;
      log.rewritten = rewritten !== null;
      log.rewriteTurns = turns.length;
    }

    // 2. Retrieve. Weak evidence abstains without calling the generator.
    input.onProgress('searching');
    const result = await deps.search(input.userId, query, { documentIds: input.documentIds });
    log.hits = result.hits.length;
    log.topRelevance = result.topRelevance;
    log.scoreKind = result.scoreKind;
    log.searchMs = result.timings.embedMs + result.timings.dbMs + result.timings.rerankMs;
    if (!result.confident) {
      log.outcome = 'abstain_retrieval';
      return await save(deps, input, { kind: 'abstain', nearby: result.hits }, log, started);
    }

    // 3. Generate structured claims from the chunks, wrapped as untrusted data.
    const context = selectContext(result.hits, config.LLM_CONTEXT_TOKENS);
    const byHandle = new Map(context.map((hit, i) => [`C${i + 1}`, hit]));
    const promptChunks: PromptChunk[] = [...byHandle].map(([handle, hit]) => ({
      handle,
      content: hit.content,
    }));
    log.contextChunks = context.length;
    input.onProgress('generating');
    const reply = await callLlm(
      'answer',
      answerSchema,
      answerJson,
      [
        { role: 'system', content: ANSWER_SYSTEM_PROMPT },
        { role: 'user', content: answerUserPrompt(query, promptChunks) },
      ],
      1,
    );
    if (!reply) throw new AnswerStop('answer_failed', CHAT_MESSAGES.failed);
    log.claims = reply.claims.length;
    log.insufficientEvidence = reply.insufficient_evidence;

    // 4. Verify every quote against its chunk.
    input.onProgress('checking citations');
    const verified = verifyClaims(reply, byHandle);
    let claims = verified.claims;
    log.citationsChecked = verified.citationsChecked;
    log.citationsFailed = verified.citationsFailed;
    log.citationsAddressedToAi = verified.citationsAddressedToAi;

    // 5. Optional: one batched call asks whether each quote supports its claim.
    if (config.SUPPORT_CHECK_ENABLED && claims.length > 0) {
      input.onProgress('checking support');
      claims = await checkSupport(claims, callLlm);
      log.claimsAfterSupport = claims.length;
    }

    log.claimsKept = claims.length;
    if (claims.length === 0) {
      log.outcome = 'abstain_verification';
      return await save(deps, input, { kind: 'abstain', nearby: result.hits }, log, started);
    }
    log.outcome = 'answer';
    return await save(
      deps,
      input,
      { kind: 'claims', claims, partial: reply.insufficient_evidence },
      log,
      started,
    );
  } catch (error) {
    if (error instanceof AnswerStop) {
      log.outcome = error.code;
      logger.info('answer stopped', { ...log, ms: Date.now() - started });
      return { kind: 'error', code: error.code, message: error.userMessage };
    }
    if (error instanceof LlmBusyError) {
      logger.warn('answer failed', { ...log, error: error.name, ms: Date.now() - started });
      return { kind: 'error', code: 'llm_busy', message: CHAT_MESSAGES.busy };
    }
    if (error instanceof LlmNotConfiguredError) {
      return { kind: 'error', code: 'llm_not_configured', message: CHAT_MESSAGES.notConfigured };
    }
    throw error;
  }
}

type CallLlm = <T>(
  schemaName: string,
  schema: JsonSchema,
  parser: ZodType<T>,
  messages: ChatMessage[],
  retries: number,
) => Promise<T | null>;

/**
 * Keeps a citation only if the model says its quote supports the claim,
 * and a claim only if one of its citations survives. A missing or invalid
 * reply keeps nothing: the check fails closed.
 */
async function checkSupport(claims: VerifiedClaim[], callLlm: CallLlm): Promise<VerifiedClaim[]> {
  const items = claims.flatMap((claim) =>
    claim.citations.map((citation) => ({ claim: claim.text, quote: citation.quote })),
  );
  const reply = await callLlm(
    'support',
    supportSchema,
    supportJson,
    [
      { role: 'system', content: SUPPORT_SYSTEM_PROMPT },
      { role: 'user', content: supportUserPrompt(items) },
    ],
    0,
  );
  const supported = new Set((reply?.results ?? []).filter((r) => r.supported).map((r) => r.index));
  let item = 0;
  return claims.flatMap((claim) => {
    const citations = claim.citations.filter(() => supported.has(item++));
    return citations.length > 0 ? [{ ...claim, citations }] : [];
  });
}

type Draft =
  | { kind: 'abstain'; nearby: readonly SearchHit[] }
  | { kind: 'claims'; claims: VerifiedClaim[]; partial: boolean };

/** Builds the answer from verified claims only and saves it with the question. */
async function save(
  deps: AnswerDeps,
  input: AnswerInput,
  draft: Draft,
  log: Record<string, number | string | boolean | null>,
  started: number,
): Promise<AnswerOutcome> {
  input.onProgress('saving');
  let claims = draft.kind === 'claims' ? draft.claims : [];
  let nearby = draft.kind === 'abstain' ? draft.nearby : [];
  // Two tries: a cited document can be deleted while the answer is made.
  for (let attempt = 0; attempt < 2; attempt++) {
    const built = buildAnswer(claims, draft.kind === 'claims' && draft.partial, nearby);
    const saved = await deps.db.withUser(input.userId, (tx) =>
      conversations.saveExchange(tx, {
        conversationId: input.conversationId,
        question: input.question,
        answer: built,
      }),
    );
    if ('question' in saved) {
      deps.logger.info('answer done', {
        ...log,
        messageId: saved.answer.id,
        citations: saved.answer.citations.length,
        ms: Date.now() - started,
      });
      return { kind: 'answer', question: saved.question, answer: saved.answer };
    }
    const gone = new Set(
      built.citations.filter((c) => saved.missing.includes(c.ordinal)).map((c) => c.chunkId),
    );
    claims = claims
      .map((claim) => ({
        ...claim,
        citations: claim.citations.filter((c) => !gone.has(c.chunk.chunkId)),
      }))
      .filter((claim) => claim.citations.length > 0);
    nearby = nearby.filter((hit) => !gone.has(hit.chunkId));
  }
  throw new Error('saveExchange kept finding deleted chunks');
}

/**
 * The text the user sees: an optional notice we write ourselves, then each
 * verified claim followed by its citation numbers. Nothing from the model
 * appears here except the text of claims that passed verification.
 */
export function buildAnswer(
  claims: readonly VerifiedClaim[],
  partial: boolean,
  nearby: readonly SearchHit[] = [],
): conversations.NewExchange['answer'] {
  if (claims.length === 0) {
    // The closest passages search found, so the user can see what came
    // nearest. Their own text, shown to them; nothing from the model.
    const citations = nearby.slice(0, NEARBY_PASSAGES).map((hit, i) => {
      const end = openingEnd(hit.content, NEARBY_CHARS);
      return {
        ordinal: i + 1,
        chunkId: hit.chunkId,
        quote: hit.content.slice(0, end),
        locator: { ...locatorFor(hit, 0, end) },
        kind: 'nearby' as const,
      };
    });
    return { content: CHAT_MESSAGES.abstain, status: 'abstained', claims: null, citations };
  }
  const groups = conflictGroups(claims);
  const ordinals = new Map<string, number>();
  const citations: conversations.NewCitation[] = [];
  const stored = claims.map((claim) => {
    const numbers = claim.citations.map((c) => {
      const key = `${c.chunk.chunkId}\u0000${c.quote}`;
      let ordinal = ordinals.get(key);
      if (ordinal === undefined) {
        ordinal = ordinals.size + 1;
        ordinals.set(key, ordinal);
        citations.push({
          ordinal,
          chunkId: c.chunk.chunkId,
          quote: c.quote,
          locator: { ...c.locator },
          kind: 'support',
        });
      }
      return ordinal;
    });
    return { text: claim.text, citations: numbers, conflictGroup: groups.get(claim.index) ?? null };
  });
  const notice = groups.size > 0 ? CHAT_MESSAGES.conflict : partial ? CHAT_MESSAGES.partial : null;
  const body = stored
    .map((c) => `${c.text} ${c.citations.map((n) => `[${n}]`).join('')}`)
    .join(' ');
  return {
    content: notice ? `${notice}\n\n${body}` : body,
    status: 'complete',
    claims: stored,
    citations,
  };
}
