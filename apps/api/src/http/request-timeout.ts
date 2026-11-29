import type { RequestHandler } from 'express';
import { AppError } from './errors.js';

/** Fails requests that take longer than `ms` with 503 REQUEST_TIMEOUT (if nothing was sent yet). */
export function requestTimeout(ms: number): RequestHandler {
  return (_req, res, next) => {
    const timer = setTimeout(() => {
      if (!res.headersSent) {
        next(new AppError(503, 'REQUEST_TIMEOUT', 'La petición tardó demasiado. Probá de nuevo.'));
      }
    }, ms);
    const clear = () => clearTimeout(timer);
    res.on('finish', clear);
    res.on('close', clear);
    next();
  };
}
