import type { Logger } from 'pino';
import {
  buildPageMeta,
  type AuthUser,
  type CreateDocumentTypeBody,
  type DocumentScope,
  type DocumentTypeDto,
  type DocumentTypeListResponse,
  type ListDocumentTypesQuery,
  type UpdateDocumentTypeBody,
} from '@obrador/shared';
import type { AuditService } from '../audit/audit-service.js';
import { bestEffortAudit } from '../audit/best-effort.js';
import type { ClientInfo } from '../auth/auth-service.js';
import { escapeLike } from '../db/escape-like.js';
import type { ScopedPrisma } from '../db/scoped-prisma.js';
import { AppError, notFound } from '../http/errors.js';

/**
 * Document types: the catalogue of documents the organization asks for. Every query goes through
 * the organization-scoped client in `ctx.db`. Types are never deleted, only deactivated, and
 * `scope` / `isMedical` never change after creation (there is no way to send them in an update).
 */

export interface DocumentTypeContext {
  db: ScopedPrisma;
  actor: AuthUser;
  client: ClientInfo;
}

export interface DocumentTypeServiceDeps {
  audit: AuditService;
  logger: Logger;
}

export interface DocumentTypeService {
  create(ctx: DocumentTypeContext, body: CreateDocumentTypeBody): Promise<DocumentTypeDto>;
  list(ctx: DocumentTypeContext, query: ListDocumentTypesQuery): Promise<DocumentTypeListResponse>;
  get(ctx: DocumentTypeContext, id: string): Promise<DocumentTypeDto>;
  update(
    ctx: DocumentTypeContext,
    id: string,
    body: UpdateDocumentTypeBody,
  ): Promise<DocumentTypeDto>;
  deactivate(ctx: DocumentTypeContext, id: string): Promise<DocumentTypeDto>;
  activate(ctx: DocumentTypeContext, id: string): Promise<DocumentTypeDto>;
}

export interface DocumentTypeRow {
  id: string;
  name: string;
  scope: DocumentScope;
  defaultValidityDays: number | null;
  requiresReview: boolean;
  mandatoryForAll: boolean;
  isMedical: boolean;
  active: boolean;
  createdAt: Date;
}

/** Explicit mapper: the DB row is never spread into a response. */
export const toDocumentTypeDto = (row: DocumentTypeRow): DocumentTypeDto => ({
  id: row.id,
  name: row.name,
  scope: row.scope,
  defaultValidityDays: row.defaultValidityDays,
  requiresReview: row.requiresReview,
  mandatoryForAll: row.mandatoryForAll,
  isMedical: row.isMedical,
  active: row.active,
  createdAt: row.createdAt.toISOString(),
});

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';

const NAME_TAKEN = () =>
  new AppError(409, 'DOCUMENT_TYPE_NAME_TAKEN', 'Ya existe un tipo de documento con ese nombre.');

/** The audit snapshot of a type: business configuration only. */
const auditSnapshot = (row: DocumentTypeRow) => ({
  name: row.name,
  scope: row.scope,
  defaultValidityDays: row.defaultValidityDays,
  requiresReview: row.requiresReview,
  mandatoryForAll: row.mandatoryForAll,
  isMedical: row.isMedical,
  active: row.active,
});

