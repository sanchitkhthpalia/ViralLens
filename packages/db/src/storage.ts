import type { UserTx } from './db';

/**
 * Where file bytes live. Kept small so an S3 implementation could be added:
 * it would write objects under the version id. Deleting a Postgres-stored
 * file needs no method here, because the rows cascade with the version. An
 * external store would add a delete that runs after commit (CLAUDE.md,
 * Deletion).
 */
export interface Storage {
  put(tx: UserTx, versionId: string, bytes: Buffer): Promise<void>;
  /** The file's bytes, or null if missing or another user's. */
  get(tx: UserTx, versionId: string): Promise<Buffer | null>;
}

/** Stores bytes in document_files, under the same RLS as every other user table. */
export const postgresStorage: Storage = {
  async put(tx, versionId, bytes) {
    await tx.query(
      'INSERT INTO document_files (version_id, user_id, content, size_bytes) VALUES ($1, $2, $3, $4)',
      [versionId, tx.userId, bytes, bytes.length],
    );
  },
  async get(tx, versionId) {
    const { rows } = await tx.query<{ content: Buffer }>(
      'SELECT content FROM document_files WHERE version_id = $1',
      [versionId],
    );
    return rows[0]?.content ?? null;
  },
};
