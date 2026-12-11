import { createHash, randomBytes } from 'node:crypto';
import { chunks, documents, type Db, type UserTx } from '@docchat/db';
import { passageText, type Embedder } from '@docchat/models';

export interface SeedPassage {
  heading: string[];
  text: string;
  /** PDF: page and boxes. DOCX/TXT: section locator. Defaults to page 1, no boxes. */
  locator?: Record<string, unknown>;
  pageStart?: number | null;
  boxMap?: unknown[] | null;
}

/**
 * Stores a ready document with embedded chunks, as ingestion would. With
 * `version: 2`, version 1 gets `previous` and becomes superseded.
 */
export async function seedDocument(
  db: Db,
  embedder: Embedder,
  userId: string,
  title: string,
  passages: SeedPassage[],
): Promise<{ documentId: string; versionId: string }> {
  const vectors = await embedder.embedDocuments(
    passages.map((p) => passageText({ headingPath: p.heading, content: p.text })),
  );
  return db.withUser(userId, async (tx: UserTx) => {
    const ids = await documents.createDocument(tx, {
      title,
      filename: `${title}.pdf`,
      mimeType: 'application/pdf',
      sizeBytes: 1,
      sha256: createHash('sha256').update(randomBytes(8)).digest(),
    });
    await tx.query("UPDATE document_versions SET status = 'ready' WHERE id = $1", [ids.versionId]);
    await chunks.replaceChunks(tx, {
      ...ids,
      chunks: passages.map((p, i) => ({
        content: p.text,
        contentType: 'text' as const,
        pageStart: p.pageStart === undefined ? 1 : p.pageStart,
        pageEnd: p.pageStart === undefined ? 1 : p.pageStart,
        locator: p.locator ?? { kind: 'page', pageStart: 1, pageEnd: 1 },
        boxMap: p.boxMap ?? null,
        headingPath: p.heading,
        tokenCount: Math.ceil(p.text.length / 4),
        embedding: vectors[i] ?? [],
      })),
    });
    return ids;
  });
}
