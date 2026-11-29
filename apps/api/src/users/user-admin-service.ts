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
import { INVITE_TTL_MS, issueUserToken, revokeAllSessions } from '../accounts/user-tokens.js';
import type { AuditService } from '../audit/audit-service.js';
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
  const { audit, throttle, mailer, webBaseUrl, logger } = deps;
  const now = deps.now ?? (() => new Date());

  async function load({ db }: AdminContext, id: string) {
    const user = await db.user.findUnique({ where: { id } });
    if (!user) throw notFound('No encontramos al usuario.');
    return user;
  }

  /** The organization must always keep at least one active ADMIN. */
  async function assertKeepsAnAdmin(
    db: ScopedPrisma,
    target: { id: string; role: string; isActive: boolean },
  ) {
    if (target.role !== 'ADMIN' || !target.isActive) return;
    const others = await db.user.count({
      where: { role: 'ADMIN', isActive: true, id: { not: target.id } },
    });
    if (others === 0) {
      throw new AppError(
        409,
        'CONFLICT',
        'No podés dejar a la organización sin un ADMIN activo. Primero designá a otra persona como ADMIN.',
      );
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
        // Same answer whether the email exists here or in another organization.
        if (isUniqueViolation(err)) {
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
      if (roleChanges && body.role !== 'ADMIN') await assertKeepsAnAdmin(ctx.db, before);

      const updated = await ctx.db.user.update({
        where: { id },
        data: {
          ...(body.firstName === undefined ? {} : { firstName: body.firstName }),
          ...(body.lastName === undefined ? {} : { lastName: body.lastName }),
          ...(body.role === undefined ? {} : { role: body.role }),
        },
      });

      if (roleChanges) {
        await record(ctx, 'AUTH_ROLE_CHANGED', id, {
          before: { role: before.role },
          after: { role: updated.role },
        });
      }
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
      await assertKeepsAnAdmin(ctx.db, user);

      const updated = await ctx.db.user.update({ where: { id }, data: { isActive: false } });
      const sessionsRevoked = await revokeAllSessions(ctx.db, id, now());
      await record(ctx, 'AUTH_USER_DEACTIVATED', id, {
        before: { isActive: true },
        after: { isActive: false, sessionsRevoked },
      });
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
      await load(ctx, id);
      const revoked = await revokeAllSessions(ctx.db, id, now());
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
