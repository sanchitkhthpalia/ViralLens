import { afterAll, describe, expect, it } from 'vitest';
import { testOwnerUrl } from '../test/env';
import { createPool } from './pool';

const owner = createPool(testOwnerUrl, { applicationName: 'docchat-test', max: 1 });

afterAll(async () => {
  await owner.end();
});

// Tables without user data. Everything else in public must be isolated.
const NON_USER_TABLES = ['schema_migrations', 'llm_daily_usage', 'auth_rate_limits'];

describe('row-level security', () => {
  it('is enabled and forced, with a docchat_app policy, on every user-owned table', async () => {
    const { rows } = await owner.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      app_policies: number;
    }>(`
      SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
             (SELECT count(*)::int FROM pg_policy p
               WHERE p.polrelid = c.oid
                 AND 'docchat_app'::regrole = ANY (p.polroles)) AS app_policies
      FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
      ORDER BY c.relname`);
    const userTables = rows.filter((row) => !NON_USER_TABLES.includes(row.relname));
    expect(userTables.length).toBeGreaterThanOrEqual(11);
    for (const row of userTables) {
      expect(row, row.relname).toMatchObject({
        relrowsecurity: true,
        relforcerowsecurity: true,
      });
      expect(row.app_policies, `${row.relname} policies`).toBeGreaterThan(0);
    }
  });

  // public holds all user data. docchat_app owns the pgboss queue tables
  // (IDs only), so it has every privilege there, by design.
  it('gives docchat_app no TRUNCATE, REFERENCES or TRIGGER on any public table', async () => {
    const { rows } = await owner.query<{ table_name: string; privilege_type: string }>(`
      SELECT table_name, privilege_type FROM information_schema.table_privileges
      WHERE grantee = 'docchat_app' AND table_schema = 'public'
        AND privilege_type IN ('TRUNCATE', 'REFERENCES', 'TRIGGER')`);
    expect(rows).toEqual([]);
  });

  it('gives docchat_app no access to schema_migrations', async () => {
    const { rows } = await owner.query<{ allowed: boolean }>(
      "SELECT has_table_privilege('docchat_app', 'schema_migrations', 'SELECT') AS allowed",
    );
    expect(rows[0]?.allowed).toBe(false);
  });

  it('lets docchat_app create objects only in the pgboss schema', async () => {
    const { rows } = await owner.query<{ nspname: string; allowed: boolean }>(`
      SELECT nspname, has_schema_privilege('docchat_app', oid, 'CREATE') AS allowed
      FROM pg_namespace
      WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
      ORDER BY nspname`);
    expect(rows.filter((row) => row.allowed).map((row) => row.nspname)).toEqual(['pgboss']);
  });
});
