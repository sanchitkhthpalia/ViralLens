import { createDb, postgresStorage, startQueue } from '@docchat/db';
import { createLogger, loadServerConfig } from '@docchat/shared';
import { createApp } from './app';
import { createPasswordHasher } from './auth/passwords';
import { maybeStartWorker } from './worker';

const config = loadServerConfig();
const logger = createLogger('api', config.LOG_LEVEL);

// Refuse to start if the database role could bypass row-level security.
const db = createDb(config.APP_DATABASE_URL, { applicationName: 'docchat-api' });
try {
  await db.assertSafeRole();
} catch (error) {
  logger.error('database role check failed', {
    error: error instanceof Error ? error.name : 'UnknownError',
    detail: error instanceof Error && error.name === 'UnsafeRoleError' ? error.message : null,
  });
  process.exit(1);
}

const passwords = createPasswordHasher();
await passwords.warmUp();

// One pg-boss instance per process. Its maintenance (deleting finished
// jobs) runs where the worker runs.
const queue = await startQueue({
  connectionString: config.APP_DATABASE_URL,
  applicationName: 'docchat-api-queue',
  supervise: config.RUN_WORKER_IN_API,
  logger,
});

const app = createApp({ logger, db, config, passwords, queue, storage: postgresStorage });
const server = app.listen(config.PORT, () => {
  logger.info('api listening', { port: config.PORT, workerInProcess: config.RUN_WORKER_IN_API });
});
const worker = await maybeStartWorker(config, logger, { db, queue });

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) {
    return;
  }
  stopping = true;
  logger.info('shutting down', { signal });
  await worker?.stop();
  server.close(() => {
    void queue
      .stop()
      .then(() => db.close())
      .finally(() => process.exit(0));
  });
  // Don't wait forever on open keep-alive connections.
  setTimeout(() => process.exit(0), 10_000).unref();
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
