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
