import { createHash, randomUUID } from 'node:crypto';
import { sessions, users } from '@docchat/db';
import { AUTH_MESSAGES } from '@docchat/shared';
import { hash as argonHash, argon2id } from 'argon2';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  nextIp,
  sessionCookieFrom,
  startTestServer,
  type RequestOptions,
  type TestServer,
} from '../../test/server';

let t: TestServer;

beforeAll(async () => {
  t = await startTestServer();
});

afterAll(async () => {
  await t.close();
});

const newEmail = () => `user-${randomUUID()}@example.test`;
const PASSWORD = 'correct horse battery';

function post(path: string, body: unknown, options: RequestOptions = {}) {
  return t.request(path, { method: 'POST', body, ip: nextIp(), ...options });
}

async function signup(email: string, password = PASSWORD) {
  return post('/auth/signup', { email, password });
}

/** Signs up and logs in. Returns the cookie and user id. */
async function loggedInUser(email = newEmail()) {
  expect((await signup(email)).status).toBe(202);
  const res = await post('/auth/login', { email, password: PASSWORD });
  expect(res.status).toBe(200);
  const cookie = sessionCookieFrom(res.setCookies);
  expect(cookie).not.toBeNull();
  return { email, cookie: cookie ?? '', userId: (res.body as { user: { id: string } }).user.id };
}

const me = (cookie?: string) =>
  t.request('/auth/me', { ...(cookie ? { cookie } : {}), ip: nextIp() });

describe('signup', () => {
  it('accepts a new account with a generic message', async () => {
    const res = await signup(newEmail());
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ message: AUTH_MESSAGES.signupAccepted });
    expect(res.setCookies).toEqual([]);
  });

  it('returns exactly the same response for an email that is already taken', async () => {
    const email = newEmail();
    const first = await signup(email);
    const hashSpy = vi.spyOn(t.passwords, 'hash');
    const second = await signup(email.toUpperCase(), 'a different password');
    expect(second.status).toBe(first.status);
    expect(second.body).toEqual(first.body);
    expect(second.setCookies).toEqual(first.setCookies);
    // The taken-email path still hashes, so timing matches a real signup.
    expect(hashSpy).toHaveBeenCalledTimes(1);
    hashSpy.mockRestore();
    // The original account is unchanged.
    expect((await post('/auth/login', { email, password: PASSWORD })).status).toBe(200);
    expect((await post('/auth/login', { email, password: 'a different password' })).status).toBe(
      401,
    );
  });

  it('rejects an invalid email or a short password', async () => {
    for (const body of [
      { email: 'not-an-email', password: PASSWORD },
      { email: newEmail(), password: 'short' },
      { email: newEmail() },
    ]) {
      const res = await post('/auth/signup', body);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: AUTH_MESSAGES.signupInvalid });
    }
  });

  it('answers malformed JSON with 400, not 500', async () => {
    const res = await t.request('/auth/signup', {
      method: 'POST',
      rawBody: '{"email":',
      ip: nextIp(),
    });
    expect(res.status).toBe(400);
  });
});

describe('login', () => {
  it('sets an httpOnly, SameSite=Lax session cookie with an expiry', async () => {
    const email = newEmail();
    await signup(email);
    const res = await post('/auth/login', {
      email: `  ${email.toUpperCase()} `,
      password: PASSWORD,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ user: { email } });
    const setCookie = res.setCookies.find((c) => c.startsWith('docchat_session='));
    expect(setCookie).toBeDefined();
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).toMatch(/Path=\//);
    expect(setCookie).toMatch(new RegExp(`Max-Age=${7 * 86_400}`));
    // Secure is production-only, so local http works.
    expect(setCookie).not.toMatch(/Secure/i);
  });

  it('stores only the SHA-256 of a 256-bit token', async () => {
    const { cookie, userId } = await loggedInUser();
    const token = cookie.split('=')[1] ?? '';
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    const stored = await t.db.withUser(userId, async (tx) => {
      const { rows } = await tx.query<{ token_hash: Buffer }>('SELECT token_hash FROM sessions');
      return rows.map((row) => row.token_hash);
    });
    expect(stored).toEqual([createHash('sha256').update(token).digest()]);
  });

  it('rejects a wrong password with the generic message and no cookie', async () => {
    const email = newEmail();
    await signup(email);
    const res = await post('/auth/login', { email, password: 'wrong password!' });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: AUTH_MESSAGES.loginFailed });
    expect(sessionCookieFrom(res.setCookies)).toBeNull();
  });

  it('gives an unknown email the same response, after a dummy argon2 verify', async () => {
    const dummy = vi.spyOn(t.passwords, 'verifyDummy');
    const real = vi.spyOn(t.passwords, 'verify');
    const res = await post('/auth/login', { email: newEmail(), password: PASSWORD });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: AUTH_MESSAGES.loginFailed });
    expect(dummy).toHaveBeenCalledTimes(1);
    expect(real).not.toHaveBeenCalled();
    dummy.mockRestore();
    real.mockRestore();
  });

  it('rehashes a password stored with weaker argon2 parameters', async () => {
    const email = newEmail();
    const userId = randomUUID();
    const weak = await argonHash(PASSWORD, { type: argon2id, timeCost: 1, memoryCost: 8192 });
    await t.db.withUser(userId, (tx) => users.insertUser(tx, { email, passwordHash: weak }));
    expect((await post('/auth/login', { email, password: PASSWORD })).status).toBe(200);
    const stored = await t.db.withUser(userId, (tx) => users.getPasswordHash(tx));
    expect(stored).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  });

  it('rejects an empty body with 400', async () => {
    expect((await post('/auth/login', {})).status).toBe(400);
  });
});

