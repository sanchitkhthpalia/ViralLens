import type { SummaryStatus } from '@docchat/shared';
import { isUuid, type UserTx } from '../db';

export interface SummarySource {
  summaryStatus: SummaryStatus;
  /** Ready and current. Only those get a summary. */
  eligible: boolean;
  chunks: { headingPath: string[]; content: string }[];
}

/** What a summary job needs: the version's state and its chunks in order. */
export async function summarySource(tx: UserTx, versionId: string): Promise<SummarySource | null> {
  if (!isUuid(versionId)) return null;
  const { rows } = await tx.query<{ summary_status: SummaryStatus; eligible: boolean }>(
    `SELECT summary_status, (status = 'ready' AND is_current) AS eligible
     FROM document_versions WHERE id = $1`,
    [versionId],
  );
  const row = rows[0];
  if (!row) return null;
  const chunks = await tx.query<{ heading_path: string[]; content: string }>(
    'SELECT heading_path, content FROM chunks WHERE version_id = $1 ORDER BY chunk_index',
    [versionId],
  );
  return {
    summaryStatus: row.summary_status,
    eligible: row.eligible,
    chunks: chunks.rows.map((c) => ({ headingPath: c.heading_path, content: c.content })),
  };
}

/** Ready and current, so a summary is still wanted. Locks the row until commit. */
export async function isEligible(tx: UserTx, versionId: string): Promise<boolean> {
  const { rows } = await tx.query<{ eligible: boolean }>(
    `SELECT (status = 'ready' AND is_current) AS eligible FROM document_versions
     WHERE id = $1 FOR UPDATE`,
    [versionId],
  );
  return rows[0]?.eligible ?? false;
}

export async function setSummaryStatus(
  tx: UserTx,
  versionId: string,
  status: SummaryStatus,
): Promise<void> {
  await tx.query('UPDATE document_versions SET summary_status = $2 WHERE id = $1', [
    versionId,
    status,
  ]);
}

export interface NewSummary {
  summary: string;
  topics: string[];
  documentType: string;
  suggestedQuestions: string[];
}

export async function saveSummary(tx: UserTx, versionId: string, s: NewSummary): Promise<void> {
  await tx.query(
    `UPDATE document_versions
     SET summary = $2, topics = $3, document_type = $4, suggested_questions = $5,
         summary_status = 'done'
     WHERE id = $1`,
    [versionId, s.summary, s.topics, s.documentType, s.suggestedQuestions],
  );
}

export async function setMentionsAi(tx: UserTx, versionId: string, value: boolean): Promise<void> {
  await tx.query('UPDATE document_versions SET mentions_ai = $2 WHERE id = $1', [versionId, value]);
}
