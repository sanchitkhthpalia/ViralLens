import { createPool } from './pool';

// Migration runner. Phase 0 only checks that the database is reachable;
// Phase 1 adds the SQL migrations and applies them here.
async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set. Copy .env.example to .env or export it.');
    process.exit(1);
  }
  const pool = createPool(url, { applicationName: 'docchat-migrate', max: 1 });
  try {
    await pool.query('SELECT 1');
    console.log(JSON.stringify({ level: 'info', msg: 'database reachable, no migrations yet' }));
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  const code = (error as { code?: string }).code ?? null;
  console.error(JSON.stringify({ level: 'error', msg: 'migration failed', code }));
  process.exit(1);
});
