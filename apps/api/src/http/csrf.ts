import type { RequestHandler } from 'express';
import { AppError } from './errors.js';

export const CSRF_HEADER = 'x-requested-with';
export const CSRF_HEADER_VALUE = 'obrador';

/**
 * Second layer against CSRF on cookie-authenticated endpoints (refresh, logout), on top of
 * SameSite=Strict. A cross-site form cannot set a custom header, and a cross-origin fetch that
 * sets it triggers a CORS preflight that only WEB_ORIGIN passes.
 */
export const requireCsrfHeader: RequestHandler = (req, _res, next) => {
  if (req.header(CSRF_HEADER) !== CSRF_HEADER_VALUE) {
    throw new AppError(403, 'CSRF_REJECTED', 'La petición no es válida.');
  }
  next();
};
