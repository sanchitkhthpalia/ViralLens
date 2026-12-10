import type { Db, Queue, Storage } from '@docchat/db';
import type { Logger, ServerConfig } from '@docchat/shared';
import express, { type ErrorRequestHandler } from 'express';
import type { PasswordHasher } from './auth/passwords';
import { createRateLimiter } from './auth/rate-limit';
import { authRouter } from './auth/routes';
import { sameOriginOnly } from './auth/same-origin';
import { createSessionCookie } from './auth/session-cookie';
import { documentsRouter, usageRouter } from './documents/routes';

export interface AppDeps {
  logger: Logger;
  db: Db;
  config: ServerConfig;
  passwords: PasswordHasher;
  queue: Queue;
  storage: Storage;
}

export function createApp(deps: AppDeps): express.Express {
  const { logger, db, config, passwords, queue, storage } = deps;
  const app = express();
  app.disable('x-powered-by');
  // req.ip comes from X-Forwarded-For, this many proxies back.
  app.set('trust proxy', config.TRUST_PROXY_HOPS);
  app.use(express.json({ limit: '100kb' }));

  // Wake-up ping for the free host. No database or model work, so it answers
  // as soon as the process is up.
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.use(sameOriginOnly(config.WEB_ORIGIN));

  const cookie = createSessionCookie(config);
  const limiter = createRateLimiter(db, config.SESSION_SECRET, logger);
  app.use('/auth', authRouter({ db, config, logger, passwords, limiter, cookie }));
  app.use('/documents', documentsRouter({ db, config, logger, queue, storage, limiter, cookie }));
  app.use('/usage', usageRouter({ db, config, cookie }));

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Log the error type and code only: messages can contain user content or
  // query parameters.
  const errorHandler: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      // Body parser errors: malformed JSON, body too large.
      res.status(status).json({ error: 'The request could not be read.' });
      return;
    }
    const name = error instanceof Error ? error.name : 'UnknownError';
    const code = (error as { code?: unknown }).code;
    logger.error('request failed', { error: name, code: typeof code === 'string' ? code : null });
    res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
  };
  app.use(errorHandler);

  return app;
}
