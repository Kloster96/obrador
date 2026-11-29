import express, { type Express } from 'express';
import type { Logger } from 'pino';
import type { HealthResponse } from '@obrador/shared';
import { errorHandler, notFoundHandler } from './http/error-handler.js';
import { requestContext } from './http/request-context.js';
import { requestTimeout } from './http/request-timeout.js';
import { corsPolicy, securityHeaders } from './http/security.js';

export interface AppOptions {
  logger: Logger;
  /** Browser origin allowed by CORS. */
  webOrigin?: string;
  requestTimeoutMs?: number;
  /**
   * Express `trust proxy`: false (default) ignores X-Forwarded-For, a number trusts that many
   * proxy hops (1 behind Caddy). `req.ip`, the rate limiter and the audit log all follow it.
   */
  trustProxy?: false | number;
  /** Mounts API routes before the 404 and error handlers. */
  routes?: (app: Express) => void;
}

/** Builds the Express app without listening, so tests can use Supertest directly. */
export function createApp({
  logger,
  webOrigin = 'http://localhost:5173',
  requestTimeoutMs = 30_000,
  trustProxy = false,
  routes,
}: AppOptions): Express {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);
  app.use(requestContext(logger));
  app.use(...securityHeaders());
  app.use(corsPolicy(webOrigin));
  app.use(requestTimeout(requestTimeoutMs));
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req, res) => {
    const body: HealthResponse = { status: 'ok', uptimeSeconds: Math.round(process.uptime()) };
    res.json(body);
  });

  routes?.(app);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
