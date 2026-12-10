import { loadServerConfig, silentLogger } from '@docchat/shared';
import { describe, expect, it } from 'vitest';
import { startWorker } from './index';

const config = loadServerConfig({
  APP_DATABASE_URL: 'postgres://docchat_app:docchat_app_dev_password@localhost:5433/docchat_test',
  SESSION_SECRET: 'x'.repeat(32),
});

describe('startWorker', () => {
  it('starts and stops cleanly', async () => {
    const worker = await startWorker({ config, logger: silentLogger });
    await expect(worker.stop()).resolves.toBeUndefined();
  });
});
