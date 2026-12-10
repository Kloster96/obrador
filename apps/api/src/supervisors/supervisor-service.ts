import {
  buildPageMeta,
  type ListSupervisorsQuery,
  type SupervisorListResponse,
} from '@obrador/shared';
import type { ScopedPrisma } from '../db/scoped-prisma.js';

/**
 * The active SUPERVISORs of the organization, so HSE (which cannot list users) can pick one for an
 * employee. Scoped client: another organization's users never appear. Only id and names leave
 * the server: email, role and status are not needed to assign a supervisor.
 */
export interface SupervisorService {
  list(db: ScopedPrisma, query: ListSupervisorsQuery): Promise<SupervisorListResponse>;
}

export function createSupervisorService(): SupervisorService {
  return {
    async list(db, query) {
      const where = { role: 'SUPERVISOR' as const, isActive: true };
      const [rows, total] = await Promise.all([
        db.user.findMany({
          where,
          select: { id: true, firstName: true, lastName: true },
          orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }, { id: 'asc' }],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
        db.user.count({ where }),
      ]);
      // Explicit mapper: exactly the documented fields.
      const data = rows.map((row) => ({
        id: row.id,
        firstName: row.firstName,
        lastName: row.lastName,
      }));
      return { data, meta: buildPageMeta(query, total) };
    },
  };
}
