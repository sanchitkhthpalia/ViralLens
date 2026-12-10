import pg from 'pg';

export type Pool = pg.Pool;

export interface PoolOptions {
  /** Shows up in pg_stat_activity, which helps when reading Neon's dashboard. */
  applicationName: string;
  /** Kept small: Neon's free tier and a 512 MB host don't need many connections. */
  max?: number;
}

export function createPool(connectionString: string, options: PoolOptions): Pool {
  const pool = new pg.Pool({
    connectionString,
    application_name: options.applicationName,
    max: options.max ?? 5,
    idleTimeoutMillis: 30_000,
  });
  // An idle client can error when the server drops it (Neon scales to zero).
  // Without a listener that would crash the process. Log the code only: pg
  // error messages can contain query parameters.
  pool.on('error', (error: Error & { code?: string }) => {
    console.error(
      JSON.stringify({ level: 'error', msg: 'idle pg client error', code: error.code ?? null }),
    );
  });
  return pool;
}
