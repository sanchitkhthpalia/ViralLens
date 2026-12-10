import { isUuid, type UserTx } from '../db';

export type VersionStatus = 'queued' | 'processing' | 'ready' | 'failed';

export interface DocumentSummary {
  id: string;
  title: string;
  createdAt: Date;
  updatedAt: Date;
  currentVersion: { id: string; versionNumber: number; status: VersionStatus } | null;
}

interface DocumentRow {
  id: string;
  title: string;
  created_at: Date;
  updated_at: Date;
  version_id: string | null;
  version_number: number | null;
  status: VersionStatus | null;
}

const SELECT_DOCUMENTS = `
  SELECT d.id, d.title, d.created_at, d.updated_at,
         v.id AS version_id, v.version_number, v.status
  FROM documents d
  LEFT JOIN document_versions v ON v.document_id = d.id AND v.is_current`;

const toSummary = (row: DocumentRow): DocumentSummary => ({
  id: row.id,
  title: row.title,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  currentVersion:
    row.version_id !== null && row.version_number !== null && row.status !== null
      ? { id: row.version_id, versionNumber: row.version_number, status: row.status }
      : null,
});

export async function listDocuments(tx: UserTx): Promise<DocumentSummary[]> {
  const { rows } = await tx.query<DocumentRow>(`${SELECT_DOCUMENTS} ORDER BY d.updated_at DESC`);
  return rows.map(toSummary);
}

/** Returns null for a missing id, another user's id (RLS) or a malformed id. */
export async function getDocument(tx: UserTx, documentId: string): Promise<DocumentSummary | null> {
  if (!isUuid(documentId)) {
    return null;
  }
  const { rows } = await tx.query<DocumentRow>(`${SELECT_DOCUMENTS} WHERE d.id = $1`, [documentId]);
  return rows[0] ? toSummary(rows[0]) : null;
}
