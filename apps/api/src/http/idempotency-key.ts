import type { Request, RequestHandler } from 'express';
import { IDEMPOTENCY_KEY_HEADER, idempotencyKeySchema } from '@obrador/shared';
import { AppError } from './errors.js';

/**
 * The optional `Idempotency-Key` header of the upload routes: undefined when absent, the UUID when
 * valid, 400 INVALID_IDEMPOTENCY_KEY otherwise (a repeated header arrives joined with ", " and is
 * not a UUID either).
 */
export function idempotencyKeyOf(req: Pick<Request, 'get'>): string | undefined {
  const value = req.get(IDEMPOTENCY_KEY_HEADER);
  if (value === undefined) return undefined;
  const parsed = idempotencyKeySchema.safeParse(value);
  if (!parsed.success) {
    throw new AppError(
      400,
      'INVALID_IDEMPOTENCY_KEY',
      'El encabezado Idempotency-Key tiene que ser un UUID generado por la aplicación.',
    );
  }
  return parsed.data.toLowerCase();
}

/** Rejects a malformed key before the upload takes a slot or the body is read. */
export const checkIdempotencyKey: RequestHandler = (req, _res, next) => {
  idempotencyKeyOf(req);
  next();
};
