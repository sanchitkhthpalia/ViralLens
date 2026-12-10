import type { Logger, ServerConfig } from '@docchat/shared';

export interface WorkerHandle {
  stop(): Promise<void>;
}

export interface WorkerOptions {
  config: ServerConfig;
  logger: Logger;
}

/**
 * Starts the ingestion worker. It runs as its own process (compose) or inside
 * the api process when RUN_WORKER_IN_API=true (the free host has no
 * always-on worker). Phase 3 connects it to the pg-boss queue; for now it
 * starts and idles.
 */
export function startWorker({ config, logger }: WorkerOptions): Promise<WorkerHandle> {
  // Keeps a standalone worker process alive until the queue holds it open.
  const keepAlive = setInterval(() => {}, 60_000);
  logger.info('worker started', { concurrency: config.INGESTION_CONCURRENCY });

  return Promise.resolve({
    stop() {
      clearInterval(keepAlive);
      logger.info('worker stopped');
      return Promise.resolve();
    },
  });
}
