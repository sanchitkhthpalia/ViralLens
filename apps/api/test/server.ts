import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDb, type Db } from '@docchat/db';
import { testAppUrl } from '@docchat/db/testing';
import { loadServerConfig, silentLogger, type ServerConfig } from '@docchat/shared';
import { createApp } from '../src/app';
import { createPasswordHasher, type PasswordHasher } from '../src/auth/passwords';

export const WEB_ORIGIN = 'http://localhost:3000';

export interface TestServer {
  baseUrl: string;
  db: Db;
  config: ServerConfig;
  passwords: PasswordHasher;
  request: (path: string, options?: RequestOptions) => Promise<TestResponse>;
  close: () => Promise<void>;
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  /** Raw body, sent as-is with Content-Type application/json. */
  rawBody?: string;
  cookie?: string;
  /** Origin header. Defaults to WEB_ORIGIN; null sends none. */
  origin?: string | null;
  headers?: Record<string, string>;
  /** X-Forwarded-For. Each test uses its own so IP rate limits don't collide. */
  ip?: string;
}

export interface TestResponse {
  status: number;
  body: unknown;
  headers: Headers;
  setCookies: string[];
}

let ipCounter = 0;
/** A fresh fake client IP. */
export function nextIp(): string {
  ipCounter += 1;
  return `10.${Math.floor(ipCounter / 250) % 250}.${ipCounter % 250}.${process.pid % 250}`;
}

export async function startTestServer(env: Record<string, string> = {}): Promise<TestServer> {
  const config = loadServerConfig({
    NODE_ENV: 'test',
    APP_DATABASE_URL: testAppUrl,
    SESSION_SECRET: 'test-session-secret-'.padEnd(48, 'x'),
    WEB_ORIGIN,
    TRUST_PROXY_HOPS: '1',
    // Test files share one global signup counter; keep it out of the way.
    AUTH_SIGNUP_GLOBAL_MAX_PER_HOUR: '100000',
    ...env,
  });
  const db = createDb(testAppUrl, { applicationName: 'docchat-api-test', max: 4 });
  const passwords = createPasswordHasher();
  const app = createApp({ logger: silentLogger, db, config, passwords });
  const server: Server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function request(path: string, options: RequestOptions = {}): Promise<TestResponse> {
    const headers: Record<string, string> = { ...options.headers };
    if (options.origin !== null) {
      headers.origin = options.origin ?? WEB_ORIGIN;
    }
    if (options.cookie) {
      headers.cookie = options.cookie;
    }
    if (options.ip) {
      headers['x-forwarded-for'] = options.ip;
    }
    let body: string | undefined;
    if (options.rawBody !== undefined || options.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = options.rawBody ?? JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    const text = await res.text();
    return {
      status: res.status,
      body: text ? (JSON.parse(text) as unknown) : null,
      headers: res.headers,
      setCookies: res.headers.getSetCookie(),
    };
  }

  return {
    baseUrl,
    db,
    config,
    passwords,
    request,
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await db.close();
    },
  };
}

/** "name=value" for the session cookie in a Set-Cookie list, if present. */
export function sessionCookieFrom(setCookies: string[], name = 'docchat_session'): string | null {
  const match = setCookies.find((c) => c.startsWith(`${name}=`) && !c.startsWith(`${name}=;`));
  return match ? (match.split(';')[0] ?? null) : null;
}
