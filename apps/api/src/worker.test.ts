import { loadServerConfig, silentLogger } from '@docchat/shared';
import { describe, expect, it, vi } from 'vitest';
import { maybeStartWorker } from './worker';

const baseEnv = {
  APP_DATABASE_URL: 'postgres://docchat_app:docchat_app_dev_password@localhost:5433/docchat_test',
  SESSION_SECRET: 'x'.repeat(32),
};

describe('maybeStartWorker', () => {
  it('does not load the worker module when RUN_WORKER_IN_API=false', async () => {
    const importWorker = vi.fn();
    const config = loadServerConfig({ ...baseEnv, RUN_WORKER_IN_API: 'false' });
    await expect(maybeStartWorker(config, silentLogger, importWorker)).resolves.toBeNull();
    expect(importWorker).not.toHaveBeenCalled();
  });

  it('starts the worker in-process when RUN_WORKER_IN_API=true', async () => {
    const config = loadServerConfig({ ...baseEnv, RUN_WORKER_IN_API: 'true' });
    const worker = await maybeStartWorker(config, silentLogger);
    expect(worker).not.toBeNull();
    await worker?.stop();
  });
});
