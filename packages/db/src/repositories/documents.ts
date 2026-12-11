import type { SummaryStatus, SuggestionReason, VersionStatus } from '@docchat/shared';
import { isUuid, type UserTx } from '../db';

export type { VersionStatus };

export interface Version {
  id: string;
  documentId: string;
  versionNumber: number;
  isCurrent: boolean;
  status: VersionStatus;
  errorMessage: string | null;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  pageCount: number | null;
  createdAt: Date;
  summaryStatus: SummaryStatus;
  summary: string | null;
  topics: string[];
  documentType: string | null;
  suggestedQuestions: string[];
  /** Some text reads like instructions to an AI system. */
  mentionsAi: boolean;
}

export interface VersionSuggestion {
  documentId: string;
  title: string;
  reasons: SuggestionReason[];
}

export interface DocumentRecord {
  id: string;
  title: string;
  createdAt: Date;
  updatedAt: Date;
  /** Newest first. */
  versions: Version[];
  /** A document this one is probably a new version of. */
  suggestion: VersionSuggestion | null;
}

interface DocumentRow {
  id: string;
  title: string;
  created_at: Date;
  updated_at: Date;
  suggested_parent_id: string | null;
  suggested_parent_title: string | null;
  suggestion_reasons: SuggestionReason[];
}

const DOCUMENT_COLUMNS = `d.id, d.title, d.created_at, d.updated_at, d.suggested_parent_id,
  p.title AS suggested_parent_title, d.suggestion_reasons`;
const DOCUMENT_FROM = 'documents d LEFT JOIN documents p ON p.id = d.suggested_parent_id';

interface VersionRow {
  id: string;
  document_id: string;
  version_number: number;
  is_current: boolean;
  status: VersionStatus;
  error_message: string | null;
  original_filename: string;
  mime_type: string;
  size_bytes: string;
  page_count: number | null;
  created_at: Date;
  summary_status: SummaryStatus;
  summary: string | null;
  topics: string[];
  document_type: string | null;
  suggested_questions: string[];
  mentions_ai: boolean;
}

const VERSION_COLUMNS = `id, document_id, version_number, is_current, status, error_message,
  original_filename, mime_type, size_bytes, page_count, created_at, summary_status, summary,
  topics, document_type, suggested_questions, mentions_ai`;

const toVersion = (row: VersionRow): Version => ({
  id: row.id,
  documentId: row.document_id,
  versionNumber: row.version_number,
  isCurrent: row.is_current,
  status: row.status,
  errorMessage: row.error_message,
  filename: row.original_filename,
  mimeType: row.mime_type,
  // bigint comes back as a string. Files are at most a few MB.
  sizeBytes: Number(row.size_bytes),
  pageCount: row.page_count,
  createdAt: row.created_at,
  summaryStatus: row.summary_status,
  summary: row.summary,
  topics: row.topics,
  documentType: row.document_type,
  suggestedQuestions: row.suggested_questions,
  mentionsAi: row.mentions_ai,
});

async function withVersions(tx: UserTx, docs: DocumentRow[]): Promise<DocumentRecord[]> {
  if (docs.length === 0) {
    return [];
  }
  const { rows } = await tx.query<VersionRow>(
    `SELECT ${VERSION_COLUMNS} FROM document_versions
     WHERE document_id = ANY($1::uuid[])
     ORDER BY version_number DESC`,
    [docs.map((d) => d.id)],
  );
  const byDocument = new Map<string, Version[]>();
  for (const row of rows) {
    const list = byDocument.get(row.document_id) ?? [];
    list.push(toVersion(row));
    byDocument.set(row.document_id, list);
  }
  return docs.map((d) => ({
    id: d.id,
    title: d.title,
    createdAt: d.created_at,
    updatedAt: d.updated_at,
    versions: byDocument.get(d.id) ?? [],
    suggestion:
      d.suggested_parent_id && d.suggested_parent_title !== null
        ? {
            documentId: d.suggested_parent_id,
            title: d.suggested_parent_title,
            reasons: d.suggestion_reasons,
          }
        : null,
  }));
}

export async function listDocuments(tx: UserTx): Promise<DocumentRecord[]> {
  const { rows } = await tx.query<DocumentRow>(
    `SELECT ${DOCUMENT_COLUMNS} FROM ${DOCUMENT_FROM} ORDER BY d.updated_at DESC, d.id`,
  );
  return withVersions(tx, rows);
}

/** Returns null for a missing id, another user's id (RLS) or a malformed id. */
export async function getDocument(tx: UserTx, documentId: string): Promise<DocumentRecord | null> {
  if (!isUuid(documentId)) {
    return null;
  }
  const { rows } = await tx.query<DocumentRow>(
    `SELECT ${DOCUMENT_COLUMNS} FROM ${DOCUMENT_FROM} WHERE d.id = $1`,
    [documentId],
  );
  const [doc] = await withVersions(tx, rows);
  return doc ?? null;
}

