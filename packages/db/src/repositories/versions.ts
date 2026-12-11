import type { SuggestionReason, VersionCandidate } from '@docchat/shared';
import { isUuid, type UserTx } from '../db';
import type { NewDocument } from './documents';

/**
 * Adds a version to an existing document. It is not current: the current
 * version stays searchable until this one has been ingested (makeCurrent).
 * Returns null if the document doesn't exist for this user.
 */
export async function createVersion(
  tx: UserTx,
  documentId: string,
  input: Omit<NewDocument, 'title'>,
): Promise<{ versionId: string; versionNumber: number } | null> {
  if (!isUuid(documentId)) return null;
  // Locks the document, so two uploads can't take the same number.
  const doc = await tx.query('SELECT id FROM documents WHERE id = $1 FOR UPDATE', [documentId]);
  if (doc.rowCount !== 1) return null;
  const { rows } = await tx.query<{ id: string; version_number: number }>(
    `INSERT INTO document_versions
       (user_id, document_id, version_number, is_current, status,
        original_filename, mime_type, size_bytes, sha256)
     SELECT $1, $2, coalesce(max(version_number), 0) + 1, false, 'queued', $3, $4, $5, $6
     FROM document_versions WHERE document_id = $2
     RETURNING id, version_number`,
    [tx.userId, documentId, input.filename, input.mimeType, input.sizeBytes, input.sha256],
  );
  const row = rows[0];
  if (!row) throw new Error('createVersion: no row returned');
  await tx.query('UPDATE documents SET updated_at = now() WHERE id = $1', [documentId]);
  return { versionId: row.id, versionNumber: row.version_number };
}

interface FamilyRow {
  id: string;
  document_id: string;
  version_number: number;
  is_current: boolean;
}

/**
 * Locks every version of the document that `versionId` belongs to, in a
 * fixed order. Returns them, or null if the version is gone (its document
 * was deleted). The worker calls this before saving chunks.
 */
export async function lockFamily(
  tx: UserTx,
  versionId: string,
): Promise<{ documentId: string; versions: FamilyRow[] } | null> {
  const { rows } = await tx.query<FamilyRow>(
    `SELECT id, document_id, version_number, is_current FROM document_versions
     WHERE document_id = (SELECT document_id FROM document_versions WHERE id = $1)
     ORDER BY version_number
     FOR UPDATE`,
    [versionId],
  );
  const documentId = rows.find((r) => r.id === versionId)?.document_id;
  return documentId ? { documentId, versions: rows } : null;
}

/** Drops a superseded version's chunks, and its file unless history is kept. */
async function retire(tx: UserTx, versionIds: string[], keepFiles: boolean): Promise<void> {
  if (versionIds.length === 0) return;
  await tx.query('DELETE FROM chunks WHERE version_id = ANY ($1::uuid[])', [versionIds]);
  if (!keepFiles) {
    await tx.query('DELETE FROM document_files WHERE version_id = ANY ($1::uuid[])', [versionIds]);
  }
}

export interface MakeCurrentResult {
  /** False when a newer version was already current; this one was retired instead. */
  current: boolean;
  superseded: string[];
}

/**
 * Called when a version has been ingested. In one transaction it becomes
 * current and the previous current version is retired, so there is never a
 * moment with no searchable version. If a newer version finished first,
 * this one is retired at once and the newer one stays current.
 */
export async function makeCurrent(
  tx: UserTx,
  versionId: string,
  options: { keepFiles: boolean },
): Promise<MakeCurrentResult> {
  const family = await lockFamily(tx, versionId);
  if (!family) return { current: false, superseded: [] };
  const target = family.versions.find((v) => v.id === versionId);
  const current = family.versions.find((v) => v.is_current);
  if (!target) return { current: false, superseded: [] };
  if (current?.id === target.id) return { current: true, superseded: [] };
  if (current && current.version_number > target.version_number) {
    await retire(tx, [target.id], options.keepFiles);
    return { current: false, superseded: [target.id] };
  }
  // Two statements: the unique index allows one current version at a time.
  if (current) {
    await tx.query('UPDATE document_versions SET is_current = false WHERE id = $1', [current.id]);
  }
  await tx.query('UPDATE document_versions SET is_current = true WHERE id = $1', [target.id]);
  await tx.query('UPDATE documents SET updated_at = now() WHERE id = $1', [family.documentId]);
  const superseded = current ? [current.id] : [];
  await retire(tx, superseded, options.keepFiles);
  return { current: true, superseded };
}

export type MergeResult =
  | { ok: true; versionId: string; versionNumber: number; madeCurrent: boolean }
  | { ok: false; reason: 'not_found' | 'same_document' | 'has_versions' };

