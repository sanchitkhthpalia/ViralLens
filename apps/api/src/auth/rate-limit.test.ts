import { randomUUID } from 'node:crypto';
import { AUTH_MESSAGES } from '@docchat/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nextIp, startTestServer, type TestServer } from '../../test/server';

// A server with small limits so tests can reach them quickly.
let t: TestServer;

beforeAll(async () => {
  t = await startTestServer({
    AUTH_LOGIN_MAX_PER_IP: '4',
    AUTH_LOGIN_MAX_PER_EMAIL: '3',
    AUTH_LOGIN_WINDOW_MINUTES: '15',
    AUTH_SIGNUP_MAX_PER_IP: '2',
    AUTH_SIGNUP_WINDOW_MINUTES: '60',
  });
});

afterAll(async () => {
  await t.close();
});

const newEmail = () => `rl-${randomUUID()}@example.test`;
const login = (email: string, ip: string) =>
  t.request('/auth/login', { method: 'POST', body: { email, password: 'wrong password!' }, ip });

describe('login rate limits', () => {
  it('blocks an email after AUTH_LOGIN_MAX_PER_EMAIL attempts, from any IP', async () => {
    const email = newEmail();
    for (let i = 0; i < 3; i++) {
      expect((await login(email, nextIp())).status).toBe(401);
    }
    const blocked = await login(email, nextIp());
    expect(blocked.status).toBe(429);
    expect(blocked.body).toEqual({ error: expect.stringMatching(/Too many attempts/) as string });
    const retryAfter = Number(blocked.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(15 * 60);
  });

  it('blocks an IP after AUTH_LOGIN_MAX_PER_IP attempts, across emails', async () => {
    const ip = nextIp();
    for (let i = 0; i < 4; i++) {
      expect((await login(newEmail(), ip)).status).toBe(401);
    }
    expect((await login(newEmail(), ip)).status).toBe(429);
    expect((await login(newEmail(), nextIp())).status).toBe(401);
  });

  it('uses the X-Forwarded-For entry added by the trusted proxy and ignores earlier ones', async () => {
    // TRUST_PROXY_HOPS=1: Express takes the last entry, the one a proxy that
    // appends (like Render's load balancer) added. The Next.js rewrite does
    // not append, so this relies on the deployment; see docs/security.md.
    const realIp = nextIp();
    for (let i = 0; i < 4; i++) {
      expect((await login(newEmail(), `203.0.113.${i}, ${realIp}`)).status).toBe(401);
    }
    expect((await login(newEmail(), `198.51.100.7, ${realIp}`)).status).toBe(429);
  });
});

describe('signup rate limit', () => {
  it('blocks an IP after AUTH_SIGNUP_MAX_PER_IP signups', async () => {
    const ip = nextIp();
    const signup = () =>
      t.request('/auth/signup', {
        method: 'POST',
        body: { email: newEmail(), password: 'correct horse battery' },
        ip,
      });
    expect((await signup()).status).toBe(202);
    expect((await signup()).status).toBe(202);
    const blocked = await signup();
    expect(blocked.status).toBe(429);
    expect(blocked.body).not.toEqual({ message: AUTH_MESSAGES.signupAccepted });
  });
});

describe('rate limit storage', () => {
  it('never stores the raw email or IP', async () => {
    const email = newEmail();
    const ip = nextIp();
    await login(email, ip);
    // auth_rate_limits holds no user data and has no RLS, so the app role can scan it.
    const { rows } = await t.db.withUser(randomUUID(), (tx) =>
      tx.query<{ key: Buffer }>('SELECT key FROM auth_rate_limits'),
    );
    const blob = Buffer.concat(rows.map((row) => row.key));
    expect(blob.includes(Buffer.from(email))).toBe(false);
    expect(blob.includes(Buffer.from(ip))).toBe(false);
    expect(rows.every((row) => row.key.length === 32)).toBe(true);
  });
});

describe('global signup cap', () => {
  let capped: TestServer;

  beforeAll(async () => {
    // Counter keys are HMACs with SESSION_SECRET. A secret of its own gives
    // this server a global counter that other test files don't share.
    capped = await startTestServer({
      AUTH_SIGNUP_GLOBAL_MAX_PER_HOUR: '2',
      SESSION_SECRET: `global-cap-${randomUUID()}`,
    });
  });

  afterAll(async () => {
    await capped.close();
  });

  it('pauses signups from every IP once the hourly cap is reached', async () => {
    const signup = () =>
      capped.request('/auth/signup', {
        method: 'POST',
        body: { email: newEmail(), password: 'correct horse battery' },
        ip: nextIp(),
      });
    expect((await signup()).status).toBe(202);
    expect((await signup()).status).toBe(202);
    const blocked = await signup();
    expect(blocked.status).toBe(429);
    expect(blocked.body).toEqual({ error: expect.stringMatching(/Sign-ups are paused/) as string });
  });
});
