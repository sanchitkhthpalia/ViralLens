import { createLogger, loadServerConfig } from '@docchat/shared';
import { startWorker } from './index';

const config = loadServerConfig();
const logger = createLogger('worker', config.LOG_LEVEL);
const worker = await startWorker({ config, logger });

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) {
    return;
  }
  stopping = true;
  logger.info('shutting down', { signal });
  await worker.stop();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
