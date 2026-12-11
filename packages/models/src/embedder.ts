import type { FeatureExtractionPipeline } from '@huggingface/transformers';
import { registerModel, useModels } from './memory-gate';
import { loadTransformers, MODEL_DTYPE, sessionOptions } from './runtime';

/** The vector size of chunks.embedding. Changing it needs a migration. */
export const EMBEDDING_DIMENSIONS = 384;

export interface Embedder {
  readonly dimensions: number;
  /** One vector per text, in order, unit length. */
  embedDocuments(texts: readonly string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}

interface Prefixes {
  query: string;
  document: string;
  pooling: 'cls' | 'mean';
}

/**
 * Each model family was trained with its own input format. bge wants an
 * instruction before short queries and CLS pooling; e5 wants "query: " and
 * "passage: " and mean pooling.
 */
function prefixesFor(model: string): Prefixes {
  const name = model.toLowerCase();
  if (name.includes('e5')) {
    return { query: 'query: ', document: 'passage: ', pooling: 'mean' };
  }
  if (name.includes('bge')) {
    return {
      query: 'Represent this sentence for searching relevant passages: ',
      document: '',
      pooling: 'cls',
    };
  }
  return { query: '', document: '', pooling: 'mean' };
}

export interface EmbedderOptions {
  model: string;
  /**
   * Texts per forward pass. Memory grows with batch x length squared: with
   * 480-token chunks, 4 per batch peaked about 140 MB above 2 per batch, for
   * no gain in speed on a small CPU.
   */
  batchSize?: number;
  /** Keep onnxruntime's memory arena (faster, holds its peak). Default false. */
  memoryArena?: boolean;
  /** onnxruntime threads per inference. Omitted: one per CPU core. */
  threads?: number;
}

const shared = new Map<string, Embedder>();

/**
 * The process-wide embedder for a model. The api and an in-process worker
 * share it, so the model is loaded once per process.
 */
export function sharedEmbedder(model: string): Embedder {
  let embedder = shared.get(model);
  if (!embedder) {
    embedder = createEmbedder({ model });
    shared.set(model, embedder);
  }
  return embedder;
}

/**
 * A transformers.js embedder. The model loads on the first call and stays
 * loaded for the life of the process.
 */
export function createEmbedder({
  model,
  batchSize = 2,
  memoryArena = false,
  threads,
}: EmbedderOptions): Embedder {
  const prefixes = prefixesFor(model);
  let extractor: Promise<FeatureExtractionPipeline> | undefined;

  const load = () => {
    extractor ??= loadTransformers().then(({ pipeline }) =>
      pipeline('feature-extraction', model, {
        dtype: MODEL_DTYPE,
        session_options: sessionOptions({ memoryArena, threads }),
      }),
    );
    // A failed load is not cached, so the next call can try again.
    extractor.catch(() => {
      extractor = undefined;
    });
    return extractor;
  };
  registerModel(async () => {
    const loaded = extractor;
    extractor = undefined;
    if (loaded) {
      await (await loaded.catch(() => null))?.dispose();
    }
  });

  const embed = (texts: readonly string[]) => useModels(() => embedLoaded(texts));
  const embedLoaded = async (texts: readonly string[]): Promise<number[][]> => {
    const run = await load();
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize);
      const output = await run(batch, { pooling: prefixes.pooling, normalize: true });
      const rows = output.tolist() as number[][];
      output.dispose();
      vectors.push(...rows);
    }
    for (const vector of vectors) {
      if (vector.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(
          `embedding model returned ${vector.length} dimensions, expected ${EMBEDDING_DIMENSIONS}`,
        );
      }
    }
    return vectors;
  };

  return {
    dimensions: EMBEDDING_DIMENSIONS,
    embedDocuments: (texts) => embed(texts.map((text) => prefixes.document + text)),
    embedQuery: async (text) => {
      const [vector] = await embed([prefixes.query + text]);
      if (!vector) {
        throw new Error('embedding model returned no vector');
      }
      return vector;
    },
  };
}