/** A version of the given document, or null (missing, malformed, or another user's). */
export async function getVersion(
  tx: UserTx,
  documentId: string,
  versionId: string,
): Promise<Version | null> {
  if (!isUuid(documentId) || !isUuid(versionId)) {
    return null;
  }
  const { rows } = await tx.query<VersionRow>(
    `SELECT ${VERSION_COLUMNS} FROM document_versions WHERE id = $1 AND document_id = $2`,
    [versionId, documentId],
  );
  return rows[0] ? toVersion(rows[0]) : null;
}

/** A version by id alone. The worker uses it: a version can move to another document. */
export async function getVersionById(tx: UserTx, versionId: string): Promise<Version | null> {
  if (!isUuid(versionId)) {
    return null;
  }
  const { rows } = await tx.query<VersionRow>(
    `SELECT ${VERSION_COLUMNS} FROM document_versions WHERE id = $1`,
    [versionId],
  );
  return rows[0] ? toVersion(rows[0]) : null;
}

export interface NewDocument {
  title: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: Buffer;
}

/** Creates a document and its first version (current, status queued). */
export async function createDocument(
  tx: UserTx,
  input: NewDocument,
): Promise<{ documentId: string; versionId: string }> {
  const doc = await tx.query<{ id: string }>(
    'INSERT INTO documents (user_id, title) VALUES ($1, $2) RETURNING id',
    [tx.userId, input.title],
  );
  const documentId = doc.rows[0]?.id;
  if (!documentId) {
    throw new Error('createDocument: no document row returned');
  }
  const version = await tx.query<{ id: string }>(
    `INSERT INTO document_versions
       (user_id, document_id, version_number, is_current, status,
        original_filename, mime_type, size_bytes, sha256)
     VALUES ($1, $2, 1, true, 'queued', $3, $4, $5, $6)
     RETURNING id`,
    [tx.userId, documentId, input.filename, input.mimeType, input.sizeBytes, input.sha256],
  );
  const versionId = version.rows[0]?.id;
  if (!versionId) {
    throw new Error('createDocument: no version row returned');
  }
  return { documentId, versionId };
}

export interface UserUsage {
  /** Bytes of every stored file. Superseded versions count only while their file is kept. */
  usedBytes: number;
  documentCount: number;
}

export async function getUsage(tx: UserTx): Promise<UserUsage> {
  const { rows } = await tx.query<{ used_bytes: string; document_count: string }>(`
    SELECT
      (SELECT coalesce(sum(size_bytes), 0) FROM document_files) AS used_bytes,
      (SELECT count(*) FROM documents) AS document_count`);
  const row = rows[0];
  return {
    usedBytes: Number(row?.used_bytes ?? 0),
    documentCount: Number(row?.document_count ?? 0),
  };
}

/**
 * Serializes uploads across all users until the transaction ends, so two
 * concurrent uploads can't both pass a quota check that only one fits in.
 * Uploads are rare and short, so one lock is enough.
 */
export async function lockUploads(tx: UserTx): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext('docchat:uploads'))");
}

/**
 * Size of the whole database on disk: files, chunks, embeddings, indexes and
 * the queue. Neon's free storage limit counts the same thing. Reveals one
 * number, nothing about any user.
 */
export async function databaseSizeBytes(tx: UserTx): Promise<number> {
  const { rows } = await tx.query<{ size: string }>(
    'SELECT pg_database_size(current_database()) AS size',
  );
  return Number(rows[0]?.size ?? 0);
}

/** Ingestion progress of the document's newest version, or null. */
export interface IngestionStatus {
  versionId: string;
  versionNumber: number;
  status: VersionStatus;
  errorMessage: string | null;
  stage: string | null;
  pagesDone: number;
  pagesTotal: number | null;
}

export async function getIngestionStatus(
  tx: UserTx,
  documentId: string,
): Promise<IngestionStatus | null> {
  if (!isUuid(documentId)) {
    return null;
  }
  const { rows } = await tx.query<{
    id: string;
    version_number: number;
    status: VersionStatus;
    error_message: string | null;
    stage: string | null;
    pages_done: number | null;
    pages_total: number | null;
  }>(
    `SELECT v.id, v.version_number, v.status, v.error_message,
            j.stage, j.pages_done, j.pages_total
     FROM document_versions v
     LEFT JOIN LATERAL (
       SELECT stage, pages_done, pages_total FROM ingestion_jobs
       WHERE version_id = v.id ORDER BY created_at DESC LIMIT 1
     ) j ON true
     WHERE v.document_id = $1
     ORDER BY v.version_number DESC
     LIMIT 1`,
    [documentId],
  );
  const row = rows[0];
  if (!row) {
    return null;
  }
  return {
    versionId: row.id,
    versionNumber: row.version_number,
    status: row.status,
    errorMessage: row.error_message,
    stage: row.stage,
    pagesDone: row.pages_done ?? 0,
    pagesTotal: row.pages_total,
  };
}
