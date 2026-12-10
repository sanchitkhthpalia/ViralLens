import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { migrationsDir, testAppPassword, testOwnerUrl } from '../test/env';
import { APP_ROLE, MigrationError, runMigrations } from './migrations';
import { createPool } from './pool';

const owner = createPool(testOwnerUrl, { applicationName: 'docchat-test', max: 1 });

afterAll(async () => {
  await owner.end();
});

const options = { ownerUrl: testOwnerUrl, appPassword: testAppPassword, migrationsDir };

describe('runMigrations', () => {
  it('applies nothing on a second run (global setup already migrated)', async () => {
    await expect(runMigrations(options)).resolves.toEqual({ applied: [] });
  });

  it('stops when an applied migration file was edited', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'docchat-migrations-'));
    try {
      await cp(migrationsDir, dir, { recursive: true });
      await writeFile(
        path.join(dir, '0001_extensions_and_roles.sql'),
        '-- edited after it was applied\n',
        { flag: 'a' },
      );
      await expect(runMigrations({ ...options, migrationsDir: dir })).rejects.toThrow(
        MigrationError,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects a short app password', async () => {
    await expect(runMigrations({ ...options, appPassword: 'short' })).rejects.toThrow(
      /at least 12/,
    );
  });
});

describe('roles', () => {
  it('creates docchat_app as a login role that cannot bypass RLS', async () => {
    const { rows } = await owner.query<{
      rolcanlogin: boolean;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreaterole: boolean;
      rolcreatedb: boolean;
    }>(
      'SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = $1',
      [APP_ROLE],
    );
    expect(rows).toEqual([
      {
        rolcanlogin: true,
        rolsuper: false,
        rolbypassrls: false,
        rolcreaterole: false,
        rolcreatedb: false,
      },
    ]);
  });

  it('creates docchat_auth as a role that cannot log in or bypass RLS', async () => {
    const { rows } = await owner.query<{ rolcanlogin: boolean; rolbypassrls: boolean }>(
      "SELECT rolcanlogin, rolbypassrls FROM pg_roles WHERE rolname = 'docchat_auth'",
    );
    expect(rows).toEqual([{ rolcanlogin: false, rolbypassrls: false }]);
  });
});
