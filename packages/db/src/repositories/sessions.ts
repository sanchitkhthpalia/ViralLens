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
