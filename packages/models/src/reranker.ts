import type { PreTrainedModel, PreTrainedTokenizer } from '@huggingface/transformers';
import { registerModel, useModels } from './memory-gate';
import { loadTransformers, MODEL_DTYPE, sessionOptions } from './runtime';

export interface Reranker {
  /**
   * Scores how well each passage answers the query, from 0 to 1, in the
   * order given. Scores from different queries are comparable.
   */
  score(query: string, passages: readonly string[]): Promise<number[]>;
}

export interface RerankerOptions {
  model: string;
  /** Pairs per forward pass. 4 kept 30 reranked chunks near 300 MB with the embedder loaded. */
  batchSize?: number;
  /** Keep onnxruntime's memory arena (faster, holds its peak). Default false. */
  memoryArena?: boolean;
  /** onnxruntime threads per inference. Omitted: one per CPU core. */
  threads?: number;
}

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

const shared = new Map<string, Reranker>();

/** The process-wide reranker for a model, loaded once per process. */
export function sharedReranker(model: string): Reranker {
  let reranker = shared.get(model);
  if (!reranker) {
    reranker = createReranker({ model });
    shared.set(model, reranker);
  }
  return reranker;
}

/**
 * A local cross-encoder (ms-marco MiniLM class). It reads the query and a
 * passage together, which ranks better than comparing two embeddings. Loads
 * on first use and stays loaded.
 */
export function createReranker({
  model,
  batchSize = 4,
  memoryArena = false,
  threads,
}: RerankerOptions): Reranker {
  let loading: Promise<{ tokenizer: PreTrainedTokenizer; model: PreTrainedModel }> | undefined;

  const load = () => {
    loading ??= loadTransformers().then(async (t) => ({
      tokenizer: await t.AutoTokenizer.from_pretrained(model),
      model: await t.AutoModelForSequenceClassification.from_pretrained(model, {
        dtype: MODEL_DTYPE,
        session_options: sessionOptions({ memoryArena, threads }),
      }),
    }));
    loading.catch(() => {
      loading = undefined;
    });
    return loading;
  };
  registerModel(async () => {
    const loaded = loading;
    loading = undefined;
    if (loaded) {
      await (await loaded.catch(() => null))?.model.dispose();
    }
  });

  const scoreLoaded = async (query: string, passages: readonly string[]) => {
    const { tokenizer, model: classifier } = await load();
    const scores: number[] = [];
    for (let i = 0; i < passages.length; i += batchSize) {
      const batch = passages.slice(i, i + batchSize);
      const inputs = tokenizer(
        batch.map(() => query),
        { text_pair: [...batch], padding: true, truncation: true },
      );
      const output = (await classifier(inputs)) as { logits: { tolist(): unknown } };
      const logits = output.logits.tolist() as number[][];
      scores.push(...logits.map((row) => sigmoid(row[0] ?? Number.NEGATIVE_INFINITY)));
    }
    return scores;
  };

  return {
    score: (query, passages) =>
      passages.length === 0 ? Promise.resolve([]) : useModels(() => scoreLoaded(query, passages)),
  };
}
