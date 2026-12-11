import { z } from 'zod';

export const QUESTION_MAX_LENGTH = 2000;
export const CONVERSATION_TITLE_MAX_LENGTH = 200;

export const createConversationRequestSchema = z
  .object({ title: z.string().trim().min(1).max(CONVERSATION_TITLE_MAX_LENGTH).optional() })
  .strict();
export type CreateConversationRequest = z.infer<typeof createConversationRequestSchema>;

export const askRequestSchema = z
  .object({
    content: z.string().trim().min(1).max(QUESTION_MAX_LENGTH),
    /** Answer only from these documents. Omitted: all of the user's documents. */
    documentIds: z.array(z.uuid()).max(50).optional(),
  })
  .strict();
export type AskRequest = z.infer<typeof askRequestSchema>;

/** Everything the user reads about answering, in one place. */
export const CHAT_MESSAGES = {
  abstain: "I couldn't find this in your documents.",
  partial: "Your documents don't fully answer this. Here's what they do say.",
  conflict: "Your documents don't agree on this. Here's what each one says.",
  removed: '[Answer removed: source document was deleted]',
  questionsPerHour: (limit: number, resetAt: Date) =>
    `You've asked ${limit} questions in the last hour, which is the limit. You can ask again at ${resetAt.toISOString().slice(11, 16)} UTC.`,
  dailyLimit:
    'DocChat has used up its daily allowance for answering questions. It resets at midnight UTC. Your documents and chats are safe.',
  busy: 'The answering service is busy right now. Please try again in a minute.',
  notConfigured: "Answering isn't set up on this server yet.",
  failed: 'Something went wrong while answering. Please try again.',
  conversationNotFound: 'Conversation not found.',
} as const;

export type ChatErrorCode =
  'quota_questions' | 'quota_daily' | 'llm_busy' | 'llm_not_configured' | 'answer_failed';

/** A box on a page, normalized 0 to 1 from the top-left corner. */
export interface BoxDto {
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export type CitationLocatorDto =
  | { kind: 'page'; pageStart: number; pageEnd: number; boxes: BoxDto[] }
  | { kind: 'section'; section: string | null; paragraphStart: number; paragraphEnd: number };

export interface CitationDto {
  /** 1-based, as the answer text shows it: [1], [2]. */
  ordinal: number;
  /** Null once the document is deleted. */
  documentId: string | null;
  versionId: string | null;
  chunkId: string | null;
  documentName: string | null;
  versionNumber: number | null;
  /** When the cited version was uploaded. */
  uploadedAt: string | null;
  /** The exact text that supports the claim. Null once the document is deleted. */
  quote: string | null;
  locator: CitationLocatorDto | null;
  /**
   * A newer version of the document has replaced the cited one. Show it as
   * "from vN (superseded)" with the stored quote.
   */
  superseded: boolean;
  /**
   * support: backs a claim in the answer. nearby: with an abstained answer,
   * one of the closest passages search found, which didn't answer it.
   */
  kind: 'support' | 'nearby';
}

export interface ClaimDto {
  text: string;
  /** Ordinals of the citations that support it. */
  citations: number[];
  /** Claims with the same group number disagree with each other. */
  conflictGroup: number | null;
}

export type MessageStatus = 'complete' | 'abstained' | 'removed';

export interface MessageDto {
  id: string;
  role: 'user' | 'assistant';
  /** The question, or the answer text built from verified claims only. */
  content: string;
  status: MessageStatus;
  /** Assistant answers only: the verified claims. */
  claims: ClaimDto[] | null;
  citations: CitationDto[];
  createdAt: string;
}

export interface ConversationDto {
  id: string;
  title: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationListResponse {
  conversations: ConversationDto[];
}

export interface ConversationResponse {
  conversation: ConversationDto;
  messages: MessageDto[];
}

/** Server-sent events of POST /conversations/:id/messages, in order. */
export type AnswerStage =
  'rewriting' | 'searching' | 'generating' | 'checking citations' | 'checking support' | 'saving';

export type AnswerEvent =
  | { event: 'progress'; data: { stage: AnswerStage } }
  | { event: 'answer'; data: { question: MessageDto; answer: MessageDto } }
  | { event: 'error'; data: { code: ChatErrorCode; error: string } };
