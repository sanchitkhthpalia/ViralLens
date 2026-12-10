import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { testAppUrl, testOwnerUrl } from '../test/env';
import { sleep } from '../test/helpers';
import { createDb } from './db';
import { createPool } from './pool';

const db = createDb(testAppUrl, { applicationName: 'docchat-test', max: 4 });
const owner = createPool(testOwnerUrl, { applicationName: 'docchat-test', max: 1 });

afterAll(async () => {
  await Promise.all([db.close(), owner.end()]);
});

describe('rateLimits', () => {
  it('counts hits within a window', async () => {
    const key = randomBytes(32);
    const first = await db.rateLimits.hit(key, 60);
    const second = await db.rateLimits.hit(key, 60);
    expect([first.hits, second.hits]).toEqual([1, 2]);
    expect(second.resetAt.getTime()).toBe(first.resetAt.getTime());
    expect(first.resetAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('counts concurrent hits exactly', async () => {
    const key = randomBytes(32);
    const results = await Promise.all(Array.from({ length: 10 }, () => db.rateLimits.hit(key, 60)));
    expect(results.map((r) => r.hits).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
  });

  it('starts a new window after the old one ends', async () => {
    const key = randomBytes(32);
    await db.rateLimits.hit(key, 1);
    await db.rateLimits.hit(key, 1);
    await sleep(1_100);
    expect((await db.rateLimits.hit(key, 1)).hits).toBe(1);
  });

  it('keeps separate counts per key', async () => {
    const [a, b] = [randomBytes(32), randomBytes(32)];
    await db.rateLimits.hit(a, 60);
    await db.rateLimits.hit(a, 60);
    expect((await db.rateLimits.hit(b, 60)).hits).toBe(1);
  });

  it('rejects keys that are not 32 bytes', async () => {
    await expect(db.rateLimits.hit(Buffer.from('raw-email@example.test'), 60)).rejects.toThrow(
      RangeError,
    );
  });

  it('purges old windows', async () => {
    const key = randomBytes(32);
    await db.rateLimits.hit(key, 60);
    await owner.query(
      "UPDATE auth_rate_limits SET window_start = now() - interval '2 days' WHERE key = $1",
      [key],
    );
    expect(await db.rateLimits.purge(86_400)).toBeGreaterThanOrEqual(1);
    const { rowCount } = await owner.query('SELECT 1 FROM auth_rate_limits WHERE key = $1', [key]);
    expect(rowCount).toBe(0);
  });
});
