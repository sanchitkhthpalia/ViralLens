import { createHash, randomBytes } from 'node:crypto';
import type { ServerConfig } from '@docchat/shared';
import { parse } from 'cookie';
import type { CookieOptions, Request, Response } from 'express';

// 32 random bytes as base64url, no padding.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface NewSessionToken {
  /** Goes to the browser in the cookie. Never stored or logged. */
  token: string;
  /** SHA-256 of the token. The only form the database sees. */
  tokenHash: Buffer;
}

export function newSessionToken(): NewSessionToken {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: sha256(token) };
}

/** The token's hash, or null if the value isn't a well-formed token. */
export function hashSessionToken(token: string | undefined): Buffer | null {
  return token !== undefined && TOKEN_PATTERN.test(token) ? sha256(token) : null;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export interface SessionCookie {
  read(req: Request): string | undefined;
  set(res: Response, token: string): void;
  clear(res: Response): void;
  readonly name: string;
  readonly maxAgeSeconds: number;
}

/**
 * The session cookie. The browser only ever talks to the web origin, which
 * proxies /api to us, so the cookie is first-party there. In production it is
 * Secure and uses the __Host- prefix (Secure, Path=/, no Domain), which stops
 * a sibling subdomain from setting or overwriting it.
 */
export function createSessionCookie(config: ServerConfig): SessionCookie {
  const secure = config.NODE_ENV === 'production';
  const name = secure ? '__Host-session' : 'docchat_session';
  const maxAgeSeconds = config.SESSION_TTL_DAYS * 86_400;
  const options: CookieOptions = { httpOnly: true, secure, sameSite: 'lax', path: '/' };

  return {
    name,
    maxAgeSeconds,
    read(req) {
      const header = req.headers.cookie;
      return header ? parse(header)[name] : undefined;
    },
    set(res, token) {
      res.cookie(name, token, { ...options, maxAge: maxAgeSeconds * 1000 });
    },
    clear(res) {
      res.clearCookie(name, options);
    },
  };
}
