import type { AuthUser, SessionDto } from '@obrador/shared';
import type { AuditService } from '../audit/audit-service.js';
import { bestEffortAudit, type BestEffortLogger } from '../audit/best-effort.js';
import type { ClientInfo } from '../auth/auth-service.js';
import type { ScopedPrisma } from '../db/scoped-prisma.js';
import { withSessionLock } from '../auth/session-lock.js';
import { liveTokenWhere } from '../auth/session-policy.js';
import { notFound } from '../http/errors.js';
import { describeDevice } from './device-label.js';

/**
 * Own sessions. A session is a refresh-token family; it is active while its newest token can
 * still refresh: not revoked, not expired and, for ADMIN/HSE, not idle for more than 8 h. Everything is filtered by the caller's userId (ownership) on top
 * of the organization scope: another user's session id is "not found".
 */

export interface SessionContext {
  db: ScopedPrisma;
  user: AuthUser;
  /** Family id of the session making the request. */
  currentSessionId: string;
  client: ClientInfo;
}

export interface SessionService {
  list(ctx: SessionContext): Promise<SessionDto[]>;
  revoke(ctx: SessionContext, sessionId: string): Promise<void>;
}

export function createSessionService(deps: {
  audit: AuditService;
  logger?: BestEffortLogger;
  now?: () => Date;
}): SessionService {
  const now = deps.now ?? (() => new Date());
  // The audit row is written after the revocation committed: best-effort (audit/best-effort.ts).
  const audit = bestEffortAudit(deps.audit, deps.logger);

  return {
    async list({ db, user, currentSessionId }) {
      const active = await db.refreshToken.findMany({
        where: { userId: user.id, ...liveTokenWhere(user.role, now()) },
        orderBy: { lastUsedAt: 'desc' },
      });
      const started = await db.refreshToken.groupBy({
        by: ['familyId'],
        where: { userId: user.id, familyId: { in: active.map((t) => t.familyId) } },
        _min: { createdAt: true },
      });
      const startOf = new Map(started.map((row) => [row.familyId, row._min.createdAt]));

      return active.map((token) => ({
        id: token.familyId,
        device: describeDevice(token.userAgent),
        ip: token.ip,
        createdAt: (startOf.get(token.familyId) ?? token.createdAt).toISOString(),
        lastUsedAt: token.lastUsedAt.toISOString(),
        current: token.familyId === currentSessionId,
      }));
    },

    async revoke({ db, user, client }, sessionId) {
      // Under the user's session lock, so a rotation in flight cannot slip a live successor past
      // this revocation (auth/session-lock.ts).
      const result = await withSessionLock(
        db,
        user.id,
        (tx) =>
          tx.refreshToken.updateMany({
            // Only a session that is still active (the same rule as list()): an expired, idle
            // or already revoked family "no longer exists" and answers 404 without an audit row.
            where: { familyId: sessionId, userId: user.id, ...liveTokenWhere(user.role, now()) },
            data: { revokedAt: now() },
          }),
        now(),
      );
      if (result.count === 0) throw notFound('No encontramos esa sesión.');
      await audit.record({
        organizationId: user.organizationId,
        actorUserId: user.id,
        action: 'AUTH_SESSIONS_REVOKED',
        entityType: 'User',
        entityId: user.id,
        after: { familyId: sessionId, sessionsRevoked: result.count },
        ...client,
      });
    },
  };
}
