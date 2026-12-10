import { z } from 'zod';

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;
/**
 * Hard maximum of `page`. Keeps `skip = (page - 1) * limit` bounded (max 999 900 rows) so a
 * client cannot trigger a huge OFFSET scan or a 32-bit integer overflow in the database driver.
 */
export const MAX_PAGE = 10_000;

/**
 * Query contract of every list endpoint. A limit above the maximum is capped (not rejected),
 * so a client can never ask for an unbounded listing; a page above MAX_PAGE is rejected. Extend with `.extend()` for filters.
 */
export const paginationQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).max(MAX_PAGE).default(1),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .default(DEFAULT_PAGE_SIZE)
      .transform((value) => Math.min(value, MAX_PAGE_SIZE)),
  })
  .strict();

/** `?flag=true|false` as a boolean (query strings are always text). */
export const booleanQuery = z.enum(['true', 'false']).transform((value) => value === 'true');

export type PaginationQuery = z.infer<typeof paginationQuerySchema>;

export interface PageMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export function buildPageMeta({ page, limit }: PaginationQuery, total: number): PageMeta {
  return { page, limit, total, totalPages: Math.ceil(total / limit) };
}
