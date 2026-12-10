import type { Logger } from 'pino';
import {
  buildPageMeta,
  type AuthUser,
  type CreateUserBody,
  type ListUsersQuery,
  type UpdateUserBody,
  type UserDto,
  type UserListResponse,
} from '@obrador/shared';
import { buildInviteLink, buildResetLink } from '../accounts/links.js';
import type { LastAdminGuard } from '../accounts/last-admin-guard.js';
import { INVITE_TTL_MS, issueUserToken, revokeAllSessions } from '../accounts/user-tokens.js';
import type { AuditService } from '../audit/audit-service.js';
import { bestEffortAudit } from '../audit/best-effort.js';
import type { ClientInfo } from '../auth/auth-service.js';
import type { LoginThrottle } from '../auth/login-throttle.js';
import type { ScopedPrisma } from '../db/scoped-prisma.js';
import { AppError, notFound } from '../http/errors.js';
import type { Mailer } from '../mail/mailer.js';
import { buildInviteEmail } from '../mail/templates.js';
import { toUserDto } from './user-dto.js';

/**
 * User administration (ADMIN only, enforced by the routes). Every query goes through the
 * organization-scoped client in `ctx.db`, so a user of another organization is simply "not found"
 * (404, never 403: existence is not leaked).
 */

export interface AdminContext {
  db: ScopedPrisma;
  actor: AuthUser;
  client: ClientInfo;
}

export interface UserAdminDeps {
  audit: AuditService;
  throttle: LoginThrottle;
  /** Race-proof "keep one active ADMIN" rule (the documented raw-query exception). */
  lastAdminGuard: LastAdminGuard;
  mailer: Mailer;
  webBaseUrl: string;
  logger: Logger;
  now?: () => Date;
}

export interface UserAdminService {
  create(
    ctx: AdminContext,
    body: CreateUserBody,
  ): Promise<{ user: UserDto; invitationEmailSent: boolean }>;
  list(ctx: AdminContext, query: ListUsersQuery): Promise<UserListResponse>;
  get(ctx: AdminContext, id: string): Promise<UserDto>;
  update(ctx: AdminContext, id: string, body: UpdateUserBody): Promise<UserDto>;
  deactivate(ctx: AdminContext, id: string): Promise<UserDto>;
  activate(ctx: AdminContext, id: string): Promise<UserDto>;
  recoveryLink(ctx: AdminContext, id: string): Promise<{ link: string; expiresAt: string }>;
  revokeSessions(ctx: AdminContext, id: string): Promise<{ revoked: number }>;
  /** Clears the failed-login lock of the user's email. */
  unlock(ctx: AdminContext, id: string): Promise<void>;
}

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';

