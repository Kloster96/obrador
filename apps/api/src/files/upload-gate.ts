import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { MAX_UPLOAD_BYTES } from '@obrador/shared';
import { AppError } from '../http/errors.js';
import { dropSlowBodyAfterResponse } from '../http/request-timeout.js';

/**
 * Admission control for the upload routes, BEFORE the multipart parser reads the body.
 *
 * multer keeps each file in memory (up to 10 MB) until it is validated and stored, so the number
 * of uploads running at once decides how much memory a burst can take. Four at a time is at most
 * ~40 MB of buffered files per process: enough for a few supervisors uploading at the same time,
 * small next to the API's memory. A fifth one gets 503 UPLOADS_BUSY with `Retry-After` and the
 * client retries (with the same Idempotency-Key). Per PROCESS: with several instances, each has
 * its own slots.
 * A user may hold at most MAX_UPLOADS_PER_USER of them (429 UPLOADS_IN_PROGRESS beyond that), and a
 * body whose average since admission drops below MIN_UPLOAD_BYTES_PER_WINDOW per window is cut
 * with 408.
 *
 * A declared `Content-Length` above 10 MB plus the form overhead is refused with 413 right away,
 * without reading a byte of the body. A chunked request (no Content-Length) is still capped by
 * multer's file size limit while it streams.
 */

/** Uploads allowed to run at once in one process. */
export const MAX_CONCURRENT_UPLOADS = 4;

/**
 * Uploads one user may have at once. Without it a single account could open all the slots and
 * send the body a few bytes at a time. Two covers a retry while a stuck attempt is still dying.
 */
export const MAX_UPLOADS_PER_USER = 2;

/**
 * On average since admission, the body must bring at least this many bytes per window (about
 * 2 KB/s: a very weak link).
 */
export const MIN_UPLOAD_BYTES_PER_WINDOW = 32 * 1024;
export const UPLOAD_RATE_WINDOW_MS = 15_000;

/** Room for the multipart boundaries, part headers and the few short text fields. */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

/** Largest declared request body an upload may have. */
export const MAX_UPLOAD_REQUEST_BYTES = MAX_UPLOAD_BYTES + MULTIPART_OVERHEAD_BYTES;

/** Seconds a busy client is told to wait before retrying. */
const RETRY_AFTER_SECONDS = '5';

export interface UploadSlots {
  /**
   * A release function when a slot was free (calling it more than once frees it once), or null.
   * With a `userKey`, the user must also be under their own cap.
   */
  tryAcquire(userKey?: string): (() => void) | null;
  inFlight(): number;
  userInFlight(userKey: string): number;
  /** Whether this user already holds as many slots as one user may. */
  userAtCap(userKey: string): boolean;
}

export function createUploadSlots(
  max: number = MAX_CONCURRENT_UPLOADS,
  maxPerUser: number = MAX_UPLOADS_PER_USER,
): UploadSlots {
  let taken = 0;
  const perUser = new Map<string, number>();
  return {
    tryAcquire(userKey) {
      if (taken >= max) return null;
      if (userKey !== undefined && (perUser.get(userKey) ?? 0) >= maxPerUser) return null;
      taken += 1;
      if (userKey !== undefined) perUser.set(userKey, (perUser.get(userKey) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        taken -= 1;
        if (userKey === undefined) return;
        const left = (perUser.get(userKey) ?? 1) - 1;
        if (left <= 0) perUser.delete(userKey);
        else perUser.set(userKey, left);
      };
    },
    inFlight: () => taken,
    userInFlight: (userKey) => perUser.get(userKey) ?? 0,
    userAtCap: (userKey) => (perUser.get(userKey) ?? 0) >= maxPerUser,
  };
}

export interface UploadGateOptions {
  /** Who owns the upload (the authenticated user id), to cap their simultaneous uploads. */
  userKeyOf?: (req: Request) => string;
}

export function uploadGate(
  slots: UploadSlots,
  { userKeyOf }: UploadGateOptions = {},
): RequestHandler {
  // Named so test/route-guards.test.ts can check it runs before the multipart parser.
  return function admitUpload(req, res, next) {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_REQUEST_BYTES) {
      return next(
        new AppError(413, 'FILE_TOO_LARGE', 'El archivo pesa más de 10 MB. Elegí uno más liviano.'),
      );
    }
    const userKey = userKeyOf?.(req);
    const release = slots.tryAcquire(userKey);
    if (!release) {
      res.setHeader('Retry-After', RETRY_AFTER_SECONDS);
      const userAtCap = userKey !== undefined && slots.userAtCap(userKey);
      return next(
        userAtCap
          ? new AppError(
              429,
              'UPLOADS_IN_PROGRESS',
              'Ya tenés cargas de archivos en curso. Esperá a que terminen y probá de nuevo.',
            )
          : new AppError(
              503,
              'UPLOADS_BUSY',
              'Hay muchas cargas de archivos en curso. Esperá unos segundos y probá de nuevo.',
            ),
      );
    }
    // Freed when the response is sent, fails, or the client goes away (close covers all three).
    res.on('finish', release);
    res.on('close', release);
    watchBodyPace(req, res, next);
    next();
  };
}

/**
 * Cuts a body that trickles in: checked every UPLOAD_RATE_WINDOW_MS until it is fully received,
 * the AVERAGE since admission must be at least MIN_UPLOAD_BYTES_PER_WINDOW per elapsed window
 * (read from the socket counter, so the stream is not touched). A fast upload that stalls for a
 * window (a mobile cell handover) has banked enough to survive it; a trickle does not. Otherwise
 * it answers 408 and drops the connection, freeing the slot long before the 120 s route limit.
 * Same trick as the request timer: `next` is called again with the error and the error handler
 * answers.
 */
function watchBodyPace(req: Request, res: Response, next: NextFunction): void {
  const admittedAt = req.socket.bytesRead;
  let windows = 0;
  const timer = setInterval(() => {
    if (req.complete) return clearInterval(timer);
    windows += 1;
    if (req.socket.bytesRead - admittedAt >= MIN_UPLOAD_BYTES_PER_WINDOW * windows) return;
    clearInterval(timer);
    dropSlowBodyAfterResponse(req, res);
    next(
      new AppError(
        408,
        'UPLOAD_TOO_SLOW',
        'La carga va demasiado lenta y se cortó. Probá de nuevo con mejor señal.',
      ),
    );
  }, UPLOAD_RATE_WINDOW_MS);
  timer.unref();
  const stop = () => clearInterval(timer);
  res.on('finish', stop);
  res.on('close', stop);
}
