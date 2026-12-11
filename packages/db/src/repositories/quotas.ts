import type { UserTx } from '../db';

/**
 * Counts one question against the user's hourly limit, if there is room.
 * The per-user advisory lock makes two concurrent questions count in turn,
 * so both can't pass the last free slot. The lock ends with the transaction.
 */
export async function takeQuestion(
  tx: UserTx,
  limitPerHour: number,
): Promise<{ allowed: true } | { allowed: false; resetAt: Date }> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('question:' || $1, 0))", [
    tx.userId,
  ]);
  const { rows } = await tx.query<{ count: number; oldest: Date | null }>(
    `SELECT count(*)::int AS count, min(created_at) AS oldest FROM usage_events
     WHERE kind = 'question' AND created_at > now() - interval '1 hour'`,
  );
  const count = rows[0]?.count ?? 0;
  if (count >= limitPerHour) {
    const oldest = rows[0]?.oldest ?? new Date();
    return { allowed: false, resetAt: new Date(oldest.getTime() + 60 * 60 * 1000) };
  }
  await tx.query("INSERT INTO usage_events (user_id, kind) VALUES ($1, 'question')", [tx.userId]);
  return { allowed: true };
}

// llm_daily_usage is a global counter with no user data, so it has no RLS.
// The day is the UTC date, so the limit resets at midnight UTC.
const TODAY = "(now() AT TIME ZONE 'UTC')::date";

/** LLM calls left today under the global cap. */
export async function llmCallsLeft(tx: UserTx, dailyCap: number): Promise<number> {
  const { rows } = await tx.query<{ calls: number }>(
    `SELECT calls FROM llm_daily_usage WHERE day = ${TODAY}`,
  );
  return Math.max(0, dailyCap - (rows[0]?.calls ?? 0));
}

/**
 * Reserves one LLM call under the global daily cap. Returns false, and
 * changes nothing, when the cap is reached. One statement, so concurrent
 * reservations can't overshoot.
 */
export async function reserveLlmCall(tx: UserTx, dailyCap: number): Promise<boolean> {
  const { rows } = await tx.query(
    `INSERT INTO llm_daily_usage (day, calls) VALUES (${TODAY}, 1)
     ON CONFLICT (day) DO UPDATE SET calls = llm_daily_usage.calls + 1
       WHERE llm_daily_usage.calls < $1
     RETURNING calls`,
    [dailyCap],
  );
  return rows.length > 0;
}