describe('sessions on protected routes', () => {
  it('GET /auth/me returns the user for a live session', async () => {
    const { cookie, email, userId } = await loggedInUser();
    const res = await me(cookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: { id: userId, email } });
  });

  it('rejects a request with no session', async () => {
    const res = await me();
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: AUTH_MESSAGES.notLoggedIn });
  });

  it('rejects a malformed or unknown token', async () => {
    expect((await me('docchat_session=not-a-token')).status).toBe(401);
    expect((await me(`docchat_session=${'A'.repeat(43)}`)).status).toBe(401);
  });

  it('rejects an expired session and clears the cookie', async () => {
    const { userId } = await loggedInUser();
    const token = 'E'.repeat(43);
    await t.db.withUser(userId, (tx) =>
      sessions.insertSession(tx, {
        tokenHash: createHash('sha256').update(token).digest(),
        expiresAt: new Date(Date.now() - 1000),
      }),
    );
    const res = await me(`docchat_session=${token}`);
    expect(res.status).toBe(401);
    expect(res.setCookies.some((c) => c.startsWith('docchat_session=;'))).toBe(true);
  });

  // The rest of account deletion is in documents/deletion.test.ts.
  it('DELETE /auth/account needs a session and the password', async () => {
    const { cookie } = await loggedInUser();
    expect((await t.request('/auth/account', { method: 'DELETE', cookie })).status).toBe(400);
    expect((await t.request('/auth/account', { method: 'DELETE' })).status).toBe(401);
  });
});

describe('logout', () => {
  it('revokes the session and clears the cookie, so the old cookie stops working', async () => {
    const { cookie } = await loggedInUser();
    const res = await post('/auth/logout', undefined, { cookie });
    expect(res.status).toBe(204);
    expect(res.setCookies.some((c) => c.startsWith('docchat_session=;'))).toBe(true);
    expect((await me(cookie)).status).toBe(401);
  });

  it('succeeds without a session', async () => {
    expect((await post('/auth/logout', undefined)).status).toBe(204);
  });
});

describe('isolation between users', () => {
  it("B's session only ever resolves to B, whatever ids the request carries", async () => {
    const a = await loggedInUser();
    const b = await loggedInUser();
    const res = await t.request(`/auth/me?userId=${a.userId}`, {
      cookie: b.cookie,
      headers: { 'x-user-id': a.userId },
      ip: nextIp(),
    });
    expect(res.body).toEqual({ user: { id: b.userId, email: b.email } });
  });

  it("B logging out does not end A's session", async () => {
    const a = await loggedInUser();
    const b = await loggedInUser();
    await post('/auth/logout', undefined, { cookie: b.cookie });
    expect((await me(a.cookie)).status).toBe(200);
    expect((await me(b.cookie)).status).toBe(401);
  });

  it("B's transaction cannot revoke A's session, even with A's token hash", async () => {
    // Revocation runs in withUser for the session's own user, so B's
    // transaction cannot see A's session row.
    const a = await loggedInUser();
    const b = await loggedInUser();
    const aHash = createHash('sha256')
      .update(a.cookie.split('=')[1] ?? '')
      .digest();
    const revoked = await t.db.withUser(b.userId, (tx) => sessions.revokeSession(tx, aHash));
    expect(revoked).toBe(false);
    expect((await me(a.cookie)).status).toBe(200);
  });
});

describe('CSRF: state-changing requests must come from the web origin', () => {
  const body = { email: 'x@example.test', password: PASSWORD };

  it('rejects a request with no Origin and no Sec-Fetch-Site', async () => {
    const res = await post('/auth/login', body, { origin: null });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: AUTH_MESSAGES.crossOrigin });
  });

  it('rejects another origin', async () => {
    expect((await post('/auth/login', body, { origin: 'https://evil.example' })).status).toBe(403);
  });

  it('rejects Sec-Fetch-Site cross-site or same-site even with the right Origin', async () => {
    for (const site of ['cross-site', 'same-site']) {
      const res = await post('/auth/login', body, { headers: { 'sec-fetch-site': site } });
      expect(res.status).toBe(403);
    }
  });

  it('accepts Sec-Fetch-Site same-origin', async () => {
    const res = await post('/auth/login', body, {
      origin: null,
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    expect(res.status).toBe(401);
  });

  it('protects logout too, so another site cannot log the user out', async () => {
    const { cookie } = await loggedInUser();
    const res = await post('/auth/logout', undefined, { cookie, origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    expect((await me(cookie)).status).toBe(200);
  });

  it('leaves GET requests alone', async () => {
    expect((await t.request('/auth/me', { origin: null })).status).toBe(401);
  });
});
