import type { RequestHandler } from 'express';
import type { ZodType } from 'zod';
import { AppError } from './errors.js';

type Location = 'body' | 'params' | 'query';
export type ValidationSchemas = Partial<Record<Location, ZodType>>;

/**
 * Validates body, params and query with Zod schemas (use `.strict()` on objects so unknown
 * fields are rejected: that is the mass-assignment defense). The parsed result is stored in
 * `req.validated`; handlers must read from there and map fields explicitly, never pass
 * `req.body` straight to Prisma.
 */
export function validate(schemas: ValidationSchemas): RequestHandler {
  return (req, _res, next) => {
    const problems: { location: Location; path: string; message: string }[] = [];

    for (const location of ['params', 'query', 'body'] as const) {
      const schema = schemas[location];
      if (!schema) continue;
      const result = schema.safeParse(req[location]);
      if (result.success) {
        req.validated[location] = result.data;
      } else {
        for (const issue of result.error.issues) {
          // Only the path and Zod's generic message: submitted values are never echoed back.
          problems.push({ location, path: issue.path.join('.'), message: issue.message });
        }
      }
    }

    if (problems.length > 0) {
      return next(
        new AppError(400, 'VALIDATION_ERROR', 'Los datos enviados no son válidos.', problems),
      );
    }
    next();
  };
}
