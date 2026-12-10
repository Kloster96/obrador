import type { Logger } from 'pino';
import {
  buildPageMeta,
  type AuthUser,
  type ClientDto,
  type ClientListResponse,
  type CreateClientBody,
  type ListClientsQuery,
} from '@obrador/shared';
import type { AuditService } from '../audit/audit-service.js';
import { bestEffortAudit } from '../audit/best-effort.js';
import type { ClientInfo } from '../auth/auth-service.js';
import type { ScopedPrisma } from '../db/scoped-prisma.js';
import { AppError } from '../http/errors.js';

/**
 * Clients (the companies the contractor works for). Every query goes through the organization
 * scoped client in `ctx.db`. Phase 2 only creates and lists; full edit is phase 3.
 */

export interface ClientContext {
  db: ScopedPrisma;
  actor: AuthUser;
  client: ClientInfo;
}

export interface ClientServiceDeps {
  audit: AuditService;
  logger: Logger;
}

export interface ClientService {
  create(ctx: ClientContext, body: CreateClientBody): Promise<ClientDto>;
  list(ctx: ClientContext, query: ListClientsQuery): Promise<ClientListResponse>;
}

interface ClientRow {
  id: string;
  name: string;
  taxId: string;
  active: boolean;
  createdAt: Date;
}

/** Explicit mapper: the DB row is never spread into a response. */
export const toClientDto = (row: ClientRow): ClientDto => ({
  id: row.id,
  name: row.name,
  taxId: row.taxId,
  active: row.active,
  createdAt: row.createdAt.toISOString(),
});

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';

const TAX_ID_TAKEN = () =>
  new AppError(409, 'CLIENT_TAX_ID_TAKEN', 'Ya existe un cliente con ese CUIT.');

export function createClientService(deps: ClientServiceDeps): ClientService {
  // The audit write follows an already persisted change: best-effort (audit/best-effort.ts).
  const audit = bestEffortAudit(deps.audit, deps.logger);

  return {
    async create(ctx, body) {
      const { db, actor } = ctx;
      // The unique index (organizationId, taxId) is the real guard; the read gives the friendly
      // error and the catch covers the race between two simultaneous creations.
      if (await db.client.findFirst({ where: { taxId: body.taxId } })) throw TAX_ID_TAKEN();
      let created;
      try {
        created = await db.client.create({
          data: { organizationId: actor.organizationId, name: body.name, taxId: body.taxId },
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw TAX_ID_TAKEN();
        throw err;
      }
      await audit.record({
        organizationId: actor.organizationId,
        actorUserId: actor.id,
        action: 'CLIENT_CREATED',
        entityType: 'Client',
        entityId: created.id,
        after: { name: created.name, taxId: created.taxId, active: created.active },
        ...ctx.client,
      });
      return toClientDto(created);
    },

    async list({ db }, query) {
      const where = query.active === undefined ? {} : { active: query.active };
      const [rows, total] = await Promise.all([
        db.client.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
        db.client.count({ where }),
      ]);
      return { data: rows.map(toClientDto), meta: buildPageMeta(query, total) };
    },
  };
}