export function createDocumentTypeService(deps: DocumentTypeServiceDeps): DocumentTypeService {
  // Every audit write follows an already persisted change: best-effort (audit/best-effort.ts).
  const audit = bestEffortAudit(deps.audit, deps.logger);

  async function load({ db }: DocumentTypeContext, id: string) {
    const row = await db.documentType.findFirst({ where: { id } });
    if (!row) throw notFound('No encontramos el tipo de documento.');
    return row;
  }

  /**
   * Friendly 409, case-insensitive. The real guard is the unique index on
   * ("organizationId", lower("name")) (migration 20261209180000): of two simultaneous requests that
   * differ only in case, the second one gets a P2002, mapped to the same 409.
   */
  async function assertNameFree({ db }: DocumentTypeContext, name: string, excludeId?: string) {
    const others = excludeId === undefined ? {} : { NOT: { id: excludeId } };
    if (
      await db.documentType.findFirst({
        // `equals` + insensitive becomes ILIKE: escape the wildcards so "A%" never matches "ART".
        where: { name: { equals: escapeLike(name), mode: 'insensitive' }, ...others },
      })
    ) {
      throw NAME_TAKEN();
    }
  }

  const record = (
    ctx: DocumentTypeContext,
    action: Parameters<AuditService['record']>[0]['action'],
    entityId: string,
    extra: { before?: Record<string, unknown>; after?: Record<string, unknown> },
  ) =>
    audit.record({
      organizationId: ctx.actor.organizationId,
      actorUserId: ctx.actor.id,
      action,
      entityType: 'DocumentType',
      entityId,
      ...extra,
      ...ctx.client,
    });

  async function setActive(ctx: DocumentTypeContext, id: string, active: boolean) {
    const row = await load(ctx, id);
    if (row.active === active) return toDocumentTypeDto(row);
    const updated = await ctx.db.documentType.update({ where: { id }, data: { active } });
    await record(ctx, active ? 'DOCUMENT_TYPE_ACTIVATED' : 'DOCUMENT_TYPE_DEACTIVATED', id, {
      before: { active: !active },
      after: { active },
    });
    return toDocumentTypeDto(updated);
  }

  return {
    async create(ctx, body) {
      const { db, actor } = ctx;
      if (body.isMedical && body.scope !== 'EMPLOYEE') {
        throw new AppError(
          422,
          'DOCUMENT_TYPE_MEDICAL_REQUIRES_EMPLOYEE_SCOPE',
          'Un tipo de documento médico tiene que ser de alcance EMPLEADO.',
        );
      }
      await assertNameFree(ctx, body.name);
      let created;
      try {
        created = await db.documentType.create({
          data: {
            organizationId: actor.organizationId,
            name: body.name,
            scope: body.scope,
            defaultValidityDays: body.defaultValidityDays ?? null,
            requiresReview: body.requiresReview,
            mandatoryForAll: body.mandatoryForAll,
            isMedical: body.isMedical,
          },
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw NAME_TAKEN();
        throw err;
      }
      await record(ctx, 'DOCUMENT_TYPE_CREATED', created.id, { after: auditSnapshot(created) });
      return toDocumentTypeDto(created);
    },

    async list({ db }, query) {
      const where = {
        ...(query.scope === undefined ? {} : { scope: query.scope }),
        ...(query.active === undefined ? {} : { active: query.active }),
      };
      const [rows, total] = await Promise.all([
        db.documentType.findMany({
          where,
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
        db.documentType.count({ where }),
      ]);
      return { data: rows.map(toDocumentTypeDto), meta: buildPageMeta(query, total) };
    },

    async get(ctx, id) {
      return toDocumentTypeDto(await load(ctx, id));
    },

    async update(ctx, id, body) {
      const before = await load(ctx, id);
      if (body.name !== undefined && body.name !== before.name) {
        await assertNameFree(ctx, body.name, id);
      }
      let updated;
      try {
        updated = await ctx.db.documentType.update({
          where: { id },
          data: {
            ...(body.name === undefined ? {} : { name: body.name }),
            ...(body.defaultValidityDays === undefined
              ? {}
              : { defaultValidityDays: body.defaultValidityDays }),
            ...(body.requiresReview === undefined ? {} : { requiresReview: body.requiresReview }),
            ...(body.mandatoryForAll === undefined
              ? {}
              : { mandatoryForAll: body.mandatoryForAll }),
          },
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw NAME_TAKEN();
        throw err;
      }

      // Audit only what changed.
      const was = auditSnapshot(before) as Record<string, unknown>;
      const now = auditSnapshot(updated) as Record<string, unknown>;
      const keys = Object.keys(now).filter((key) => now[key] !== was[key]);
      if (keys.length > 0) {
        await record(ctx, 'DOCUMENT_TYPE_UPDATED', id, {
          before: Object.fromEntries(keys.map((key) => [key, was[key]])),
          after: Object.fromEntries(keys.map((key) => [key, now[key]])),
        });
      }
      return toDocumentTypeDto(updated);
    },

    deactivate: (ctx, id) => setActive(ctx, id, false),
    activate: (ctx, id) => setActive(ctx, id, true),
  };
}
