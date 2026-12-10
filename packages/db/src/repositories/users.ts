import type { UserTx } from '../db';

export interface UserRecord {
  id: string;
  email: string;
  createdAt: Date;
}

interface UserRow {
  id: string;
  email: string;
  created_at: Date;
}

const toUser = (row: UserRow): UserRecord => ({
  id: row.id,
  email: row.email,
  createdAt: row.created_at,
});

/** Signup: inserts the user whose id the transaction is scoped to. */
export async function insertUser(
  tx: UserTx,
  input: { email: string; passwordHash: string },
): Promise<UserRecord> {
  const { rows } = await tx.query<UserRow>(
    `INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)
     RETURNING id, email, created_at`,
    [tx.userId, input.email.trim().toLowerCase(), input.passwordHash],
  );
  const row = rows[0];
  if (!row) {
    throw new Error('insertUser: no row returned');
  }
  return toUser(row);
}

export async function getCurrentUser(tx: UserTx): Promise<UserRecord | null> {
  const { rows } = await tx.query<UserRow>(
    'SELECT id, email, created_at FROM users WHERE id = $1',
    [tx.userId],
  );
  return rows[0] ? toUser(rows[0]) : null;
}

/** For login: read after auth.user_id_by_email has resolved the id. */
export async function getPasswordHash(tx: UserTx): Promise<string | null> {
  const { rows } = await tx.query<{ password_hash: string }>(
    'SELECT password_hash FROM users WHERE id = $1',
    [tx.userId],
  );
  return rows[0]?.password_hash ?? null;
}

/** After login, when the stored hash uses older argon2 parameters. */
export async function updatePasswordHash(tx: UserTx, passwordHash: string): Promise<void> {
  await tx.query('UPDATE users SET password_hash = $2 WHERE id = $1', [tx.userId, passwordHash]);
}
