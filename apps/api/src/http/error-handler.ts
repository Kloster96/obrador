import type { ErrorRequestHandler, RequestHandler } from 'express';
import { AppError, type ErrorBody } from './errors.js';

export const notFoundHandler: RequestHandler = (req, res) => {
  const body: ErrorBody = {
    error: { code: 'NOT_FOUND', message: 'No encontramos lo que buscás.', requestId: req.id },
  };
  res.status(404).json(body);
};

interface BodyParserError extends Error {
  status?: number;
  type?: string;
}

/**
 * Uniform error responses. Unexpected errors are logged with their cause and stack, but the
 * client only gets a generic message: no stack traces, no internal messages, in any environment.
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
  } else {
    req.log.error({ err, method: req.method, path: req.path }, 'Unhandled error');
  }

  res.status(status).json({ error: body } satisfies ErrorBody);
};
