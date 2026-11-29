import type { RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { RateLimitConfig } from '../auth/auth-config.js';
import { AppError } from './errors.js';

/** In-memory (per-instance) rate limiter answering with the uniform error shape. */
export function limiter({ windowMs, limit }: RateLimitConfig): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    // express-rate-limit logs an error when X-Forwarded-For arrives while `trust proxy` is false.
    // That is the intended behavior (the header is ignored, not trusted), and any client could
    // trigger the log line at will, so the check is off. Misconfiguration is covered by
    // TRUST_PROXY being explicit in the env schema and the deployment checklist.
    validate: { xForwardedForHeader: false },
    handler: (_req, _res, next) =>
      next(
        new AppError(
          429,
          'RATE_LIMITED',
          'Demasiados intentos. Esperá unos minutos antes de volver a probar.',
        ),
      ),
  });
}
