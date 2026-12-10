import { z } from 'zod';
import { paginationQuerySchema, type PageMeta } from './pagination.js';
import type { DocumentTypeDto } from './document-types.js';

/** Strict: the client comes from the path, the organization from the session. */
export const addClientRequirementBodySchema = z.object({ documentTypeId: z.uuid() }).strict();

export const clientRequirementsParamsSchema = z.object({ clientId: z.uuid() }).strict();

export const clientRequirementParamsSchema = z
  .object({ clientId: z.uuid(), documentTypeId: z.uuid() })
  .strict();

export const listClientRequirementsQuerySchema = paginationQuerySchema;

export type AddClientRequirementBody = z.infer<typeof addClientRequirementBodySchema>;
export type ListClientRequirementsQuery = z.infer<typeof listClientRequirementsQuerySchema>;

export interface ClientRequirementDto {
  id: string;
  clientId: string;
  documentTypeId: string;
  /** The required type, read with its own query (no relation traversal). */
  documentType: DocumentTypeDto;
  createdAt: string;
}

export interface ClientRequirementListResponse {
  data: ClientRequirementDto[];
  meta: PageMeta;
}
