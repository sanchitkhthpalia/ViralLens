import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createEmbedder, createReranker, EMBEDDING_DIMENSIONS, modelsDir } from './index';

const EMBEDDING_MODEL = 'Xenova/bge-small-en-v1.5';
const RERANKER_MODEL = 'Xenova/ms-marco-MiniLM-L-6-v2';

if (!existsSync(path.join(modelsDir(), EMBEDDING_MODEL))) {
  throw new Error('Model weights are missing. Run `npm run models:download` first.');
}

const dot = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0);

describe('embedder', () => {
  const embedder = createEmbedder({ model: EMBEDDING_MODEL, batchSize: 2 });

  it('returns one unit-length 384-dimension vector per text, in order', async () => {
    const texts = ['The rent is due monthly.', 'Pets need written consent.', 'A third text.'];
    const vectors = await embedder.embedDocuments(texts);
    expect(vectors).toHaveLength(3);
    for (const v of vectors) {
      expect(v).toHaveLength(EMBEDDING_DIMENSIONS);
      expect(dot(v, v)).toBeCloseTo(1, 4);
    }
    // Batching doesn't change the result.
    const [alone] = await embedder.embedDocuments([texts[2] ?? '']);
    expect(dot(alone ?? [], vectors[2] ?? [])).toBeCloseTo(1, 4);
  });

  it('places a paraphrased question nearer the passage that answers it', async () => {
    const [deposit, pets] = await embedder.embedDocuments([
      'The security deposit is returned within 14 days of the end of the tenancy.',
      'Tenants may keep a cat or a dog only with the landlord’s written consent.',
    ]);
    const query = await embedder.embedQuery('When do I get my bond back after moving out?');
    expect(dot(query, deposit ?? [])).toBeGreaterThan(dot(query, pets ?? []));
  });
});

describe('reranker', () => {
  const reranker = createReranker({ model: RERANKER_MODEL });

  it('scores a passage that answers the question above unrelated ones', async () => {
    const scores = await reranker.score('When is the deposit returned?', [
      'Smoke alarms were tested in every room.',
      'The security deposit is returned within 14 days of the end of the tenancy.',
      'The kitchen has a gas stove.',
    ]);
    expect(scores).toHaveLength(3);
    for (const s of scores) {
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThanOrEqual(1);
    }
    expect(scores[1]).toBeGreaterThan(0.5);
    expect(Math.max(scores[0] ?? 1, scores[2] ?? 1)).toBeLessThan(0.05);
    await expect(reranker.score('anything', [])).resolves.toEqual([]);
  });
});
