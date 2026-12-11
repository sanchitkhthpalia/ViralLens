import type { UserTx } from '../db';

export interface NewChunk {
  content: string;
  contentType: 'text' | 'table';
  pageStart: number | null;
  pageEnd: number | null;
  locator: object;
  boxMap: unknown[] | null;
  headingPath: string[];
  tokenCount: number;
  /** Unit-length vector, EMBEDDING_DIMENSIONS long. */
  embedding: number[];
}

// Rows per INSERT. Box maps make rows large, so keep each statement modest.
const BATCH = 100;

/**
 * Replaces all chunks of a version. Deleting first makes a retried
 * ingestion job produce the same rows instead of duplicates.
 */
export async function replaceChunks(
  tx: UserTx,
  input: { documentId: string; versionId: string; chunks: NewChunk[] },
): Promise<void> {
  await tx.query('DELETE FROM chunks WHERE version_id = $1', [input.versionId]);
  for (let offset = 0; offset < input.chunks.length; offset += BATCH) {
    const rows = input.chunks.slice(offset, offset + BATCH).map((c, i) => ({
      chunk_index: offset + i,
      content: c.content,
      content_type: c.contentType,
      page_start: c.pageStart,
      page_end: c.pageEnd,
      locator: c.locator,
      box_map: c.boxMap,
      heading_path: c.headingPath,
      token_count: c.tokenCount,
      embedding: c.embedding,
    }));
    await tx.query(
      `INSERT INTO chunks (user_id, document_id, version_id, chunk_index, content, content_type,
         page_start, page_end, locator, box_map, heading_path, token_count, embedding)
       SELECT $1, $2, $3, r.chunk_index, r.content, r.content_type, r.page_start, r.page_end,
              r.locator, r.box_map, r.heading_path, r.token_count, r.embedding::text::vector
       FROM jsonb_to_recordset($4::jsonb) AS r(
         chunk_index int, content text, content_type text, page_start int, page_end int,
         locator jsonb, box_map jsonb, heading_path text[], token_count int, embedding jsonb)`,
      [tx.userId, input.documentId, input.versionId, JSON.stringify(rows)],
    );
  }
}

export interface StoredChunk {
  chunkIndex: number;
  content: string;
  contentType: 'text' | 'table';
  pageStart: number | null;
  pageEnd: number | null;
  locator: Record<string, unknown>;
  boxMap: unknown[] | null;
  headingPath: string[];
  tokenCount: number;
}

export async function listChunks(tx: UserTx, versionId: string): Promise<StoredChunk[]> {
  const { rows } = await tx.query<{
    chunk_index: number;
    content: string;
    content_type: 'text' | 'table';
    page_start: number | null;
    page_end: number | null;
    locator: Record<string, unknown>;
    box_map: unknown[] | null;
    heading_path: string[];
    token_count: number;
  }>(
    `SELECT chunk_index, content, content_type, page_start, page_end, locator, box_map,
            heading_path, token_count
     FROM chunks WHERE version_id = $1 ORDER BY chunk_index`,
    [versionId],
  );
  return rows.map((r) => ({
    chunkIndex: r.chunk_index,
    content: r.content,
    contentType: r.content_type,
    pageStart: r.page_start,
    pageEnd: r.page_end,
    locator: r.locator,
    boxMap: r.box_map,
    headingPath: r.heading_path,
    tokenCount: r.token_count,
  }));
}
