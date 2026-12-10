import type { UserTx } from '../db';

/** Creates the progress row for a version's ingestion. Its id is also the pg-boss job id. */
export async function createJob(
  tx: UserTx,
  input: { id: string; versionId: string },
): Promise<void> {
  await tx.query(
    `INSERT INTO ingestion_jobs (id, user_id, version_id, status, stage, queue_job_id)
     VALUES ($1::uuid, $2, $3, 'queued', 'queued', $1::text)`,
    [input.id, tx.userId, input.versionId],
  );
}

/**
 * Marks the job and its version as processing. Returns false when the rows
 * are gone (the document was deleted after the job was queued).
 */
export async function markRunning(tx: UserTx, jobId: string, versionId: string): Promise<boolean> {
  const { rowCount } = await tx.query(
    `UPDATE ingestion_jobs
     SET status = 'running', stage = 'starting', attempts = attempts + 1,
         error_message = NULL, updated_at = now()
     WHERE id = $1 AND version_id = $2`,
    [jobId, versionId],
  );
  if (rowCount !== 1) {
    return false;
  }
  await tx.query(
    "UPDATE document_versions SET status = 'processing', error_message = NULL WHERE id = $1",
    [versionId],
  );
  return true;
}

export async function markDone(tx: UserTx, jobId: string, versionId: string): Promise<void> {
  await tx.query(
    "UPDATE ingestion_jobs SET status = 'done', stage = 'done', updated_at = now() WHERE id = $1",
    [jobId],
  );
  await tx.query(
    "UPDATE document_versions SET status = 'ready', ingested_at = now() WHERE id = $1",
    [versionId],
  );
}

/** errorMessage must be user-safe: never parser output or document text. */
export async function markFailed(
  tx: UserTx,
  jobId: string,
  versionId: string,
  errorMessage: string,
): Promise<void> {
  await tx.query(
    `UPDATE ingestion_jobs SET status = 'failed', stage = 'failed', error_message = $2,
       updated_at = now()
     WHERE id = $1`,
    [jobId, errorMessage],
  );
  await tx.query(
    "UPDATE document_versions SET status = 'failed', error_message = $2 WHERE id = $1",
    [versionId, errorMessage],
  );
}
