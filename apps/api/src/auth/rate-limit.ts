import { createHmac } from 'node:crypto';
import type { Db } from '@docchat/db';
import type { Logger } from '@docchat/shared';

export interface RateLimitRule {
  /** Names the counter, e.g. "login-ip". Part of the key. */
  scope: string;
  max: number;
  windowSeconds: number;
}

export type RateLimitResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface RateLimiter {
  /** Counts one attempt for value (an IP or email) under rule. */
  check(rule: RateLimitRule, value: string): Promise<RateLimitResult>;
}

const PURGE_EVERY_MS = 60 * 60 * 1000;
const KEEP_SECONDS = 24 * 60 * 60;

/**
 * Fixed-window counters in Postgres (auth_rate_limits), so they work across
 * processes without Redis. Keys are HMAC-SHA256(SESSION_SECRET, scope:value):
 * raw IPs and emails are never stored.
 */
export function createRateLimiter(db: Db, secret: string, logger: Logger): RateLimiter {
  let lastPurge = 0;

  return {
    async check(rule, value) {
      const key = createHmac('sha256', secret).update(`${rule.scope}:${value}`).digest();
      const { hits, resetAt } = await db.rateLimits.hit(key, rule.windowSeconds);

      if (Date.now() - lastPurge > PURGE_EVERY_MS) {
        lastPurge = Date.now();
        db.rateLimits.purge(KEEP_SECONDS).catch((error: unknown) => {
          logger.warn('rate limit purge failed', {
            code: (error as { code?: string }).code ?? null,
          });
        });
      }

      if (hits <= rule.max) {
        return { allowed: true };
      }
      logger.info('rate limited', { scope: rule.scope, hits });
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000));
      return { allowed: false, retryAfterSeconds };
    },
  };
}
