import type { UserTx } from '../db';

/** Stores the SHA-256 of a session token. The raw token never reaches the database. */
export async function insertSession(
  tx: UserTx,
  input: { tokenHash: Buffer; expiresAt: Date },
): Promise<{ id: string }> {
  const { rows } = await tx.query<{ id: string }>(
    'INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3) RETURNING id',
    [tx.userId, input.tokenHash, input.expiresAt],
  );
  const row = rows[0];
  if (!row) {
    throw new Error('insertSession: no row returned');
  }
  return row;
}

export async function revokeSession(tx: UserTx, tokenHash: Buffer): Promise<boolean> {
  const { rowCount } = await tx.query(
    'UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL',
    [tokenHash],
  );
  return rowCount === 1;
}

export async function revokeAllSessions(tx: UserTx): Promise<number> {
  const { rowCount } = await tx.query(
    'UPDATE sessions SET revoked_at = now() WHERE revoked_at IS NULL',
  );
  return rowCount ?? 0;
}

/** Housekeeping at login: drops this user's sessions that ended over a day ago. */
export async function deleteEndedSessions(tx: UserTx): Promise<number> {
  const { rowCount } = await tx.query(
    `DELETE FROM sessions
     WHERE expires_at < now() - interval '1 day' OR revoked_at < now() - interval '1 day'`,
  );
  return rowCount ?? 0;
}
