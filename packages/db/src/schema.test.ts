import { afterAll, describe, expect, it } from 'vitest';
import { testOwnerUrl } from '../test/env';
import { createPool } from './pool';

const owner = createPool(testOwnerUrl, { applicationName: 'docchat-test', max: 1 });

afterAll(async () => {
  await owner.end();
});

describe('schema', () => {
  it('creates current_chunks as a security_invoker view', async () => {
    const { rows } = await owner.query<{ reloptions: string[] | null }>(
      "SELECT reloptions FROM pg_class WHERE relname = 'current_chunks' AND relkind = 'v'",
    );
    expect(rows[0]?.reloptions).toContain('security_invoker=true');
  });

  it('indexes chunk embeddings with HNSW and the keyword vector with GIN', async () => {
    const { rows } = await owner.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'chunks'",
    );
    const defs = rows.map((row) => row.indexdef);
    expect(defs.some((def) => /USING hnsw \(embedding vector_cosine_ops\)/.test(def))).toBe(true);
    expect(defs.some((def) => /USING gin \(tsv\)/.test(def))).toBe(true);
  });

  it('allows at most one current version per document', async () => {
    const { rows } = await owner.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'document_versions_one_current_idx'",
    );
    expect(rows[0]?.indexdef).toMatch(/UNIQUE INDEX .* WHERE is_current/);
  });

  it('uses composite (parent_id, user_id) foreign keys on every child table', async () => {
    // Every foreign key between two user-owned tables must include user_id
    // on both sides, except references to users(id) itself.
    const { rows } = await owner.query<{ child: string; parent: string; def: string }>(`
      SELECT conrelid::regclass::text AS child, confrelid::regclass::text AS parent,
             pg_get_constraintdef(oid) AS def
      FROM pg_constraint
      WHERE contype = 'f' AND connamespace = 'public'::regnamespace`);
    const nonUserParents = rows.filter((row) => row.parent !== 'users');
    expect(nonUserParents.length).toBeGreaterThan(0);
    for (const row of nonUserParents) {
      expect(row.def, `${row.child} -> ${row.parent}`).toMatch(/user_id\) REFERENCES .*user_id\)/);
    }
  });
});
