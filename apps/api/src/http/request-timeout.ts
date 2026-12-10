import type { RequestHandler, Response } from 'express';
import { AppError } from './errors.js';

/**
 * Upload routes get this much time instead of the default REQUEST_TIMEOUT_MS (30 s). A 10 MB file
 * in 120 s needs about 0.7 Mbps of sustained upload: a weak but working mobile link in the field.
 */
export const UPLOAD_REQUEST_TIMEOUT_MS = 120_000;

/** Longest a client may take to send the headers (slowloris on the headers). */
const HEADERS_TIMEOUT_MS = 15_000;

/** Re-arms the timer of a response with a new total limit (measured from the request start). */
const rearm = new WeakMap<Response, (totalMs: number) => void>();

/**
 * Fails requests that take longer than `ms` with 503 REQUEST_TIMEOUT (if nothing was sent yet).
 * A route can ask for a different limit with `extendRequestTimeout` (uploads do).
 */
export function requestTimeout(ms: number): RequestHandler {
  return (_req, res, next) => {
    const startedAt = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const arm = (totalMs: number) => {
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          if (!res.headersSent) {
            next(
              new AppError(503, 'REQUEST_TIMEOUT', 'La petición tardó demasiado. Probá de nuevo.'),
            );
          }
        },
        Math.max(0, startedAt + totalMs - Date.now()),
      );
    };
    arm(ms);
    rearm.set(res, arm);
    const clear = () => clearTimeout(timer);
    res.on('finish', clear);
    res.on('close', clear);
    next();
  };
}

/** Gives THIS route a total limit of `totalMs` (from the request start) instead of the default. */
export function extendRequestTimeout(totalMs: number): RequestHandler {
  return (_req, res, next) => {
    rearm.get(res)?.(totalMs);
    next();
  };
}

/** The upload routes' limit. Place it before the multipart parser reads the body. */
export const uploadRequestTimeout = extendRequestTimeout(UPLOAD_REQUEST_TIMEOUT_MS);

/**
 * Node's own limits, a second line of defense under the app timer. `server.requestTimeout` is per
 * SERVER, not per route, so it is the longest route limit (the uploads'); the short app-level
 * timer keeps answering 503 on every other route at REQUEST_TIMEOUT_MS. Trade-off: a client that
 * trickles a body to a non-upload route keeps its socket open up to the upload limit (the JSON body
 * is capped at 1 MB and that request already got its 503).
 */
export function nodeServerTimeouts(requestTimeoutMs: number): {
  requestTimeout: number;
  headersTimeout: number;
} {
  return {
    requestTimeout: Math.max(requestTimeoutMs, UPLOAD_REQUEST_TIMEOUT_MS),
    headersTimeout: Math.min(requestTimeoutMs, HEADERS_TIMEOUT_MS),
  };
}
