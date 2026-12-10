import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { describe, expect, it } from 'vitest';
import { ConfigError, DEV_SESSION_SECRET, loadServerConfig } from './config';

const exampleEnv = parseEnv(
  readFileSync(new URL('../../../.env.example', import.meta.url), 'utf8'),
) as NodeJS.ProcessEnv;

describe('loadServerConfig', () => {
  it('accepts every value in .env.example', () => {
    const config = loadServerConfig(exampleEnv);
    expect(config.PORT).toBe(4000);
    expect(config.MAX_FILE_SIZE_MB).toBe(10);
    expect(config.USER_STORAGE_LIMIT_MB).toBe(25);
    expect(config.INGESTION_CONCURRENCY).toBe(1);
    expect(config.GLOBAL_STORAGE_CAP_MB).toBe(700);
    expect(config.RUN_WORKER_IN_API).toBe(false);
    expect(config.RERANKER_ENABLED).toBe(true);
    expect(config.GROQ_API_KEY).toBeUndefined();
  });

  it('coerces numbers and booleans from strings', () => {
    const config = loadServerConfig({
      ...exampleEnv,
      PORT: '8080',
      RUN_WORKER_IN_API: 'true',
      OCR_ENABLED: 'false',
      QUESTIONS_PER_HOUR: '5',
    });
    expect(config.PORT).toBe(8080);
    expect(config.RUN_WORKER_IN_API).toBe(true);
    expect(config.OCR_ENABLED).toBe(false);
    expect(config.QUESTIONS_PER_HOUR).toBe(5);
  });

  it('rejects a missing SESSION_SECRET and names it', () => {
    const env = { ...exampleEnv };
    delete env.SESSION_SECRET;
    expect(() => loadServerConfig(env)).toThrow(ConfigError);
    expect(() => loadServerConfig(env)).toThrow(/SESSION_SECRET/);
  });

  it('normalizes WEB_ORIGIN to a bare origin', () => {
    const config = loadServerConfig({ ...exampleEnv, WEB_ORIGIN: 'https://docchat.example/' });
    expect(config.WEB_ORIGIN).toBe('https://docchat.example');
  });

  it('requires an https WEB_ORIGIN in production', () => {
    expect(() =>
      loadServerConfig({
        ...exampleEnv,
        NODE_ENV: 'production',
        SESSION_SECRET: 'p'.repeat(40),
        WEB_ORIGIN: 'http://docchat.example',
      }),
    ).toThrow(/WEB_ORIGIN/);
  });

  it('requires APP_DATABASE_URL', () => {
    const env = { ...exampleEnv };
    delete env.APP_DATABASE_URL;
    expect(() => loadServerConfig(env)).toThrow(/APP_DATABASE_URL/);
  });

  it('rejects a non-numeric limit', () => {
    expect(() => loadServerConfig({ ...exampleEnv, MAX_FILE_SIZE_MB: 'ten' })).toThrow(
      /MAX_FILE_SIZE_MB/,
    );
  });

  it('never includes values in the error message', () => {
    const secret = 'short-secret-value';
    try {
      loadServerConfig({ ...exampleEnv, SESSION_SECRET: secret });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).toContain('SESSION_SECRET');
      expect(String(error)).not.toContain(secret);
    }
  });

  it('refuses the dev session secret in production', () => {
    expect(() =>
      loadServerConfig({
        ...exampleEnv,
        NODE_ENV: 'production',
        SESSION_SECRET: DEV_SESSION_SECRET,
      }),
    ).toThrow(/SESSION_SECRET/);
    expect(() =>
      loadServerConfig({
        ...exampleEnv,
        NODE_ENV: 'development',
        SESSION_SECRET: DEV_SESSION_SECRET,
      }),
    ).not.toThrow();
  });
});
