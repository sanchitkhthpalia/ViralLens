import { createDb, startQueue } from '@docchat/db';
import { createLogger, loadServerConfig } from '@docchat/shared';
import { startWorker } from './index';

const config = loadServerConfig();
const logger = createLogger('worker', config.LOG_LEVEL);

const db = createDb(config.APP_DATABASE_URL, { applicationName: 'docchat-worker', max: 3 });
try {
  await db.assertSafeRole();
} catch (error) {
  logger.error('database role check failed', {
    error: error instanceof Error ? error.name : 'UnknownError',
  });
  process.exit(1);
}
// This process runs pg-boss maintenance, which deletes finished jobs.
const queue = await startQueue({
  connectionString: config.APP_DATABASE_URL,
  applicationName: 'docchat-worker-queue',
  supervise: true,
  logger,
});
const worker = await startWorker({ config, logger, db, queue });

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) {
    return;
  }
  stopping = true;
  logger.info('shutting down', { signal });
  await worker.stop();
  await queue.stop();
  await db.close();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
