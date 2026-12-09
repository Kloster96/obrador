import { z } from 'zod';
import { normalizeCuit } from './cuit.js';
import { booleanQuery, paginationQuerySchema, type PageMeta } from './pagination.js';

/** CUIT in the one canonical form stored in the database (same normalizer as Organization). */
export const cuitSchema = z.string().transform((value, ctx) => {
  const cuit = normalizeCuit(value);
  if (cuit === null) {
    ctx.addIssue({ code: 'custom', message: 'must look like 30-12345678-9 or 30123456789' });
    return z.NEVER;
  }
  return cuit;
});

/** Strict: unknown keys (organizationId, active, id...) are rejected, not ignored. */
export const createClientBodySchema = z
  .object({
    name: z.string().trim().min(2).max(200),
    taxId: cuitSchema,
  })
  .strict();

export const listClientsQuerySchema = paginationQuerySchema
  .extend({ active: booleanQuery.optional() })
  .strict();

export type CreateClientBody = z.infer<typeof createClientBodySchema>;
export type ListClientsQuery = z.infer<typeof listClientsQuerySchema>;

export interface ClientDto {
  id: string;
  name: string;
  taxId: string;
  active: boolean;
  createdAt: string;
}

export interface ClientListResponse {
  data: ClientDto[];
  meta: PageMeta;
}