/**
 * Makes a separately uploaded document a new version of another: its one
 * version moves to the target as the next version number, and the emptied
 * document is deleted. If the version is already ingested it becomes
 * current now; otherwise ingestion makes it current when it finishes. The
 * moved version's chunks follow it (ON UPDATE CASCADE). Answers that cited
 * it now point at the target document.
 */
export async function mergeInto(
  tx: UserTx,
  sourceId: string,
  targetId: string,
  options: { keepFiles: boolean },
): Promise<MergeResult> {
  if (!isUuid(sourceId) || !isUuid(targetId)) return { ok: false, reason: 'not_found' };
  if (sourceId === targetId) return { ok: false, reason: 'same_document' };
  // Fixed lock order, so two merges in opposite directions can't deadlock.
  const docs = await tx.query(
    'SELECT id FROM documents WHERE id = ANY ($1::uuid[]) ORDER BY id FOR UPDATE',
    [[sourceId, targetId]],
  );
  if (docs.rowCount !== 2) return { ok: false, reason: 'not_found' };
  const source = await tx.query<{ id: string; status: string }>(
    'SELECT id, status FROM document_versions WHERE document_id = $1 FOR UPDATE',
    [sourceId],
  );
  const moving = source.rows[0];
  if (!moving || source.rows.length !== 1) return { ok: false, reason: 'has_versions' };

  const { rows } = await tx.query<{ version_number: number }>(
    `UPDATE document_versions
     SET document_id = $2, is_current = false,
         version_number = (SELECT coalesce(max(version_number), 0) + 1
                           FROM document_versions WHERE document_id = $2)
     WHERE id = $1
     RETURNING version_number`,
    [moving.id, targetId],
  );
  const versionNumber = rows[0]?.version_number;
  if (versionNumber === undefined) throw new Error('mergeInto: version not moved');
  await tx.query('UPDATE citations SET document_id = $2 WHERE version_id = $1', [
    moving.id,
    targetId,
  ]);
  await tx.query('DELETE FROM documents WHERE id = $1', [sourceId]);
  await tx.query('UPDATE documents SET updated_at = now() WHERE id = $1', [targetId]);
  const madeCurrent =
    moving.status === 'ready' ? (await makeCurrent(tx, moving.id, options)).current : false;
  return { ok: true, versionId: moving.id, versionNumber, madeCurrent };
}

/**
 * The user's other documents, as candidates for "is this a new version of
 * one of them?". contentSimilarity compares the mean embedding of the first
 * three chunks of each current version; it is null when either side has no
 * chunks yet.
 */
export async function versionCandidates(
  tx: UserTx,
  documentId: string,
): Promise<VersionCandidate[]> {
  const { rows } = await tx.query<{
    id: string;
    title: string;
    filename: string;
    similarity: number | null;
  }>(
    `WITH mine AS (
       SELECT avg(embedding) AS e FROM current_chunks
       WHERE document_id = $1 AND chunk_index < 3 AND embedding IS NOT NULL
     ),
     theirs AS (
       SELECT document_id, avg(embedding) AS e FROM current_chunks
       WHERE document_id <> $1 AND chunk_index < 3 AND embedding IS NOT NULL
       GROUP BY document_id
     )
     SELECT d.id, d.title,
            (SELECT original_filename FROM document_versions v
             WHERE v.document_id = d.id ORDER BY version_number DESC LIMIT 1) AS filename,
            CASE WHEN t.e IS NULL OR m.e IS NULL THEN NULL
                 ELSE 1 - (t.e <=> m.e) END AS similarity
     FROM documents d
     CROSS JOIN mine m
     LEFT JOIN theirs t ON t.document_id = d.id
     WHERE d.id <> $1
     ORDER BY d.created_at DESC
     LIMIT 200`,
    [documentId],
  );
  return rows.map((r) => ({
    documentId: r.id,
    title: r.title,
    filename: r.filename,
    contentSimilarity: r.similarity === null ? null : Number(r.similarity),
  }));
}

/** Sets or clears the suggestion, unless the user already chose "keep separate". */
export async function setSuggestion(
  tx: UserTx,
  documentId: string,
  match: { documentId: string; reasons: SuggestionReason[] } | null,
): Promise<void> {
  await tx.query(
    `UPDATE documents SET suggested_parent_id = $2, suggestion_reasons = $3
     WHERE id = $1 AND NOT suggestion_dismissed`,
    [documentId, match?.documentId ?? null, match?.reasons ?? []],
  );
}

/** "Keep as a separate document". Returns false if the document doesn't exist. */
export async function dismissSuggestion(tx: UserTx, documentId: string): Promise<boolean> {
  if (!isUuid(documentId)) return false;
  const { rowCount } = await tx.query(
    `UPDATE documents SET suggested_parent_id = NULL, suggestion_reasons = '{}',
       suggestion_dismissed = true
     WHERE id = $1`,
    [documentId],
  );
  return rowCount === 1;
}
