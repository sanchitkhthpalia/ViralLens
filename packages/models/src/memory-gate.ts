/**
 * Keeps the local models and the OCR engine out of memory at the same time.
 *
 * The free host has 512 MB. The embedder and reranker take about 150 MB
 * loaded and more while running; tesseract takes about 270 MB while it reads
 * scanned pages. Together they can exceed the limit, and the process is
 * killed. So OCR runs inside withModelsUnloaded: it waits for model calls in
 * progress, unloads every model, and makes new model calls wait until it
 * has finished. Models load again on their next use (about a second).
 *
 * This matters when the worker runs inside the api process, or after the
 * worker has embedded one document and keeps the embedder loaded. A search
 * that arrives during OCR waits instead of crashing the process.
 */

type Release = () => Promise<void>;

let running = 0;
let exclusive: Promise<void> | null = null;
const idleWaiters: (() => void)[] = [];
const releasers = new Set<Release>();

/** Registers a function that unloads a model. Returns a function to unregister it. */
export function registerModel(release: Release): () => void {
  releasers.add(release);
  return () => releasers.delete(release);
}

/** Runs a model call (load or inference). Waits while OCR holds the memory. */
export async function useModels<T>(fn: () => Promise<T>): Promise<T> {
  while (exclusive) {
    await exclusive;
  }
  running += 1;
  try {
    return await fn();
  } finally {
    running -= 1;
    if (running === 0) {
      for (const wake of idleWaiters.splice(0)) wake();
    }
  }
}

/** Unloads every model, then runs fn with no model calls allowed. */
export async function withModelsUnloaded<T>(fn: () => Promise<T>): Promise<T> {
  while (exclusive) {
    await exclusive;
  }
  let finish = () => {};
  exclusive = new Promise<void>((resolve) => {
    finish = resolve;
  });
  try {
    if (running > 0) {
      await new Promise<void>((resolve) => idleWaiters.push(resolve));
    }
    for (const release of releasers) {
      await release();
    }
    return await fn();
  } finally {
    exclusive = null;
    finish();
  }
}
