import type { Db } from '@docchat/db';
import { AUTH_MESSAGES } from '@docchat/shared';
import type { Request, RequestHandler } from 'express';
import { hashSessionToken, type SessionCookie } from './session-cookie';

/**
 * Resolves the session cookie to a user through auth.session_user_id, which
 * only matches live (unexpired, unrevoked) sessions. The user id comes from
 * the session alone, never from the request body, query or headers.
 */
export function requireAuth(db: Db, cookie: SessionCookie): RequestHandler {
  return async (req, res, next) => {
    const tokenHash = hashSessionToken(cookie.read(req));
    const userId = tokenHash ? await db.auth.sessionUserId(tokenHash) : null;
    if (!tokenHash || !userId) {
      cookie.clear(res);
      res.status(401).json({ error: AUTH_MESSAGES.notLoggedIn });
      return;
    }
    req.auth = { userId, tokenHash };
    next();
  };
}

export function getAuth(req: Request): { userId: string; tokenHash: Buffer } {
  if (!req.auth) {
    throw new Error('getAuth: route is missing requireAuth');
  }
  return req.auth;
}
