import path from 'node:path';
import { MigrationError, runMigrations } from './migrations';

// CLI entry: `npm run db:migrate`, and the compose `migrate` service.
// MIGRATIONS_DIR is set in the Docker image, where this file is bundled.
async function main(): Promise<void> {
  const ownerUrl = process.env.DATABASE_URL;
  const appPassword = process.env.APP_DB_PASSWORD;
  if (!ownerUrl || !appPassword) {
    console.error(
      'DATABASE_URL and APP_DB_PASSWORD must be set. Copy .env.example to .env or export them.',
    );
    process.exit(1);
  }
  const migrationsDir =
    process.env.MIGRATIONS_DIR ?? path.resolve(import.meta.dirname, '../migrations');
  const result = await runMigrations({
    ownerUrl,
    appPassword,
    migrationsDir,
    log: (msg, fields) => console.log(JSON.stringify({ level: 'info', msg, ...fields })),
  });
  console.log(
    JSON.stringify({ level: 'info', msg: 'migrations complete', applied: result.applied.length }),
  );
}

main().catch((error: unknown) => {
  // Only the error type and code: pg messages can echo SQL or parameters.
  const fields =
    error instanceof MigrationError
      ? { error: error.name, detail: error.message }
      : {
          error: error instanceof Error ? error.name : 'UnknownError',
          code: (error as { code?: string }).code ?? null,
        };
  console.error(JSON.stringify({ level: 'error', msg: 'migration failed', ...fields }));
  process.exit(1);
});
