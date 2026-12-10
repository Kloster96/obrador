import type { Logger } from 'pino';
import {
  buildPageMeta,
  DNI_CUIL_MISMATCH_MESSAGE,
  dniMatchesCuil,
  maskCuil,
  maskDni,
  type AuthUser,
  type CreateEmployeeBody,
  type EmployeeDto,
  type EmployeeListResponse,
  type ListEmployeesQuery,
  type ListUnassignedEmployeesQuery,
  type UpdateEmployeeBody,
} from '@obrador/shared';
import type { AuditService } from '../audit/audit-service.js';
import { bestEffortAudit } from '../audit/best-effort.js';
import type { ClientInfo } from '../auth/auth-service.js';
import { escapeLike } from '../db/escape-like.js';
import type { ScopedPrisma } from '../db/scoped-prisma.js';
import { AppError, notFound } from '../http/errors.js';

/**
 * Employees. Every query goes through the organization-scoped client in `ctx.db` (another
 * organization's employee is a 404). On top of that, two rules live HERE, in one place, so no
 * route can forget them:
 *  - object-level access: a SUPERVISOR only sees the employees assigned to them; the others are
 *    "not found" (404, never 403: existence is not leaked);
 *  - data minimization: DNI and CUIL are masked in every list and, in the detail, for every role
 *    except ADMIN and HSE. They are never written to the audit trail or the logs.
 */

export interface EmployeeContext {
  db: ScopedPrisma;
  actor: AuthUser;
  client: ClientInfo;
}

export interface EmployeeServiceDeps {
  audit: AuditService;
  logger: Logger;
}

export interface EmployeeService {
  create(ctx: EmployeeContext, body: CreateEmployeeBody): Promise<EmployeeDto>;
  list(ctx: EmployeeContext, query: ListEmployeesQuery): Promise<EmployeeListResponse>;
  /** Employees with no supervisor (ADMIN and HSE, enforced by the route), to reassign them. */
  listUnassigned(
    ctx: EmployeeContext,
    query: ListUnassignedEmployeesQuery,
  ): Promise<EmployeeListResponse>;
  get(ctx: EmployeeContext, id: string): Promise<EmployeeDto>;
  update(ctx: EmployeeContext, id: string, body: UpdateEmployeeBody): Promise<EmployeeDto>;
  deactivate(ctx: EmployeeContext, id: string): Promise<EmployeeDto>;
  activate(ctx: EmployeeContext, id: string): Promise<EmployeeDto>;
}

interface EmployeeRow {
  id: string;
  fileNumber: string;
  firstName: string;
  lastName: string;
  dni: string;
  cuil: string;
  category: string;
  position: string;
  hireDate: Date;
  active: boolean;
  supervisorId: string | null;
  createdAt: Date;
}

/** Roles that may see a full DNI and CUIL in the detail of an employee. */
const FULL_PERSONAL_DATA_ROLES: readonly string[] = ['ADMIN', 'HSE'];

const isoDate = (date: Date): string => date.toISOString().slice(0, 10);
const toDbDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

/** Explicit mapper: the DB row is never spread into a response. */
export function toEmployeeDto(row: EmployeeRow, masked: boolean): EmployeeDto {
  return {
    id: row.id,
    fileNumber: row.fileNumber,
    firstName: row.firstName,
    lastName: row.lastName,
    dni: masked ? maskDni(row.dni) : row.dni,
    cuil: masked ? maskCuil(row.cuil) : row.cuil,
    personalDataMasked: masked,
    category: row.category,
    position: row.position,
    hireDate: isoDate(row.hireDate),
    active: row.active,
    supervisorId: row.supervisorId,
    createdAt: row.createdAt.toISOString(),
  };
}

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';

const FILE_NUMBER_TAKEN = () =>
  new AppError(409, 'EMPLOYEE_FILE_NUMBER_TAKEN', 'Ya existe un empleado con ese legajo.');
const CUIL_TAKEN = () =>
  new AppError(409, 'EMPLOYEE_CUIL_TAKEN', 'Ya existe un empleado con ese CUIL.');

/** The audit snapshot of an employee: no DNI, no CUIL (they are not in the audit allowlist). */
const auditSnapshot = (row: EmployeeRow) => ({
  fileNumber: row.fileNumber,
  firstName: row.firstName,
  lastName: row.lastName,
  category: row.category,
  position: row.position,
  hireDate: isoDate(row.hireDate),
  active: row.active,
  supervisorId: row.supervisorId,
});

