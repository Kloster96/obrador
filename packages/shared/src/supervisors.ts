import { paginationQuerySchema, type PageMeta, type PaginationQuery } from './pagination.js';

/** Only pagination: the list is always the ACTIVE users with role SUPERVISOR. */
export const listSupervisorsQuerySchema = paginationQuerySchema;

export type ListSupervisorsQuery = PaginationQuery;

/** What HSE needs to assign a supervisor: no email, no role, no status. */
export interface SupervisorDto {
  id: string;
  firstName: string;
  lastName: string;
}

export interface SupervisorListResponse {
  data: SupervisorDto[];
  meta: PageMeta;
}
