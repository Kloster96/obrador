import type { ErrorRequestHandler, RequestHandler } from 'express';
import { isPrismaError, prismaErrorForLog } from '../db/prisma-error-log.js';
import { AppError, type ErrorBody } from './errors.js';

export const notFoundHandler: RequestHandler = (req, res) => {
  const body: ErrorBody = {
    error: { code: 'NOT_FOUND', message: 'No encontramos lo que buscás.', requestId: req.id },
  };
  res.status(404).json(body);
};

interface BodyParserError extends Error {
  status?: number;
  /** http-errors flag: true only for errors whose message is meant for the client. */
  expose?: boolean;
  type?: string;
}

const isExposedClientError = (err: unknown): err is BodyParserError & { status: number } => {
  const { status, expose } = (err ?? {}) as BodyParserError;
  return typeof status === 'number' && status >= 400 && status < 500 && expose === true;
};

/**
 * Uniform error responses. Unexpected errors are logged with their cause and stack, but the
 * client only gets a generic message: no stack traces, no internal messages, in any environment.
 * A Prisma error is logged without its message, raw meta or stack header (they embed the call's
 * arguments, which can be personal data): see db/prisma-error-log.ts.
 */
export const errorHandler: ErrorRequestHandler = (err: unknown, req, res, next) => {
  if (res.headersSent) return next(err);

  let status = 500;
  let body: ErrorBody['error'] = {
    code: 'INTERNAL_ERROR',
    message: 'Ocurrió un error inesperado. Probá de nuevo en unos minutos.',
    requestId: req.id,
  };

  if (err instanceof AppError) {
    status = err.status;
    body = { code: err.code, message: err.message, requestId: req.id };
    if (err.details !== undefined) body.details = err.details;
  } else if ((err as BodyParserError)?.type === 'entity.parse.failed') {
    status = 400;
    body = {
      code: 'INVALID_JSON',
      message: 'El cuerpo de la petición no es un JSON válido.',
      requestId: req.id,
    };
  } else if ((err as BodyParserError)?.type === 'entity.too.large') {
    status = 413;
    body = {
      code: 'PAYLOAD_TOO_LARGE',
      message: 'La petición es demasiado grande.',
      requestId: req.id,
    };
  } else if (isExposedClientError(err)) {
    // Any other 4xx raised by body-parser (http-errors): unsupported charset or content-encoding,
    // aborted request, invalid content-length... The client gets a fixed message, never err.message.
    status = err.status;
    body =
      status === 415
        ? {
            code: 'UNSUPPORTED_MEDIA_TYPE',
            message: 'El formato de la petición no está soportado. Enviá JSON en UTF-8.',
            requestId: req.id,
          }
        : {
            code: 'BAD_REQUEST',
            message: 'No pudimos procesar la petición.',
            requestId: req.id,
          };
  } else {
    const logged = isPrismaError(err) ? prismaErrorForLog(err) : err;
    req.log.error({ err: logged, method: req.method, path: req.path }, 'Unhandled error');
  }

  res.status(status).json({ error: body } satisfies ErrorBody);
};
