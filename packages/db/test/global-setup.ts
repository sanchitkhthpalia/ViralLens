import pg from 'pg';
import { runMigrations } from '../src/migrations';
import { migrationsDir, testAppPassword, testOwnerUrl } from './env';

/**
 * Wipes the test database and applies every migration, once per test run.
 * Refuses to touch a database whose name doesn't end in _test.
 */
export default async function setup(): Promise<void> {
  const dbName = new URL(testOwnerUrl).pathname.slice(1);
  if (!dbName.endsWith('_test')) {
    throw new Error(`Refusing to reset "${dbName}": test database names must end in _test`);
  }
  const client = new pg.Client({ connectionString: testOwnerUrl });
  await client.connect();
  try {
    await client.query(`
      DROP SCHEMA IF EXISTS pgboss CASCADE;
      DROP SCHEMA IF EXISTS auth CASCADE;
      DROP SCHEMA public CASCADE;
      CREATE SCHEMA public;`);
  } finally {
    await client.end();
  }
  await runMigrations({ ownerUrl: testOwnerUrl, appPassword: testAppPassword, migrationsDir });
}
