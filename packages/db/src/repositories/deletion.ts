import { isUuid, type UserTx } from '../db';

// Hard deletes. Each runs in the caller's withUser transaction, so either
// everything goes or nothing does. File bytes live in Postgres
// (document_files), so they go in the same transaction; there is no other
// store to clean up afterwards.

/**
 * Deletes this user's pg-boss jobs that match. Job payloads hold only ids,
 * but a deleted document should leave no trace, so its jobs go too, in any
 * state. pg-boss 12 has no archive table: finished jobs stay in pgboss.job
 * until its maintenance deletes them, so this covers the "archive" as well.
 * The queue tables don't exist until pg-boss has started once.
 */
async function deleteJobs(
  tx: UserTx,
  match: { documentId: string; versionIds: string[] } | 'all',
): Promise<number> {
  const { rows } = await tx.query<{ exists: boolean }>(
    "SELECT to_regclass('pgboss.job') IS NOT NULL AS exists",
  );
  if (!rows[0]?.exists) return 0;
  const result =
    match === 'all'
      ? await tx.query("DELETE FROM pgboss.job WHERE data->>'userId' = $1", [tx.userId])
      : await tx.query(
          `DELETE FROM pgboss.job
           WHERE data->>'userId' = $1
             AND (data->>'documentId' = $2 OR data->>'versionId' = ANY ($3::text[]))`,
          [tx.userId, match.documentId, match.versionIds],
        );
  return result.rowCount ?? 0;
}

export interface DeletePreview {
  versions: number;
  /** Stored file bytes that will be freed. */
  bytes: number;
  /** Answers whose text will be replaced with the removal marker. */
  answers: number;
}

/** What deleteDocument would remove, for the confirmation. Null if not found. */
export async function deletePreview(tx: UserTx, documentId: string): Promise<DeletePreview | null> {
  if (!isUuid(documentId)) return null;
  const { rows } = await tx.query<{ versions: number; bytes: string; answers: number }>(
    `SELECT
       (SELECT count(*)::int FROM document_versions WHERE document_id = d.id) AS versions,
       (SELECT coalesce(sum(f.size_bytes), 0) FROM document_files f
          JOIN document_versions v ON v.id = f.version_id
        WHERE v.document_id = d.id) AS bytes,
       (SELECT count(DISTINCT c.message_id)::int FROM citations c
          JOIN messages m ON m.id = c.message_id
        WHERE m.status <> 'removed'
          AND (c.document_id = d.id OR c.version_id IN
                (SELECT id FROM document_versions WHERE document_id = d.id))) AS answers
     FROM documents d WHERE d.id = $1`,
    [documentId],
  );
  const row = rows[0];
  return row ? { versions: row.versions, bytes: Number(row.bytes), answers: row.answers } : null;
}

export interface DeletedDocument {
  versions: number;
  bytes: number;
  removedMessages: number;
  jobs: number;
}

/**
 * Deletes a document with all its versions, file bytes, chunks, embeddings
 * and jobs. Every answer that cited it loses its text, which is replaced
 * by `removedText`, and its citations, so no quote from the document
 * survives. Returns null if the document doesn't exist for this user.
 */
export async function deleteDocument(
  tx: UserTx,
  documentId: string,
  removedText: string,
): Promise<DeletedDocument | null> {
  if (!isUuid(documentId)) return null;
  const doc = await tx.query('SELECT id FROM documents WHERE id = $1 FOR UPDATE', [documentId]);
  if (doc.rowCount !== 1) return null;

  const { rows: versionRows } = await tx.query<{ id: string; bytes: string | null }>(
    `SELECT v.id, f.size_bytes AS bytes FROM document_versions v
     LEFT JOIN document_files f ON f.version_id = v.id
     WHERE v.document_id = $1`,
    [documentId],
  );
  const versionIds = versionRows.map((r) => r.id);

  // Answers that cited any version of the document. A citation keeps its
  // document and version ids after a version is superseded, so this also
  // finds answers from older versions.
  const removed = await tx.query<{ id: string }>(
    `UPDATE messages SET content = $3, status = 'removed', claims = NULL
     WHERE id IN (
       SELECT message_id FROM citations
       WHERE document_id = $1 OR version_id = ANY ($2::uuid[])
     )
     RETURNING id`,
    [documentId, versionIds, removedText],
  );
  const removedIds = removed.rows.map((r) => r.id);
  // All citations of those answers: the answer text is gone, so citations
  // to other documents have nothing left to support.
  await tx.query('DELETE FROM citations WHERE message_id = ANY ($1::uuid[])', [removedIds]);

  const jobs = await deleteJobs(tx, { documentId, versionIds });
  // Cascades to versions, files, chunks (with their embeddings) and
  // ingestion progress rows.
  await tx.query('DELETE FROM documents WHERE id = $1', [documentId]);

  return {
    versions: versionIds.length,
    bytes: versionRows.reduce((sum, r) => sum + Number(r.bytes ?? 0), 0),
    removedMessages: removedIds.length,
    jobs,
  };
}

/**
 * Deletes the user and everything they own: sessions, documents, files,
 * chunks, conversations, messages, citations, quota events and queue jobs.
 * Every user-owned table references users with ON DELETE CASCADE, directly
 * or through its parent.
 */
export async function deleteAccount(tx: UserTx): Promise<{ jobs: number }> {
  const jobs = await deleteJobs(tx, 'all');
  await tx.query('DELETE FROM users WHERE id = $1', [tx.userId]);
  return { jobs };
}
