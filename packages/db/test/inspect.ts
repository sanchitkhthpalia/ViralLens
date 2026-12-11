// Whole-database inspection for deletion tests. Connects as the test
// database's superuser, which RLS doesn't apply to, so it sees every row of
// every user. Tests only.
import pg from 'pg';
import { testOwnerUrl } from './env';

const SCHEMAS = ['public', 'auth', 'pgboss'];

async function withOwner<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: testOwnerUrl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Every table and partitioned table in our schemas, partitions left out. */
async function tables(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ name: string }>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND n.nspname = ANY ($1)
     ORDER BY 1`,
    [SCHEMAS],
  );
  return rows.map((r) => r.name);
}

/**
 * "table: needle" for every table with a row whose text form contains the
 * needle, ignoring case. bytea columns print as hex, so each needle is also
 * looked for as the hex of its UTF-8 bytes: that finds file contents.
 */
export async function tablesMentioning(needles: string[]): Promise<string[]> {
  return withOwner(async (client) => {
    const hits: string[] = [];
    for (const table of await tables(client)) {
      for (const needle of needles) {
        const hex = Buffer.from(needle, 'utf8').toString('hex');
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${table} t
           WHERE strpos(lower(t::text), lower($1)) > 0 OR strpos(lower(t::text), $2) > 0`,
          [needle, hex],
        );
        if ((rows[0]?.n ?? 0) > 0) hits.push(`${table}: ${needle}`);
      }
    }
    return hits;
  });
}

/** "table: count" for every table holding rows with this user_id (users: id). */
export async function rowsOwnedBy(userId: string): Promise<string[]> {
  return withOwner(async (client) => {
    const { rows: columns } = await client.query<{ name: string; column: string }>(
      `SELECT format('%I.%I', c.table_schema, c.table_name) AS name, c.column_name AS column
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
       WHERE c.table_schema = ANY ($1) AND t.table_type = 'BASE TABLE'
         AND (c.column_name = 'user_id' OR (c.table_name = 'users' AND c.column_name = 'id'))`,
      [SCHEMAS],
    );
    const found: string[] = [];
    for (const { name, column } of columns) {
      const { rows } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${name} WHERE ${pg.escapeIdentifier(column)} = $1`,
        [userId],
      );
      if ((rows[0]?.n ?? 0) > 0) found.push(`${name}: ${rows[0]?.n}`);
    }
    return found;
  });
}
