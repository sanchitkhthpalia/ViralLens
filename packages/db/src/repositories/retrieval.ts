import type { UserTx } from '../db';

// Retrieval reads only current versions of the user's own documents. RLS
// limits every query here to tx.userId; current_chunks (a security_invoker
// view, so RLS still applies) limits it to current versions.

export interface CandidateQuery {
  /** Unit-length query embedding. */
  embedding: number[];
  /** The question as the user typed it, for keyword search. */
  text: string;
  /** Candidates per search method. */
  limit: number;
  /** Search only these documents. Omitted or empty: all of the user's documents. */
  documentIds?: readonly string[] | undefined;
}

export interface Candidates {
  /** Chunk ids nearest the query embedding, best first. */
  vector: string[];
  /** Chunk ids matching the query's words, best first. */
  keyword: string[];
}

/**
 * HNSW search settings for the vector query. Iterative scans (pgvector 0.8)
 * keep reading the index until `limit` rows pass every filter. Without them
 * the index returns ef_search nearest rows across all users first, and RLS
 * and the current-version filter can leave none of them. relaxed_order may
 * return rows slightly out of order, so the query sorts them again.
 */
const VECTOR_SETTINGS = [
  "SET LOCAL hnsw.iterative_scan = 'relaxed_order'",
  'SET LOCAL hnsw.ef_search = 100',
  // Index tuples read before giving up. A user's chunks can be a tiny
  // fraction of the table; this bounds the work for one query.
  'SET LOCAL hnsw.max_scan_tuples = 40000',
];

const vectorLiteral = (embedding: number[]) => `[${embedding.join(',')}]`;
const documentFilter = (ids: readonly string[] | undefined) =>
  ids && ids.length > 0 ? [...ids] : null;

/** Runs the vector and the keyword search. Fusion happens in the caller. */
export async function findCandidates(tx: UserTx, query: CandidateQuery): Promise<Candidates> {
  for (const statement of VECTOR_SETTINGS) {
    await tx.query(statement);
  }
  const docs = documentFilter(query.documentIds);

  const vector = await tx.query<{ id: string }>(
    `WITH nearest AS MATERIALIZED (
       SELECT c.id, c.embedding <=> $1::vector AS distance
       FROM current_chunks c
       WHERE c.embedding IS NOT NULL
         AND ($3::uuid[] IS NULL OR c.document_id = ANY ($3::uuid[]))
       ORDER BY c.embedding <=> $1::vector
       LIMIT $2
     )
     SELECT id FROM nearest ORDER BY distance, id`,
    [vectorLiteral(query.embedding), query.limit, docs],
  );

  // One tsquery per word, ORed. Punctuation at the ends of a word is
  // trimmed first: "INV-2024-0042?" would otherwise tokenize differently
  // from the same code in a document. Stop words give empty queries,
  // which tsquery_or drops.
  const keyword = await tx.query<{ id: string }>(
    `WITH q AS (
       SELECT tsquery_or_agg(
                plainto_tsquery('english',
                  regexp_replace(word, '^[[:punct:]]+|[[:punct:]]+$', '', 'g'))) AS query
       FROM regexp_split_to_table($1, '\\s+') AS word
     )
     SELECT c.id
     FROM q, current_chunks c
     WHERE q.query IS NOT NULL
       AND numnode(q.query) > 0
       AND c.tsv @@ q.query
       AND ($3::uuid[] IS NULL OR c.document_id = ANY ($3::uuid[]))
     ORDER BY ts_rank_cd(c.tsv, q.query, 32) DESC, c.id
     LIMIT $2`,
    [query.text, query.limit, docs],
  );

  return { vector: vector.rows.map((r) => r.id), keyword: keyword.rows.map((r) => r.id) };
}

export interface RetrievedChunk {
  chunkId: string;
  documentId: string;
  versionId: string;
  documentName: string;
  versionNumber: number;
  /** When this version was uploaded. */
  uploadedAt: Date;
  content: string;
  contentType: 'text' | 'table';
  pageStart: number | null;
  pageEnd: number | null;
  locator: Record<string, unknown>;
  boxMap: unknown[] | null;
  headingPath: string[];
  tokenCount: number;
  /** Cosine similarity to the query embedding, -1 to 1. */
  similarity: number;
}

/**
 * Loads the chunks with everything a citation needs. Ids that are not the
 * user's, or not in a current version, are left out.
 */
export async function loadChunks(
  tx: UserTx,
  chunkIds: readonly string[],
  embedding: number[],
): Promise<RetrievedChunk[]> {
  if (chunkIds.length === 0) {
    return [];
  }
  const { rows } = await tx.query<{
    id: string;
    document_id: string;
    version_id: string;
    title: string;
    version_number: number;
    uploaded_at: Date;
    content: string;
    content_type: 'text' | 'table';
    page_start: number | null;
    page_end: number | null;
    locator: Record<string, unknown>;
    box_map: unknown[] | null;
    heading_path: string[];
    token_count: number;
    similarity: number;
  }>(
    `SELECT c.id, c.document_id, c.version_id, d.title, v.version_number,
            v.created_at AS uploaded_at, c.content, c.content_type, c.page_start, c.page_end,
            c.locator, c.box_map, c.heading_path, c.token_count,
            1 - (c.embedding <=> $2::vector) AS similarity
     FROM chunks c
     JOIN document_versions v ON v.id = c.version_id AND v.user_id = c.user_id
     JOIN documents d ON d.id = c.document_id AND d.user_id = c.user_id
     WHERE c.id = ANY ($1::uuid[]) AND v.is_current`,
    [[...chunkIds], vectorLiteral(embedding)],
  );
  return rows.map((r) => ({
    chunkId: r.id,
    documentId: r.document_id,
    versionId: r.version_id,
    documentName: r.title,
    versionNumber: r.version_number,
    uploadedAt: r.uploaded_at,
    content: r.content,
    contentType: r.content_type,
    pageStart: r.page_start,
    pageEnd: r.page_end,
    locator: r.locator,
    boxMap: r.box_map,
    headingPath: r.heading_path,
    tokenCount: r.token_count,
    similarity: Number(r.similarity),
  }));
}
