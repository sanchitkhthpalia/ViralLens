import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

export const APP_ROLE = 'docchat_app';

// Arbitrary constant: only one migration run at a time per database.
const MIGRATION_LOCK_ID = 727_431_001;
const FILE_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/;

export interface MigrateOptions {
  /** Owner connection. Only migrations use it. */
  ownerUrl: string;
  /** Password for docchat_app, set on every run so env changes apply. */
  appPassword: string;
  migrationsDir: string;
  log?: (msg: string, fields?: Record<string, string | number>) => void;
}

export interface MigrateResult {
  applied: string[];
}

export class MigrationError extends Error {
  override name = 'MigrationError';
}

interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
}

async function readMigrations(dir: string): Promise<MigrationFile[]> {
  const names = (await readdir(dir)).filter((name) => FILE_PATTERN.test(name)).sort();
  return Promise.all(
    names.map(async (name) => {
      const sql = await readFile(path.join(dir, name), 'utf8');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    }),
  );
}

/**
 * Creates docchat_app if it is missing and sets its password. CREATE sets
 * every attribute explicitly. ALTER only touches LOGIN and PASSWORD, because
 * Postgres lets only superusers name SUPERUSER or BYPASSRLS in ALTER ROLE,
 * and the Neon owner is not a superuser. The api checks the attributes at
 * startup instead (Db.assertSafeRole).
 */
async function ensureAppRole(client: pg.Client, password: string): Promise<void> {
  const literal = client.escapeLiteral(password);
  const existing = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [APP_ROLE]);
  if (existing.rowCount === 0) {
    await client.query(
      `CREATE ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD ${literal}`,
    );
  } else {
    await client.query(`ALTER ROLE ${APP_ROLE} WITH LOGIN PASSWORD ${literal}`);
  }
}

/**
 * Applies pending SQL migrations in file-name order, each in its own
 * transaction. An applied file whose content changed stops the run: write a
 * new migration instead of editing an old one.
 */
export async function runMigrations(options: MigrateOptions): Promise<MigrateResult> {
  if (options.appPassword.length < 12) {
    throw new MigrationError('APP_DB_PASSWORD must be at least 12 characters');
  }
  const log = options.log ?? (() => {});
  const migrations = await readMigrations(options.migrationsDir);
  const client = new pg.Client({
    connectionString: options.ownerUrl,
    application_name: 'docchat-migrate',
  });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    await ensureAppRole(client, options.appPassword);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const done = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM schema_migrations',
    );
    const appliedChecksums = new Map(done.rows.map((row) => [row.name, row.checksum]));

    const applied: string[] = [];
    for (const migration of migrations) {
      const previous = appliedChecksums.get(migration.name);
      if (previous !== undefined) {
        if (previous !== migration.checksum) {
          throw new MigrationError(
            `${migration.name} changed after it was applied. Add a new migration instead.`,
          );
        }
        continue;
      }
      const started = Date.now();
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [
          migration.name,
          migration.checksum,
        ]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
      applied.push(migration.name);
      log('migration applied', { name: migration.name, ms: Date.now() - started });
    }
    return { applied };
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => {});
    await client.end();
  }
}