export function createUserAdminService(deps: UserAdminDeps): UserAdminService {
  const { throttle, lastAdminGuard, mailer, webBaseUrl, logger } = deps;
  // Every audit write here follows an already persisted change (or precedes an intended error
  // answer): best-effort (audit/best-effort.ts), it never changes the result.
  const audit = bestEffortAudit(deps.audit, logger);
  const now = deps.now ?? (() => new Date());

  async function load({ db }: AdminContext, id: string) {
    const user = await db.user.findUnique({ where: { id } });
    if (!user) throw notFound('No encontramos al usuario.');
    return user;
  }

  /**
   * One audit row per employee left without supervisor (no DNI or CUIL: only the ids). Best-effort
   * and after the commit, like every other audit write here.
   */
  async function recordUnassigned(
    ctx: AdminContext,
    supervisorId: string,
    employeeIds: string[],
    reason: 'supervisor_deactivated' | 'supervisor_role_changed',
  ) {
    for (const employeeId of employeeIds) {
      await audit.record({
        organizationId: ctx.actor.organizationId,
        actorUserId: ctx.actor.id,
        action: 'EMPLOYEE_SUPERVISOR_UNASSIGNED',
        entityType: 'Employee',
        entityId: employeeId,
        before: { supervisorId },
        after: { supervisorId: null, reason },
        ...ctx.client,
      });
    }
  }

  const record = (
    ctx: AdminContext,
    action: Parameters<AuditService['record']>[0]['action'],
    entityId: string,
    extra: { before?: Record<string, unknown>; after?: Record<string, unknown> } = {},
  ) =>
    audit.record({
      organizationId: ctx.actor.organizationId,
      actorUserId: ctx.actor.id,
      action,
      entityType: 'User',
      entityId,
      ...extra,
      ...ctx.client,
    });

  return {
    async create(ctx, body) {
      const { db, actor } = ctx;
      let created;
      try {
        created = await db.user.create({
          data: {
            organizationId: actor.organizationId,
            email: body.email,
            firstName: body.firstName,
            lastName: body.lastName,
            role: body.role,
          },
        });
      } catch (err) {
        // Emails are globally unique, so this 409 DOES reveal that the email is registered in
        // some organization (documented trade-off in docs/seguridad.md). The message does not
        // say where, the attempt is audited without the email, and the route is rate limited.
        if (isUniqueViolation(err)) {
          await record(ctx, 'AUTH_USER_CREATE_CONFLICT', 'unknown');
          throw new AppError(409, 'CONFLICT', 'No pudimos crear el usuario con esos datos.');
        }
        throw err;
      }

      const { raw } = await issueUserToken(db, {
        organizationId: actor.organizationId,
        userId: created.id,
        type: 'INVITE',
        createdById: actor.id,
        now: now(),
      });
      await record(ctx, 'AUTH_USER_CREATED', created.id, {
        after: {
          email: created.email,
          firstName: created.firstName,
          lastName: created.lastName,
          role: created.role,
        },
      });

      let invitationEmailSent = true;
      try {
        await mailer.send({
          to: created.email,
          ...buildInviteEmail({
            firstName: created.firstName,
            link: buildInviteLink(webBaseUrl, raw),
            ttlHours: INVITE_TTL_MS / 3_600_000,
          }),
        });
      } catch (err) {
        invitationEmailSent = false;
        logger.warn(
          { errorName: err instanceof Error ? err.name : 'unknown' },
          'invite email failed',
        );
      }
      return { user: toUserDto(created), invitationEmailSent };
    },

    async list({ db }, query) {
      const where = {
        ...(query.role ? { role: query.role } : {}),
        ...(query.isActive === undefined ? {} : { isActive: query.isActive }),
      };
      const [rows, total] = await Promise.all([
        db.user.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
        db.user.count({ where }),
      ]);
      return { data: rows.map(toUserDto), meta: buildPageMeta(query, total) };
    },

    async get(ctx, id) {
      return toUserDto(await load(ctx, id));
    },

    async update(ctx, id, body) {
      const before = await load(ctx, id);
      const roleChanges = body.role !== undefined && body.role !== before.role;
      const data = {
        ...(body.firstName === undefined ? {} : { firstName: body.firstName }),
        ...(body.lastName === undefined ? {} : { lastName: body.lastName }),
        ...(body.role === undefined ? {} : { role: body.role }),
      };

      // A role change goes through the guard transaction: moving away from ADMIN can reduce the
      // ADMIN count (lock, re-check and write atomically), and moving away from SUPERVISOR
      // unassigns that user's employees in the same transaction. A new role other than SUPERVISOR
      // always clears (the stored role may have changed since `load`). Only ADMIN -> ADMIN skips
      // it (the guard would refuse the last ADMIN even though nothing is reduced), like names.
      let updated;
      let unassigned: string[] = [];
      if (body.role !== undefined && !(body.role === 'ADMIN' && before.role === 'ADMIN')) {
        const newRole = body.role;
        unassigned = await lastAdminGuard.run(ctx.actor.organizationId, id, async (tx) => {
          await tx.updateTarget(data);
          return newRole === 'SUPERVISOR' ? [] : tx.unassignSupervisedEmployees();
        });
        updated = await load(ctx, id);
      } else {
        updated = await ctx.db.user.update({ where: { id }, data });
      }

      if (roleChanges) {
        await record(ctx, 'AUTH_ROLE_CHANGED', id, {
          before: { role: before.role },
          after: { role: updated.role },
        });
      }
      await recordUnassigned(ctx, id, unassigned, 'supervisor_role_changed');
      const namesChange =
        updated.firstName !== before.firstName || updated.lastName !== before.lastName;
      if (namesChange) {
        await record(ctx, 'AUTH_USER_UPDATED', id, {
          before: { firstName: before.firstName, lastName: before.lastName },
          after: { firstName: updated.firstName, lastName: updated.lastName },
        });
      }
      return toUserDto(updated);
    },

    async deactivate(ctx, id) {
      const user = await load(ctx, id);
      if (!user.isActive) return toUserDto(user);
      // The deactivation and the unassignment of the user's employees (if a SUPERVISOR) commit
      // together; the deactivation is never blocked by it.
      const unassigned = await lastAdminGuard.run(ctx.actor.organizationId, id, async (tx) => {
        await tx.updateTarget({ isActive: false });
        return tx.unassignSupervisedEmployees();
      });
      const updated = await load(ctx, id);
      const sessionsRevoked = await revokeAllSessions(ctx.db, updated, now());
      await record(ctx, 'AUTH_USER_DEACTIVATED', id, {
        before: { isActive: true },
        after: { isActive: false, sessionsRevoked },
      });
      await recordUnassigned(ctx, id, unassigned, 'supervisor_deactivated');
      return toUserDto(updated);
    },

    async activate(ctx, id) {
      const user = await load(ctx, id);
      if (user.isActive) return toUserDto(user);

      const updated = await ctx.db.user.update({
        where: { id },
        data: { isActive: true },
      });
      await throttle.clear(updated.email);
      await record(ctx, 'AUTH_USER_ACTIVATED', id, {
        before: { isActive: false },
        after: { isActive: true },
      });
      return toUserDto(updated);
    },

    async recoveryLink(ctx, id) {
      const user = await load(ctx, id);
      if (!user.isActive) {
        throw new AppError(
          409,
          'CONFLICT',
          'El usuario está desactivado: activalo antes de generar un enlace.',
        );
      }
      const { raw, expiresAt } = await issueUserToken(ctx.db, {
        organizationId: ctx.actor.organizationId,
        userId: id,
        type: 'PASSWORD_RESET',
        createdById: ctx.actor.id,
        now: now(),
      });
      await record(ctx, 'AUTH_PASSWORD_RESET_REQUESTED', id, {
        after: { reason: 'admin_recovery_link' },
      });
      // Returned once; only the hash is stored, so it cannot be retrieved later.
      return { link: buildResetLink(webBaseUrl, raw), expiresAt: expiresAt.toISOString() };
    },

    async revokeSessions(ctx, id) {
      const user = await load(ctx, id);
      const revoked = await revokeAllSessions(ctx.db, user, now());
      await record(ctx, 'AUTH_SESSIONS_REVOKED', id, { after: { sessionsRevoked: revoked } });
      return { revoked };
    },

    async unlock(ctx, id) {
      const user = await load(ctx, id); // scoped lookup: another organization's user is a 404
      await throttle.clear(user.email);
      await record(ctx, 'AUTH_ACCOUNT_UNLOCKED', id);
    },
  };
}
