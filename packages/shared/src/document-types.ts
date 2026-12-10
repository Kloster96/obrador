import { z } from 'zod';
import { booleanQuery, paginationQuerySchema, type PageMeta } from './pagination.js';

/** Who a document belongs to: a person (EMPLOYEE) or the contractor company itself (COMPANY). */
export const DOCUMENT_SCOPES = ['EMPLOYEE', 'COMPANY'] as const;
export type DocumentScope = (typeof DOCUMENT_SCOPES)[number];

/** Ten years is far above any real validity; the cap only keeps dates sane. */
export const MAX_VALIDITY_DAYS = 3650;

const nameSchema = z.string().trim().min(2).max(100);
const validityDaysSchema = z.number().int().min(1).max(MAX_VALIDITY_DAYS);

/**
 * Strict: unknown keys (organizationId, active, id...) are rejected, not ignored.
 * `defaultValidityDays` absent means "no fixed validity": the expiry is entered on upload.
 * `isMedical` only makes sense for EMPLOYEE documents; the API checks that (stable error code).
 */
export const createDocumentTypeBodySchema = z
  .object({
    name: nameSchema,
    scope: z.enum(DOCUMENT_SCOPES),
    defaultValidityDays: validityDaysSchema.optional(),
    requiresReview: z.boolean().default(true),
    mandatoryForAll: z.boolean().default(false),
    isMedical: z.boolean().default(false),
  })
  .strict();

/**
 * `scope` and `isMedical` are NOT here on purpose: documents will reference the type, and
 * changing what a type means would silently reinterpret them. `active` only changes through
 * /deactivate and /activate. `defaultValidityDays: null` clears the fixed validity.
 */
export const updateDocumentTypeBodySchema = z
  .object({
    name: nameSchema,
    defaultValidityDays: validityDaysSchema.nullable(),
    requiresReview: z.boolean(),
    mandatoryForAll: z.boolean(),
  })
  .partial()
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'at least one field is required');

export const listDocumentTypesQuerySchema = paginationQuerySchema
  .extend({
    scope: z.enum(DOCUMENT_SCOPES).optional(),
    active: booleanQuery.optional(),
  })
  .strict();

export type CreateDocumentTypeBody = z.infer<typeof createDocumentTypeBodySchema>;
export type UpdateDocumentTypeBody = z.infer<typeof updateDocumentTypeBodySchema>;
export type ListDocumentTypesQuery = z.infer<typeof listDocumentTypesQuerySchema>;

export interface DocumentTypeDto {
  id: string;
  name: string;
  scope: DocumentScope;
  defaultValidityDays: number | null;
  requiresReview: boolean;
  mandatoryForAll: boolean;
  isMedical: boolean;
  active: boolean;
  createdAt: string;
}

export interface DocumentTypeListResponse {
  data: DocumentTypeDto[];
  meta: PageMeta;
}
