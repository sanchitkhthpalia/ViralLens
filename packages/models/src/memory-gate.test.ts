import { describe, expect, it } from 'vitest';
import { registerModel, useModels, withModelsUnloaded } from './memory-gate';

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('memory gate', () => {
  it('waits for running model calls, unloads models, and holds new calls until OCR ends', async () => {
    const events: string[] = [];
    const unregister = registerModel(() => {
      events.push('unload');
      return Promise.resolve();
    });
    let finishSearch = () => {};
    const search = useModels(async () => {
      events.push('search start');
      await new Promise<void>((resolve) => {
        finishSearch = resolve;
      });
      events.push('search end');
    });
    await tick();

    const ocr = withModelsUnloaded(async () => {
      events.push('ocr start');
      await tick();
      events.push('ocr end');
    });
    await tick();
    // A call that arrives while OCR waits or runs goes after it.
    const later = useModels(() => {
      events.push('later call');
      return Promise.resolve();
    });
    await tick();
    expect(events).toEqual(['search start']);

    finishSearch();
    await Promise.all([search, ocr, later]);
    expect(events).toEqual([
      'search start',
      'search end',
      'unload',
      'ocr start',
      'ocr end',
      'later call',
    ]);
    unregister();
  });

  it('runs one exclusive section at a time and recovers from errors', async () => {
    const order: string[] = [];
    const a = withModelsUnloaded(async () => {
      order.push('a');
      await tick();
      throw new Error('ocr failed');
    });
    const b = withModelsUnloaded(() => {
      order.push('b');
      return Promise.resolve();
    });
    await expect(a).rejects.toThrow('ocr failed');
    await b;
    await expect(useModels(() => Promise.resolve('ok'))).resolves.toBe('ok');
    expect(order).toEqual(['a', 'b']);
  });
});
