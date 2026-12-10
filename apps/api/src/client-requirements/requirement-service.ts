import type { Logger } from 'pino';
import {
  buildPageMeta,
  type AddClientRequirementBody,
  type AuthUser,
  type ClientRequirementDto,
  type ClientRequirementListResponse,
  type ListClientRequirementsQuery,
} from '@obrador/shared';
import type { AuditService } from '../audit/audit-service.js';
import { bestEffortAudit } from '../audit/best-effort.js';
import type { ClientInfo } from '../auth/auth-service.js';
import type { ScopedPrisma } from '../db/scoped-prisma.js';
import { toDocumentTypeDto } from '../document-types/document-type-service.js';
import { AppError, notFound } from '../http/errors.js';

/**
 * Which document types each client requires. Every query goes through the organization-scoped
 * client in `ctx.db`, and each model is queried on its own (the scoped client refuses relations):
 * the client and the type are looked up first, so an id of another organization is a 404 before
 * anything is written. The composite foreign keys are the second, database-level guard.
 *
 * A requirement is configuration, not history: removing it deletes the row (audited).
 * Types with `mandatoryForAll` apply to every employee anyway and need not be added here.
 */

export interface RequirementContext {
  db: ScopedPrisma;
  actor: AuthUser;
  client: ClientInfo;
}

export interface RequirementServiceDeps {
  audit: AuditService;
  logger: Logger;
}

export interface RequirementService {
  list(
    ctx: RequirementContext,
    clientId: string,
    query: ListClientRequirementsQuery,
  ): Promise<ClientRequirementListResponse>;
  add(
    ctx: RequirementContext,
    clientId: string,
    body: AddClientRequirementBody,
  ): Promise<ClientRequirementDto>;
  remove(ctx: RequirementContext, clientId: string, documentTypeId: string): Promise<void>;
}

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';

const ALREADY_REQUIRED = () =>
  new AppError(
    409,
    'CLIENT_REQUIREMENT_ALREADY_EXISTS',
    'El cliente ya exige ese tipo de documento.',
  );

export function createRequirementService(deps: RequirementServiceDeps): RequirementService {
  // Every audit write follows an already persisted change: best-effort (audit/best-effort.ts).
  const audit = bestEffortAudit(deps.audit, deps.logger);

  async function assertClient({ db }: RequirementContext, clientId: string) {
    if (!(await db.client.findFirst({ where: { id: clientId } }))) {
      throw notFound('No encontramos al cliente.');
    }
  }

  const record = (
    ctx: RequirementContext,
    action: Parameters<AuditService['record']>[0]['action'],
    entityId: string,
    snapshot: { before?: Record<string, unknown>; after?: Record<string, unknown> },
  ) =>
    audit.record({
      organizationId: ctx.actor.organizationId,
      actorUserId: ctx.actor.id,
      action,
      entityType: 'ClientRequirement',
      entityId,
      ...snapshot,
      ...ctx.client,
    });

  return {
    async list(ctx, clientId, query) {
      await assertClient(ctx, clientId);
      const where = { clientId };
      const [rows, total] = await Promise.all([
        ctx.db.clientRequirement.findMany({
          where,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
        ctx.db.clientRequirement.count({ where }),
      ]);
      // Second query instead of a relation include: the scoped client fails closed on relations.
      const types = await ctx.db.documentType.findMany({
        where: { id: { in: rows.map((row) => row.documentTypeId) } },
      });
      const typeById = new Map(types.map((type) => [type.id, type]));
      const data = rows.flatMap((row) => {
        const type = typeById.get(row.documentTypeId);
        // Unreachable while the composite foreign key holds; never invent data if it did not.
        if (!type) return [];
        return [toRequirementDto(row, toDocumentTypeDto(type))];
      });
      return { data, meta: buildPageMeta(query, total) };
    },

    async add(ctx, clientId, body) {
      const { db, actor } = ctx;
      await assertClient(ctx, clientId);
      const type = await db.documentType.findFirst({ where: { id: body.documentTypeId } });
      if (!type) throw notFound('No encontramos el tipo de documento.');
      if (!type.active) {
        throw new AppError(
          422,
          'DOCUMENT_TYPE_INACTIVE',
          'El tipo de documento está desactivado: reactivalo antes de exigirlo.',
        );
      }
      // The unique index (clientId, documentTypeId) is the real guard; the read gives the friendly
      // error and the catch covers the race between two simultaneous requests.
      if (await db.clientRequirement.findFirst({ where: { clientId, documentTypeId: type.id } })) {
        throw ALREADY_REQUIRED();
      }
      let created;
      try {
        created = await db.clientRequirement.create({
          data: { organizationId: actor.organizationId, clientId, documentTypeId: type.id },
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw ALREADY_REQUIRED();
        throw err;
      }
      await record(ctx, 'CLIENT_REQUIREMENT_ADDED', created.id, {
        after: { clientId, documentTypeId: type.id },
      });
      return toRequirementDto(created, toDocumentTypeDto(type));
    },

    async remove(ctx, clientId, documentTypeId) {
      await assertClient(ctx, clientId);
      const row = await ctx.db.clientRequirement.findFirst({ where: { clientId, documentTypeId } });
      if (!row) throw notFound('El cliente no exige ese tipo de documento.');
      // deleteMany instead of delete: of two simultaneous removals, the second one deletes nothing
      // and gets the same 404 (a delete by id would throw P2025, a 500).
      const { count } = await ctx.db.clientRequirement.deleteMany({
        where: { clientId, documentTypeId },
      });
      if (count === 0) throw notFound('El cliente no exige ese tipo de documento.');
      await record(ctx, 'CLIENT_REQUIREMENT_REMOVED', row.id, {
        before: { clientId, documentTypeId },
      });
    },
  };
}

interface RequirementRow {
  id: string;
  clientId: string;
  documentTypeId: string;
  createdAt: Date;
}

/** Explicit mapper: the DB row is never spread into a response. */
function toRequirementDto(
  row: RequirementRow,
  documentType: ClientRequirementDto['documentType'],
): ClientRequirementDto {
  return {
    id: row.id,
    clientId: row.clientId,
    documentTypeId: row.documentTypeId,
    documentType,
    createdAt: row.createdAt.toISOString(),
  };
}
