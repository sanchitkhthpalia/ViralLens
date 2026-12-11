import type { UserTx } from '../db';

export interface Conversation {
  id: string;
  title: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface ConversationRow {
  id: string;
  title: string | null;
  created_at: Date;
  updated_at: Date;
}

const toConversation = (r: ConversationRow): Conversation => ({
  id: r.id,
  title: r.title,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export async function createConversation(tx: UserTx, title: string | null): Promise<Conversation> {
  const { rows } = await tx.query<ConversationRow>(
    `INSERT INTO conversations (user_id, title) VALUES ($1, $2)
     RETURNING id, title, created_at, updated_at`,
    [tx.userId, title],
  );
  const row = rows[0];
  if (!row) throw new Error('createConversation: no row returned');
  return toConversation(row);
}

export async function listConversations(tx: UserTx): Promise<Conversation[]> {
  const { rows } = await tx.query<ConversationRow>(
    `SELECT id, title, created_at, updated_at FROM conversations ORDER BY updated_at DESC, id`,
  );
  return rows.map(toConversation);
}

export async function getConversation(tx: UserTx, id: string): Promise<Conversation | null> {
  const { rows } = await tx.query<ConversationRow>(
    'SELECT id, title, created_at, updated_at FROM conversations WHERE id = $1',
    [id],
  );
  return rows[0] ? toConversation(rows[0]) : null;
}

export interface StoredClaim {
  text: string;
  citations: number[];
  conflictGroup: number | null;
}

export interface StoredCitation {
  ordinal: number;
  chunkId: string | null;
  versionId: string | null;
  documentId: string | null;
  documentName: string | null;
  versionNumber: number | null;
  uploadedAt: Date | null;
  quote: string | null;
  locator: Record<string, unknown>;
  /** The cited version has been replaced by a newer one. */
  superseded: boolean;
  /** support: backs a claim. nearby: a closest passage shown with an abstained answer. */
  kind: 'support' | 'nearby';
}

export interface StoredMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status: 'complete' | 'abstained' | 'removed';
  claims: StoredClaim[] | null;
  citations: StoredCitation[];
  createdAt: Date;
}

interface MessageRow {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status: 'complete' | 'abstained' | 'removed';
  claims: StoredClaim[] | null;
  created_at: Date;
}

interface CitationRow {
  message_id: string;
  ordinal: number;
  chunk_id: string | null;
  version_id: string | null;
  document_id: string | null;
  document_name: string | null;
  version_number: number | null;
  uploaded_at: Date | null;
  quote: string | null;
  locator: Record<string, unknown>;
  superseded: boolean;
  kind: 'support' | 'nearby';
}

async function withCitations(tx: UserTx, rows: MessageRow[]): Promise<StoredMessage[]> {
  const ids = rows.map((r) => r.id);
  const citations =
    ids.length === 0
      ? []
      : (
          await tx.query<CitationRow>(
            `SELECT c.message_id, c.ordinal, c.chunk_id, c.version_id, c.document_id,
                    c.document_name, c.version_number, c.uploaded_at, c.quote, c.locator,
                    coalesce(NOT v.is_current, false) AS superseded, c.kind
             FROM citations c
             LEFT JOIN document_versions v ON v.id = c.version_id
             WHERE c.message_id = ANY ($1::uuid[]) ORDER BY c.ordinal`,
            [ids],
          )
        ).rows;
  return rows.map((r) => ({
    id: r.id,
    role: r.role,
    content: r.content,
    status: r.status,
    claims: r.claims,
    createdAt: r.created_at,
    citations: citations
      .filter((c) => c.message_id === r.id)
      .map((c) => ({
        ordinal: c.ordinal,
        chunkId: c.chunk_id,
        versionId: c.version_id,
        documentId: c.document_id,
        documentName: c.document_name,
        versionNumber: c.version_number,
        uploadedAt: c.uploaded_at,
        quote: c.quote,
        locator: c.locator,
        superseded: c.superseded,
        kind: c.kind,
      })),
  }));
}

/** All messages of a conversation, oldest first, with their citations. */
export async function listMessages(tx: UserTx, conversationId: string): Promise<StoredMessage[]> {
  const { rows } = await tx.query<MessageRow>(
    `SELECT id, role, content, status, claims, created_at FROM messages
     WHERE conversation_id = $1 ORDER BY created_at, role DESC, id`,
    [conversationId],
  );
  return withCitations(tx, rows);
}

/**
 * The most recent messages, oldest first, for rewriting a follow-up
 * question. Removed answers are left out: their text is gone.
 */
export async function recentTurns(
  tx: UserTx,
  conversationId: string,
  limit: number,
): Promise<{ role: 'user' | 'assistant'; content: string }[]> {
  const { rows } = await tx.query<{ role: 'user' | 'assistant'; content: string }>(
    `SELECT role, content FROM (
       SELECT role, content, created_at, id FROM messages
       WHERE conversation_id = $1 AND status <> 'removed'
       ORDER BY created_at DESC, role ASC, id DESC
       LIMIT $2
     ) recent ORDER BY created_at, role DESC, id`,
    [conversationId, limit],
  );
  return rows;
}

export interface NewCitation {
  ordinal: number;
  chunkId: string;
  quote: string;
  locator: Record<string, unknown>;
  kind: 'support' | 'nearby';
}

export interface NewExchange {
  conversationId: string;
  question: string;
  answer: {
    content: string;
    status: 'complete' | 'abstained';
    claims: StoredClaim[] | null;
    citations: NewCitation[];
  };
}

/**
 * Saves a question and its answer. Citation details (document, version,
 * name, upload date) are copied from the cited chunk, so they can't come
 * from anywhere but the user's own rows. Returns the ordinals of citations
 * whose chunk no longer exists (deleted while the answer was being made);
 * the caller must not save an answer that relies on them.
 */
export async function saveExchange(
  tx: UserTx,
  input: NewExchange,
): Promise<{ question: StoredMessage; answer: StoredMessage } | { missing: number[] }> {
  const chunkIds = [...new Set(input.answer.citations.map((c) => c.chunkId))];
  if (chunkIds.length > 0) {
    const { rows } = await tx.query<{ id: string }>(
      'SELECT id FROM chunks WHERE id = ANY ($1::uuid[]) FOR SHARE',
      [chunkIds],
    );
    const present = new Set(rows.map((r) => r.id));
    const missing = input.answer.citations
      .filter((c) => !present.has(c.chunkId))
      .map((c) => c.ordinal);
    if (missing.length > 0) return { missing };
  }

  // The question is a moment older than the answer, so they sort in order.
  const question = await tx.query<{ id: string }>(
    `INSERT INTO messages (user_id, conversation_id, role, content, status, created_at)
     VALUES ($1, $2, 'user', $3, 'complete', clock_timestamp()) RETURNING id`,
    [tx.userId, input.conversationId, input.question],
  );
  const answer = await tx.query<{ id: string }>(
    `INSERT INTO messages (user_id, conversation_id, role, content, status, claims, created_at)
     VALUES ($1, $2, 'assistant', $3, $4, $5::jsonb, clock_timestamp()) RETURNING id`,
    [
      tx.userId,
      input.conversationId,
      input.answer.content,
      input.answer.status,
      input.answer.claims === null ? null : JSON.stringify(input.answer.claims),
    ],
  );
  const answerId = answer.rows[0]?.id;
  const questionId = question.rows[0]?.id;
  if (!answerId || !questionId) throw new Error('saveExchange: no message row returned');

  if (input.answer.citations.length > 0) {
    await tx.query(
      `INSERT INTO citations (user_id, message_id, ordinal, chunk_id, version_id, document_id,
         document_name, version_number, uploaded_at, quote, locator, kind)
       SELECT $1, $2, n.ordinal, c.id, c.version_id, c.document_id, d.title, v.version_number,
              v.created_at, n.quote, n.locator, n.kind
       FROM jsonb_to_recordset($3::jsonb)
         AS n(ordinal int, chunk_id uuid, quote text, locator jsonb, kind text)
       JOIN chunks c ON c.id = n.chunk_id
       JOIN document_versions v ON v.id = c.version_id AND v.user_id = c.user_id
       JOIN documents d ON d.id = c.document_id AND d.user_id = c.user_id`,
      [
        tx.userId,
        answerId,
        JSON.stringify(
          input.answer.citations.map((c) => ({
            ordinal: c.ordinal,
            chunk_id: c.chunkId,
            quote: c.quote,
            locator: c.locator,
            kind: c.kind,
          })),
        ),
      ],
    );
  }
  await tx.query(
    `UPDATE conversations SET updated_at = now(),
       title = COALESCE(title, left($2, 80))
     WHERE id = $1`,
    [input.conversationId, input.question],
  );

  const { rows } = await tx.query<MessageRow>(
    `SELECT id, role, content, status, claims, created_at FROM messages
     WHERE id = ANY ($1::uuid[]) ORDER BY created_at`,
    [[questionId, answerId]],
  );
  const [savedQuestion, savedAnswer] = await withCitations(tx, rows);
  if (!savedQuestion || !savedAnswer) throw new Error('saveExchange: messages not found');
  return { question: savedQuestion, answer: savedAnswer };
}