export function createEmployeeService(deps: EmployeeServiceDeps): EmployeeService {
  // Every audit write follows an already persisted change: best-effort (audit/best-effort.ts).
  const audit = bestEffortAudit(deps.audit, deps.logger);

  /** Object-level rule: what part of the organization this actor may see. */
  const visibleTo = (actor: AuthUser) =>
    actor.role === 'SUPERVISOR' ? { supervisorId: actor.id } : {};

  const maskedFor = (actor: AuthUser) => !FULL_PERSONAL_DATA_ROLES.includes(actor.role);

  async function load({ db, actor }: EmployeeContext, id: string) {
    const row = await db.employee.findFirst({ where: { id, ...visibleTo(actor) } });
    if (!row) throw notFound('No encontramos al empleado.');
    return row;
  }

  /** The supervisor must be an ACTIVE user with role SUPERVISOR of this organization. */
  async function assertSupervisor(
    { db }: EmployeeContext,
    supervisorId: string | null | undefined,
  ) {
    if (supervisorId === undefined || supervisorId === null) return;
    const user = await db.user.findUnique({ where: { id: supervisorId } });
    if (!user || !user.isActive || user.role !== 'SUPERVISOR') {
      throw new AppError(
        422,
        'INVALID_SUPERVISOR',
        'El supervisor tiene que ser un usuario activo con rol SUPERVISOR de tu organización.',
      );
    }
  }

  /** Friendly 409s. The unique indexes stay the real guard (see `translateUniqueViolation`). */
  async function assertNoConflict(
    { db }: EmployeeContext,
    fields: { fileNumber?: string; cuil?: string },
    excludeId?: string,
  ) {
    const others = excludeId === undefined ? {} : { NOT: { id: excludeId } };
    if (
      fields.fileNumber !== undefined &&
      (await db.employee.findFirst({ where: { fileNumber: fields.fileNumber, ...others } }))
    ) {
      throw FILE_NUMBER_TAKEN();
    }
    if (
      fields.cuil !== undefined &&
      (await db.employee.findFirst({ where: { cuil: fields.cuil, ...others } }))
    ) {
      throw CUIL_TAKEN();
    }
  }

  /**
   * Two simultaneous requests can both pass the read: the index rejects the second one. The re-read
   * names the conflicting field; if it finds nothing (the other row changed meanwhile), the answer
   * is still a 409, with the generic stable code, never a 500.
   */
  async function translateUniqueViolation(
    ctx: EmployeeContext,
    err: unknown,
    fields: { fileNumber?: string; cuil?: string },
    excludeId?: string,
  ): Promise<never> {
    if (!isUniqueViolation(err)) throw err;
    await assertNoConflict(ctx, fields, excludeId);
    throw new AppError(409, 'CONFLICT', 'Otro cambio simultáneo impidió guardar. Probá de nuevo.');
  }

  const record = (
    ctx: EmployeeContext,
    action: Parameters<AuditService['record']>[0]['action'],
    entityId: string,
    extra: { before?: Record<string, unknown>; after?: Record<string, unknown> },
  ) =>
    audit.record({
      organizationId: ctx.actor.organizationId,
      actorUserId: ctx.actor.id,
      action,
      entityType: 'Employee',
      entityId,
      ...extra,
      ...ctx.client,
    });

  async function setActive(ctx: EmployeeContext, id: string, active: boolean) {
    const row = await load(ctx, id);
    if (row.active === active) return toEmployeeDto(row, maskedFor(ctx.actor));
    const updated = await ctx.db.employee.update({ where: { id }, data: { active } });
    await record(ctx, active ? 'EMPLOYEE_ACTIVATED' : 'EMPLOYEE_DEACTIVATED', id, {
      before: { active: !active },
      after: { active },
    });
    return toEmployeeDto(updated, maskedFor(ctx.actor));
  }

  return {
    async create(ctx, body) {
      const { db, actor } = ctx;
      await assertSupervisor(ctx, body.supervisorId);
      await assertNoConflict(ctx, { fileNumber: body.fileNumber, cuil: body.cuil });
      let created;
      try {
        created = await db.employee.create({
          data: {
            organizationId: actor.organizationId,
            fileNumber: body.fileNumber,
            firstName: body.firstName,
            lastName: body.lastName,
            dni: body.dni,
            cuil: body.cuil,
            category: body.category,
            position: body.position,
            hireDate: toDbDate(body.hireDate),
            supervisorId: body.supervisorId ?? null,
          },
        });
      } catch (err) {
        return translateUniqueViolation(ctx, err, { fileNumber: body.fileNumber, cuil: body.cuil });
      }
      await record(ctx, 'EMPLOYEE_CREATED', created.id, { after: auditSnapshot(created) });
      return toEmployeeDto(created, maskedFor(actor));
    },

    async listUnassigned({ db }, query) {
      const where = {
        supervisorId: null,
        ...(query.active === undefined ? {} : { active: query.active }),
      };
      const [rows, total] = await Promise.all([
        db.employee.findMany({
          where,
          orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }, { id: 'asc' }],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
        db.employee.count({ where }),
      ]);
      // Like every list: never a full DNI or CUIL.
      return {
        data: rows.map((row) => toEmployeeDto(row, true)),
        meta: buildPageMeta(query, total),
      };
    },

    async list({ db, actor }, query) {
      const terms = query.search?.split(/\s+/).slice(0, 5) ?? [];
      const where = {
        // A SUPERVISOR's own scope always applies, so a filter can narrow it but never widen it.
        ...visibleTo(actor),
        ...(query.active === undefined ? {} : { active: query.active }),
        AND: [
          ...(query.supervisorId === undefined ? [] : [{ supervisorId: query.supervisorId }]),
          // Every word must match the first name, the last name or the file number.
          // `%`, `_` and `\` in a term are literal characters, not wildcards.
          ...terms.map(escapeLike).map((term) => ({
            OR: [
              { firstName: { contains: term, mode: 'insensitive' as const } },
              { lastName: { contains: term, mode: 'insensitive' as const } },
              { fileNumber: { contains: term, mode: 'insensitive' as const } },
            ],
          })),
        ],
      };
      const [rows, total] = await Promise.all([
        db.employee.findMany({
          where,
          orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }, { id: 'asc' }],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
        db.employee.count({ where }),
      ]);
      // Lists never carry a full DNI or CUIL, whatever the role.
      return {
        data: rows.map((row) => toEmployeeDto(row, true)),
        meta: buildPageMeta(query, total),
      };
    },

    async get(ctx, id) {
      return toEmployeeDto(await load(ctx, id), maskedFor(ctx.actor));
    },

    async update(ctx, id, body) {
      const before = await load(ctx, id);
      // The schema checks DNI and CUIL sent together; one sent alone is checked against the stored
      // value of the other. Same answer as the schema's, and neither value is echoed. A body that
      // touches neither is not checked (rows stored before this rule stay editable).
      const touchesIdentity = body.dni !== undefined || body.cuil !== undefined;
      if (touchesIdentity && !dniMatchesCuil(body.dni ?? before.dni, body.cuil ?? before.cuil)) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Los datos enviados no son válidos.', [
          { location: 'body', path: 'dni', message: DNI_CUIL_MISMATCH_MESSAGE },
        ]);
      }
      // Only a CHANGE of supervisor is validated: resending the stored one (a form that sends every
      // field) must not fail because that user stopped being a valid supervisor meanwhile.
      if (body.supervisorId !== before.supervisorId) await assertSupervisor(ctx, body.supervisorId);
      const changed = {
        ...(body.fileNumber !== undefined && body.fileNumber !== before.fileNumber
          ? { fileNumber: body.fileNumber }
          : {}),
        ...(body.cuil !== undefined && body.cuil !== before.cuil ? { cuil: body.cuil } : {}),
      };
      await assertNoConflict(ctx, changed, id);

      let updated;
      try {
        updated = await ctx.db.employee.update({
          where: { id },
          data: {
            ...(body.fileNumber === undefined ? {} : { fileNumber: body.fileNumber }),
            ...(body.firstName === undefined ? {} : { firstName: body.firstName }),
            ...(body.lastName === undefined ? {} : { lastName: body.lastName }),
            ...(body.dni === undefined ? {} : { dni: body.dni }),
            ...(body.cuil === undefined ? {} : { cuil: body.cuil }),
            ...(body.category === undefined ? {} : { category: body.category }),
            ...(body.position === undefined ? {} : { position: body.position }),
            ...(body.hireDate === undefined ? {} : { hireDate: toDbDate(body.hireDate) }),
            ...(body.supervisorId === undefined ? {} : { supervisorId: body.supervisorId }),
          },
        });
      } catch (err) {
        return translateUniqueViolation(ctx, err, changed, id);
      }

      // Audit only what changed, and never DNI or CUIL values: a change to either is flagged.
      const was = auditSnapshot(before) as Record<string, unknown>;
      const now = auditSnapshot(updated) as Record<string, unknown>;
      const keys = Object.keys(now).filter((key) => now[key] !== was[key]);
      const identityChanged = updated.dni !== before.dni || updated.cuil !== before.cuil;
      if (keys.length > 0 || identityChanged) {
        await record(ctx, 'EMPLOYEE_UPDATED', id, {
          before: Object.fromEntries(keys.map((key) => [key, was[key]])),
          after: {
            ...Object.fromEntries(keys.map((key) => [key, now[key]])),
            ...(identityChanged ? { reason: 'identity_document_changed' } : {}),
          },
        });
      }
      return toEmployeeDto(updated, maskedFor(ctx.actor));
    },

    deactivate: (ctx, id) => setActive(ctx, id, false),
    activate: (ctx, id) => setActive(ctx, id, true),
  };
}
