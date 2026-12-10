import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDb } from '@docchat/db';
import { loadServerConfig, silentLogger } from '@docchat/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from './app';
import { createPasswordHasher } from './auth/passwords';

let server: Server;
let baseUrl: string;
// Points at a port nothing listens on: /health must answer without a database.
const unreachableDb = createDb('postgres://nobody:nothing@127.0.0.1:1/none', {
  applicationName: 'docchat-test',
});

beforeAll(async () => {
  const config = loadServerConfig({
    APP_DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/none',
    SESSION_SECRET: 'x'.repeat(32),
  });
  const app = createApp({
    logger: silentLogger,
    db: unreachableDb,
    config,
    passwords: createPasswordHasher(),
  });
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  await unreachableDb.close();
});

describe('GET /health', () => {
  it('returns ok without touching the database', async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('does not advertise Express', async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.headers.get('x-powered-by')).toBeNull();
  });
});

describe('unknown routes', () => {
  it('return a JSON 404', async () => {
    const res = await fetch(`${baseUrl}/nope`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });
});
