import type { RequestHandler } from 'express';
import { MAX_UPLOAD_BYTES } from '@obrador/shared';
import { AppError } from '../http/errors.js';

/**
 * Admission control for the upload routes, BEFORE the multipart parser reads the body.
 *
 * multer keeps each file in memory (up to 10 MB) until it is validated and stored, so the number
 * of uploads running at once decides how much memory a burst can take. Four at a time is at most
 * ~40 MB of buffered files per process: enough for a few supervisors uploading at the same time,
 * small next to the API's memory. A fifth one gets 503 UPLOADS_BUSY with `Retry-After` and the
 * client retries (with the same Idempotency-Key). Per PROCESS: with several instances, each has
 * its own slots.
 *
 * A declared `Content-Length` above 10 MB plus the form overhead is refused with 413 right away,
 * without reading a byte of the body. A chunked request (no Content-Length) is still capped by
 * multer's file size limit while it streams.
 */

/** Uploads allowed to run at once in one process. */
export const MAX_CONCURRENT_UPLOADS = 4;

/** Room for the multipart boundaries, part headers and the few short text fields. */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

/** Largest declared request body an upload may have. */
export const MAX_UPLOAD_REQUEST_BYTES = MAX_UPLOAD_BYTES + MULTIPART_OVERHEAD_BYTES;

/** Seconds a busy client is told to wait before retrying. */
const RETRY_AFTER_SECONDS = '5';

export interface UploadSlots {
  /** A release function when a slot was free (calling it more than once frees it once), or null. */
  tryAcquire(): (() => void) | null;
  inFlight(): number;
}

export function createUploadSlots(max: number = MAX_CONCURRENT_UPLOADS): UploadSlots {
  let taken = 0;
  return {
    tryAcquire() {
      if (taken >= max) return null;
      taken += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        taken -= 1;
      };
    },
    inFlight: () => taken,
  };
}

export function uploadGate(slots: UploadSlots): RequestHandler {
  // Named so test/route-guards.test.ts can check it runs before the multipart parser.
  return function admitUpload(req, res, next) {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_REQUEST_BYTES) {
      return next(
        new AppError(413, 'FILE_TOO_LARGE', 'El archivo pesa más de 10 MB. Elegí uno más liviano.'),
      );
    }
    const release = slots.tryAcquire();
    if (!release) {
      res.setHeader('Retry-After', RETRY_AFTER_SECONDS);
      return next(
        new AppError(
          503,
          'UPLOADS_BUSY',
          'Hay muchas cargas de archivos en curso. Esperá unos segundos y probá de nuevo.',
        ),
      );
    }
    // Freed when the response is sent, fails, or the client goes away (close covers all three).
    res.on('finish', release);
    res.on('close', release);
    next();
  };
}
