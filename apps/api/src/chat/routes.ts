import { conversations, isUuid, quotas, type Db } from '@docchat/db';
import {
  askRequestSchema,
  CHAT_MESSAGES,
  createConversationRequestSchema,
  type AnswerEvent,
  type CitationLocatorDto,
  type ConversationDto,
  type ConversationListResponse,
  type ConversationResponse,
  type ErrorResponse,
  type Logger,
  type MessageDto,
  type ServerConfig,
} from '@docchat/shared';
import express, { type Response } from 'express';
import { getAuth, requireAuth } from '../auth/require-auth';
import type { SessionCookie } from '../auth/session-cookie';
import type { LLM } from '@docchat/llm';
import { answerQuestion, type AnswerDeps } from './answer';

export interface ChatDeps {
  db: Db;
  config: ServerConfig;
  logger: Logger;
  cookie: SessionCookie;
  llm: LLM;
  search: AnswerDeps['search'];
}

export const toConversationDto = (c: conversations.Conversation): ConversationDto => ({
  id: c.id,
  title: c.title,
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
});

export const toMessageDto = (m: conversations.StoredMessage): MessageDto => ({
  id: m.id,
  role: m.role,
  content: m.content,
  status: m.status,
  claims: m.claims,
  createdAt: m.createdAt.toISOString(),
  citations: m.citations.map((c) => ({
    ordinal: c.ordinal,
    documentId: c.documentId,
    versionId: c.versionId,
    chunkId: c.chunkId,
    documentName: c.documentName,
    versionNumber: c.versionNumber,
    uploadedAt: c.uploadedAt?.toISOString() ?? null,
    quote: c.quote,
    locator: 'kind' in c.locator ? (c.locator as unknown as CitationLocatorDto) : null,
    superseded: c.superseded,
    kind: c.kind,
  })),
});

function sendError(
  res: Response,
  status: number,
  error: string,
  code?: string,
  resetAt?: Date,
): void {
  const body: ErrorResponse = {
    error,
    ...(code ? { code } : {}),
    ...(resetAt ? { resetAt: resetAt.toISOString() } : {}),
  };
  res.status(status).json(body);
}

/** Midnight UTC tonight, when the daily LLM cap resets. */
const nextUtcMidnight = (now = new Date()) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));

/** Writes one server-sent event. */
function sendEvent(res: Response, event: AnswerEvent): void {
  res.write(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
}

export function conversationsRouter(deps: ChatDeps): express.Router {
  const { db, config, logger } = deps;
  const router = express.Router();
  router.use(requireAuth(db, deps.cookie));

  router.post('/', async (req, res) => {
    const parsed = createConversationRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      sendError(res, 400, 'The request could not be read.');
      return;
    }
    const conversation = await db.withUser(getAuth(req).userId, (tx) =>
      conversations.createConversation(tx, parsed.data.title ?? null),
    );
    res.status(201).json({ conversation: toConversationDto(conversation) });
  });

  router.get('/', async (req, res) => {
    const list = await db.withUser(getAuth(req).userId, (tx) =>
      conversations.listConversations(tx),
    );
    const body: ConversationListResponse = { conversations: list.map(toConversationDto) };
    res.json(body);
  });

  router.get('/:id', async (req, res) => {
    const id = req.params.id;
    const found = isUuid(id)
      ? await db.withUser(getAuth(req).userId, async (tx) => {
          const conversation = await conversations.getConversation(tx, id);
          return conversation
            ? { conversation, messages: await conversations.listMessages(tx, id) }
            : null;
        })
      : null;
    if (!found) {
      sendError(res, 404, CHAT_MESSAGES.conversationNotFound);
      return;
    }
    const body: ConversationResponse = {
      conversation: toConversationDto(found.conversation),
      messages: found.messages.map(toMessageDto),
    };
    res.json(body);
  });

  /**
   * Asks a question. Checks that come before any work (the conversation,
   * the quotas, the LLM's configuration) answer with JSON. After that the
   * reply is a stream of server-sent events: progress, then the verified
   * answer, or an error message. Unverified text is never sent.
   */
  router.post('/:id/messages', async (req, res) => {
    const userId = getAuth(req).userId;
    const conversationId = req.params.id;
    const parsed = askRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      sendError(res, 400, 'Please type a question of up to 2,000 characters.');
      return;
    }
    if (!deps.llm.configured) {
      sendError(res, 503, CHAT_MESSAGES.notConfigured, 'llm_not_configured');
      return;
    }
    const gate = isUuid(conversationId)
      ? await db.withUser(userId, async (tx) => {
          if (!(await conversations.getConversation(tx, conversationId))) return 'not_found';
          // The daily cap first, so a question that can't be answered isn't counted.
          if ((await quotas.llmCallsLeft(tx, config.DAILY_LLM_CALL_CAP)) === 0) return 'daily';
          const taken = await quotas.takeQuestion(tx, config.QUESTIONS_PER_HOUR);
          return taken.allowed ? 'ok' : taken.resetAt;
        })
      : 'not_found';
    if (gate === 'not_found') {
      sendError(res, 404, CHAT_MESSAGES.conversationNotFound);
      return;
    }
    if (gate === 'daily') {
      sendError(res, 429, CHAT_MESSAGES.dailyLimit, 'quota_daily', nextUtcMidnight());
      return;
    }
    if (gate instanceof Date) {
      sendError(
        res,
        429,
        CHAT_MESSAGES.questionsPerHour(config.QUESTIONS_PER_HOUR, gate),
        'quota_questions',
        gate,
      );
      return;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'private, no-store, no-transform',
      connection: 'keep-alive',
      // Tells proxies (nginx, Render) not to buffer the stream.
      'x-accel-buffering': 'no',
    });
    res.flushHeaders();

    // Stop LLM calls if the client goes away.
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort(new Error('client closed the connection'));
    });

    try {
      const outcome = await answerQuestion(
        { db, llm: deps.llm, search: deps.search, config, logger },
        {
          userId,
          conversationId,
          question: parsed.data.content,
          documentIds: parsed.data.documentIds,
          signal: abort.signal,
          onProgress: (stage) => sendEvent(res, { event: 'progress', data: { stage } }),
        },
      );
      if (outcome.kind === 'answer') {
        sendEvent(res, {
          event: 'answer',
          data: { question: toMessageDto(outcome.question), answer: toMessageDto(outcome.answer) },
        });
      } else {
        sendEvent(res, { event: 'error', data: { code: outcome.code, error: outcome.message } });
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        logger.error('answer failed', {
          conversationId,
          error: error instanceof Error ? error.name : 'UnknownError',
        });
        sendEvent(res, {
          event: 'error',
          data: { code: 'answer_failed', error: CHAT_MESSAGES.failed },
        });
      }
    }
    res.end();
  });

  return router;
}
