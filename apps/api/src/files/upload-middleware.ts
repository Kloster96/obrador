import type { RequestHandler } from 'express';
import multer from 'multer';
import { MAX_UPLOAD_BYTES } from '@obrador/shared';
import { AppError } from '../http/errors.js';

/**
 * Multipart parsing for the upload routes ONLY (never global). Memory storage: the file is
 * validated by its bytes before anything is written anywhere, so nothing touches the disk. The
 * limits keep a request small: one file of at most 10 MB and a handful of short text fields.
 *
 * Place it AFTER requireAuth, requirePermission and the rate limiter: nobody gets to make the
 * server buffer 10 MB without a session and the right role.
 */
const parser = multer({
  storage: multer.memoryStorage(),
  limits: {
    files: 1,
    fileSize: MAX_UPLOAD_BYTES,
    fields: 6,
    fieldSize: 512,
    fieldNameSize: 50,
    parts: 7,
  },
}).single('file');

const BAD_FORM = () =>
  new AppError(
    400,
    'BAD_REQUEST',
    'No pudimos leer el formulario. Mandá un solo archivo en el campo "file" y los datos del documento.',
  );

export const singleFileUpload: RequestHandler = (req, res, next) => {
  parser(req, res, (error: unknown) => {
    if (!error) return next();
    if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
      return next(
        new AppError(413, 'FILE_TOO_LARGE', 'El archivo pesa más de 10 MB. Elegí uno más liviano.'),
      );
    }
    // Any other multer / parser problem is the client's malformed form, never a server fault.
    next(BAD_FORM());
  });
};
