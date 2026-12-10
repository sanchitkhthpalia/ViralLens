import type { Db, Queue } from '@docchat/db';
import type { Logger, ServerConfig } from '@docchat/shared';
import type { WorkerHandle, WorkerOptions } from '@docchat/worker';

type WorkerModule = { startWorker: (options: WorkerOptions) => Promise<WorkerHandle> };

/**
 * Starts the ingestion worker inside the api process when RUN_WORKER_IN_API
 * is true. The module is imported only then, so its dependencies (parsers,
 * OCR, models) stay out of memory otherwise.
 */
export async function maybeStartWorker(
  config: ServerConfig,
  logger: Logger,
  shared: { db: Db; queue: Queue },
  importWorker: () => Promise<WorkerModule> = () => import('@docchat/worker'),
): Promise<WorkerHandle | null> {
  if (!config.RUN_WORKER_IN_API) {
    return null;
  }
  const { startWorker } = await importWorker();
  return startWorker({ config, logger, ...shared });
}
