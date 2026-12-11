import { randomUUID } from 'node:crypto';
import { deletion, sessions, users, type Db } from '@docchat/db';
import {
  AUTH_MESSAGES,
  deleteAccountRequestSchema,
  loginRequestSchema,
  signupRequestSchema,
  signupsPausedMessage,
  tooManyAttemptsMessage,
  type Logger,
  type MeResponse,
  type ServerConfig,
} from '@docchat/shared';
import { Router, type Request, type Response } from 'express';
import type { PasswordHasher } from './passwords';
import type { RateLimiter, RateLimitRule } from './rate-limit';
import { getAuth, requireAuth } from './require-auth';
import { hashSessionToken, newSessionToken, type SessionCookie } from './session-cookie';

export interface AuthDeps {
  db: Db;
  config: ServerConfig;
  logger: Logger;
  passwords: PasswordHasher;
  limiter: RateLimiter;
  cookie: SessionCookie;
}

const UNIQUE_VIOLATION = '23505';
// Cascades through every table the user has rows in.
const ACCOUNT_DELETE_TX_TIMEOUT_MS = 30_000;

export function authRouter({ db, config, logger, passwords, limiter, cookie }: AuthDeps): Router {
  const router = Router();

  const rules = {
    loginIp: {
      scope: 'login-ip',
      max: config.AUTH_LOGIN_MAX_PER_IP,
      windowSeconds: config.AUTH_LOGIN_WINDOW_MINUTES * 60,
    },
    loginEmail: {
      scope: 'login-email',
      max: config.AUTH_LOGIN_MAX_PER_EMAIL,
      windowSeconds: config.AUTH_LOGIN_WINDOW_MINUTES * 60,
    },
    signupIp: {
      scope: 'signup-ip',
      max: config.AUTH_SIGNUP_MAX_PER_IP,
      windowSeconds: config.AUTH_SIGNUP_WINDOW_MINUTES * 60,
    },
    signupGlobal: {
      scope: 'signup-global',
      max: config.AUTH_SIGNUP_GLOBAL_MAX_PER_HOUR,
      windowSeconds: 3600,
    },
    // Password checks on account deletion, per user, like login per email.
    deleteAccount: {
      scope: 'delete-account',
      max: config.AUTH_LOGIN_MAX_PER_EMAIL,
      windowSeconds: config.AUTH_LOGIN_WINDOW_MINUTES * 60,
    },
  } satisfies Record<string, RateLimitRule>;

  /** Counts the attempt. Sends 429 and returns false when over the limit. */
  async function withinLimit(
    rule: RateLimitRule,
    value: string,
    res: Response,
    message: (retryAfterSeconds: number) => string = tooManyAttemptsMessage,
  ): Promise<boolean> {
    const result = await limiter.check(rule, value);
    if (result.allowed) {
      return true;
    }
    res.set('Retry-After', String(result.retryAfterSeconds));
    res.status(429).json({ error: message(result.retryAfterSeconds) });
    return false;
  }

  const clientIp = (req: Request) => req.ip ?? 'unknown';

  // Signup never reveals whether the email was taken: both outcomes hash the
  // password (same timing) and return the same 202 and message. It doesn't
  // log the user in, because a session cookie on success would itself reveal
  // that the email was free.
  router.post('/signup', async (req, res) => {
    if (!(await withinLimit(rules.signupIp, clientIp(req), res))) {
      return;
    }
    if (!(await withinLimit(rules.signupGlobal, 'all', res, signupsPausedMessage))) {
      return;
    }
    const body = signupRequestSchema.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: AUTH_MESSAGES.signupInvalid });
      return;
    }
    const passwordHash = await passwords.hash(body.data.password);
    const userId = randomUUID();
    try {
      await db.withUser(userId, (tx) =>
        users.insertUser(tx, { email: body.data.email, passwordHash }),
      );
      logger.info('signup', { userId });
    } catch (error) {
      if ((error as { code?: string }).code !== UNIQUE_VIOLATION) {
        throw error;
      }
      logger.info('signup with a registered email');
    }
    res.status(202).json({ message: AUTH_MESSAGES.signupAccepted });
  });

  router.post('/login', async (req, res) => {
    if (!(await withinLimit(rules.loginIp, clientIp(req), res))) {
      return;
    }
    const body = loginRequestSchema.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: AUTH_MESSAGES.loginInvalid });
      return;
    }
    const { email, password } = body.data;
    if (!(await withinLimit(rules.loginEmail, email, res))) {
      return;
    }

    const fail = (reason: string) => {
      logger.info('login failed', { reason });
      res.status(401).json({ error: AUTH_MESSAGES.loginFailed });
    };

    const userId = await db.auth.userIdByEmail(email);
    if (!userId) {
      // Same argon2 work as a wrong password, so timing doesn't reveal
      // whether the email exists.
      await passwords.verifyDummy(password);
      fail('unknown_email');
      return;
    }
    const storedHash = await db.withUser(userId, (tx) => users.getPasswordHash(tx));
    // argon2 runs outside any transaction.
    if (!storedHash || !(await passwords.verify(storedHash, password))) {
      fail('wrong_password');
      return;
    }
    const newHash = passwords.needsRehash(storedHash) ? await passwords.hash(password) : null;

    const { token, tokenHash } = newSessionToken();
    const expiresAt = new Date(Date.now() + cookie.maxAgeSeconds * 1000);
    const user = await db.withUser(userId, async (tx) => {
      await sessions.deleteEndedSessions(tx);
      await sessions.insertSession(tx, { tokenHash, expiresAt });
      if (newHash) {
        await users.updatePasswordHash(tx, newHash);
      }
      return users.getCurrentUser(tx);
    });
    if (!user) {
      fail('user_vanished');
      return;
    }
    cookie.set(res, token);
    logger.info('login', { userId, rehashed: newHash !== null });
    const response: MeResponse = { user: { id: user.id, email: user.email } };
    res.json(response);
  });

  // Logout works with or without a live session: it revokes the session if
  // there is one, and always clears the cookie.
  router.post('/logout', async (req, res) => {
    const tokenHash = hashSessionToken(cookie.read(req));
    const userId = tokenHash ? await db.auth.sessionUserId(tokenHash) : null;
    if (tokenHash && userId) {
      await db.withUser(userId, (tx) => sessions.revokeSession(tx, tokenHash));
      logger.info('logout', { userId });
    }
    cookie.clear(res);
    res.status(204).end();
  });

  router.get('/me', requireAuth(db, cookie), async (req, res) => {
    const { userId } = getAuth(req);
    const user = await db.withUser(userId, (tx) => users.getCurrentUser(tx));
    if (!user) {
      cookie.clear(res);
      res.status(401).json({ error: AUTH_MESSAGES.notLoggedIn });
      return;
    }
    const response: MeResponse = { user: { id: user.id, email: user.email } };
    res.json(response);
  });

  // Deletes the user and everything they own, sessions and files included,
  // in one transaction. The password is asked again, so a session left open
  // on a shared computer can't delete the account.
  router.delete('/account', requireAuth(db, cookie), async (req, res) => {
    const { userId } = getAuth(req);
    const body = deleteAccountRequestSchema.safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: AUTH_MESSAGES.accountDeletionNeedsPassword });
      return;
    }
    if (!(await withinLimit(rules.deleteAccount, userId, res))) {
      return;
    }
    const storedHash = await db.withUser(userId, (tx) => users.getPasswordHash(tx));
    // argon2 runs outside any transaction.
    if (!storedHash || !(await passwords.verify(storedHash, body.data.password))) {
      logger.info('account deletion refused', { userId, reason: 'wrong_password' });
      res.status(403).json({ error: AUTH_MESSAGES.accountDeletionWrongPassword });
      return;
    }
    const started = Date.now();
    const result = await db.withUser(userId, (tx) => deletion.deleteAccount(tx), {
      timeoutMs: ACCOUNT_DELETE_TX_TIMEOUT_MS,
    });
    cookie.clear(res);
    logger.info('account deleted', { userId, jobs: result.jobs, ms: Date.now() - started });
    res.status(204).end();
  });

  return router;
}
