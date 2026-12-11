import { createDb, type Queue } from '@docchat/db';
import { loadServerConfig, silentLogger } from '@docchat/shared';
import { describe, expect, it, vi } from 'vitest';
import { maybeStartWorker } from './worker';

const baseEnv = {
  APP_DATABASE_URL: 'postgres://docchat_app:docchat_app_dev_password@localhost:5433/docchat_test',
  SESSION_SECRET: 'x'.repeat(32),
};

const workIngest = vi.fn(() => Promise.resolve());
const queue: Queue = {
  sendIngest: () => Promise.reject(new Error('not used')),
  workIngest,
  sendSummary: () => Promise.reject(new Error('not used')),
  workSummary: vi.fn(() => Promise.resolve()),
  stopWorking: () => Promise.resolve(),
  stop: () => Promise.resolve(),
};
// Never connects: the worker only queries when a job arrives.
const shared = { db: createDb(baseEnv.APP_DATABASE_URL, { applicationName: 'test' }), queue };

describe('maybeStartWorker', () => {
  it('does not load the worker module when RUN_WORKER_IN_API=false', async () => {
    const importWorker = vi.fn();
    const config = loadServerConfig({ ...baseEnv, RUN_WORKER_IN_API: 'false' });
    await expect(maybeStartWorker(config, silentLogger, shared, importWorker)).resolves.toBeNull();
    expect(importWorker).not.toHaveBeenCalled();
  });

  it('starts the worker in-process when RUN_WORKER_IN_API=true', async () => {
    const config = loadServerConfig({ ...baseEnv, RUN_WORKER_IN_API: 'true' });
    const worker = await maybeStartWorker(config, silentLogger, shared);
    expect(worker).not.toBeNull();
    expect(workIngest).toHaveBeenCalledWith(config.INGESTION_CONCURRENCY, expect.any(Function));
    await worker?.stop();
  });
});
