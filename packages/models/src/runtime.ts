import path from 'node:path';
import type * as TransformersModule from '@huggingface/transformers';

/**
 * Where model weights live. Docker images set MODELS_DIR (the weights are
 * downloaded at build time); local dev uses `.models/` in the repo root,
 * filled by `npm run models:download`.
 */
export function modelsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.MODELS_DIR ?? path.resolve(import.meta.dirname, '../../../.models');
}

type Transformers = typeof TransformersModule;

let loaded: Promise<Transformers> | undefined;

/**
 * Imports transformers.js once, configured to read weights only from
 * modelsDir() and never fetch anything. A missing file fails loudly instead
 * of being downloaded at runtime.
 */
export function loadTransformers(): Promise<Transformers> {
  loaded ??= import('@huggingface/transformers').then((transformers) => {
    const { env, LogLevel } = transformers;
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.localModelPath = modelsDir();
    env.useFSCache = false;
    env.useBrowserCache = false;
    env.logLevel = LogLevel.ERROR;
    return transformers;
  });
  return loaded;
}

/** The quantized (int8) ONNX weights: about a quarter of the fp32 size. */
export const MODEL_DTYPE = 'q8';

/**
 * onnxruntime keeps a memory arena that grows to the largest batch it has
 * seen and never shrinks. Attention on 512-token inputs needs about
 * batch x 12 heads x 512 x 512 x 4 bytes (25 MB per text), so one large
 * batch would pin hundreds of MB for the life of the process. With the
 * arena off, that memory is returned after each run.
 */
export function sessionOptions({
  memoryArena,
  threads,
}: {
  memoryArena: boolean;
  threads: number | undefined;
}): {
  enableCpuMemArena?: boolean;
  enableMemPattern?: boolean;
  intraOpNumThreads?: number;
  interOpNumThreads?: number;
} {
  return {
    ...(memoryArena ? {} : { enableCpuMemArena: false, enableMemPattern: false }),
    ...(threads ? { intraOpNumThreads: threads, interOpNumThreads: 1 } : {}),
  };
}
