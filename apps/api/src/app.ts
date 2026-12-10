import type { Logger } from '@docchat/shared';
import express, { type ErrorRequestHandler } from 'express';

export interface AppDeps {
  logger: Logger;
}

export function createApp({ logger }: AppDeps): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '100kb' }));

  // Wake-up ping for the free host. No database or model work, so it answers
  // as soon as the process is up.
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Log the error type and code only: messages can contain user content or
  // query parameters.
  const errorHandler: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    const name = error instanceof Error ? error.name : 'UnknownError';
    const code = (error as { code?: unknown }).code;
    logger.error('request failed', { error: name, code: typeof code === 'string' ? code : null });
    res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
  };
  app.use(errorHandler);

  return app;
}
