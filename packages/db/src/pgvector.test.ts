import { afterAll, describe, expect, it } from 'vitest';
import { createPool } from './pool';

// Runs against the postgres-test service from docker compose.
const url =
  process.env.TEST_DATABASE_URL ?? 'postgres://docchat:docchat@localhost:5433/docchat_test';
const pool = createPool(url, { applicationName: 'docchat-test', max: 1 });

afterAll(async () => {
  await pool.end();
});

function versionAtLeast(version: string, major: number, minor: number): boolean {
  const [maj = 0, min = 0] = version.split('.').map(Number);
  return maj > major || (maj === major && min >= minor);
}

describe('test database', () => {
  it('ships pgvector 0.8 or later (needed for iterative index scans)', async () => {
    const result = await pool.query<{ default_version: string }>(
      "SELECT default_version FROM pg_available_extensions WHERE name = 'vector'",
    );
    const version = result.rows[0]?.default_version;
    expect(version, 'pgvector extension is not available').toBeDefined();
    expect(versionAtLeast(version ?? '0.0', 0, 8)).toBe(true);
  });
});
