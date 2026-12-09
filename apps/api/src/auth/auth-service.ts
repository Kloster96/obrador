import { randomUUID } from 'node:crypto';
import type { AuthUser, Role } from '@obrador/shared';
import type { Logger } from 'pino';
import type { AuditService } from '../audit/audit-service.js';
import type { PrismaClient } from '../db/client.js';
import type { ScopedPrisma } from '../db/scoped-prisma.js';
import { AppError } from '../http/errors.js';
import { ACCESS_TOKEN_TTL_SECONDS, signAccessToken } from './jwt.js';
import type { LoginThrottle } from './login-throttle.js';
import type { PasswordHasher } from './password-hasher.js';
import { validatePassword } from './password-policy.js';
import { createRefreshTokenCleanup, type RefreshTokenCleanup } from './refresh-token-cleanup.js';
import { withSessionLock, type Defer, type SessionTx } from './session-lock.js';
import { REFRESH_GRACE_SECONDS, REFRESH_TOKEN_TTL_MS, isIdleExpired } from './session-policy.js';
import { generateToken, hashToken } from './tokens.js';

/**
 * Login, refresh rotation, logout and password change.
 *
 * This file uses the UNSCOPED client (listed in test/unscoped-client-guard.test.ts) for exactly
 * two lookups that happen before the organization is known: user by email (login) and refresh
 * token by hash. Everything after that goes through the client scoped to the found row's
 * organization.
 */

export interface ClientInfo {
  ip: string | null;
  userAgent: string | null;
}

export interface Session {
  accessToken: string;
  /** Raw opaque refresh token. Only ever sent in the httpOnly cookie, never in a JSON body. */
  refreshToken: string;
  expiresIn: number;
}

export interface RefreshResult {
  accessToken: string;
  /** Null when the grace period was used: no new refresh token is issued. */
  refreshToken: string | null;
  expiresIn: number;
}

export interface AuthServiceDeps {
  prisma: PrismaClient;
  scopeFor: (organizationId: string) => ScopedPrisma;
  audit: AuditService;
  hasher: PasswordHasher;
  throttle: LoginThrottle;
  jwtAccessSecret: string;
  /** Grace period of a just-rotated refresh token (default REFRESH_GRACE_SECONDS). */
  refreshGraceSeconds?: number;
  now?: () => Date;
  /** Where failures of best-effort work after a commit are reported (never secrets). */
  logger?: Pick<Logger, 'error' | 'warn'>;
  /** Refresh-token purge started after each successful refresh (default: the real one). */
  cleanup?: RefreshTokenCleanup;
  /** Test seam: runs between claiming the old refresh token and inserting its successor. */
  afterRotationClaim?: () => Promise<void>;
  /** Test seam: runs between a successful login password verify and the session issuance. */
  afterLoginVerify?: () => Promise<void>;
}

export interface AuthService {
  login(email: string, password: string, client: ClientInfo): Promise<Session & { user: AuthUser }>;
  refresh(rawToken: string, client: ClientInfo): Promise<RefreshResult>;
  logout(rawToken: string | undefined, client: ClientInfo): Promise<void>;
  changePassword(input: {
    db: ScopedPrisma;
    user: AuthUser;
    currentPassword: string;
    newPassword: string;
    client: ClientInfo;
  }): Promise<void>;
}

// One message for every credential failure: unknown email, wrong password, deactivated user,
// user without a password yet. The client cannot tell them apart.
const invalidCredentials = () => new AppError(401, 'INVALID_CREDENTIALS', 'Credenciales inválidas');
const invalidSession = (message = 'La sesión no es válida. Iniciá sesión de nuevo.') =>
  new AppError(401, 'INVALID_TOKEN', message);

type RefreshRow = NonNullable<Awaited<ReturnType<PrismaClient['refreshToken']['findUnique']>>>;

const truncate = (value: string | null): string | null => (value ? value.slice(0, 255) : null);

export function createAuthService(deps: AuthServiceDeps): AuthService {
  const { prisma, scopeFor, audit, hasher, throttle, jwtAccessSecret } = deps;
  const now = deps.now ?? (() => new Date());
  const graceMs = (deps.refreshGraceSeconds ?? REFRESH_GRACE_SECONDS) * 1000;
  const cleanup = deps.cleanup ?? createRefreshTokenCleanup({ prisma, now });

  /**
   * Audit writes deferred after a session-lock commit are best-effort: a failure is logged (error
   * name and code only, never the event or token data) and swallowed, so it cannot change the
   * answer of a committed change. Consequence: that audit row is missing.
   */
  const onDeferredError = (error: unknown): void => {
    const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
    deps.logger?.error(
      {
        errName: typeof name === 'string' ? name : undefined,
        errCode: typeof code === 'string' ? code : undefined,
      },
      'Deferred job failed after the session transaction committed',
    );
  };

  /** Runs an audit write after the change is persisted; a failure is logged and swallowed. */
  async function auditBestEffort(work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (error) {
      onDeferredError(error);
    }
  }

  const toAuthUser = (user: {
    id: string;
    organizationId: string;
    email: string;
    firstName: string;
    lastName: string;
    role: string;
  }): AuthUser => ({
    id: user.id,
    organizationId: user.organizationId,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    role: user.role as Role,
  });

  const accessTokenFor = (user: AuthUser, familyId: string): string =>
    signAccessToken(
      { sub: user.id, org: user.organizationId, role: user.role, sid: familyId },
      jwtAccessSecret,
      now().getTime(),
    );

  /** Stores a new refresh token (hash only) and returns the raw value. */
  async function issueRefreshToken(
    db: Pick<SessionTx, 'refreshToken'>,
    user: AuthUser,
    familyId: string,
    client: ClientInfo,
    id?: string,
  ): Promise<{ raw: string; id: string }> {
    const raw = generateToken();
    const issuedAt = now();
    const row = await db.refreshToken.create({
      data: {
        ...(id ? { id } : {}),
        organizationId: user.organizationId,
        userId: user.id,
        familyId,
        tokenHash: hashToken(raw),
        expiresAt: new Date(issuedAt.getTime() + REFRESH_TOKEN_TTL_MS),
        lastUsedAt: issuedAt,
        ip: client.ip,
        userAgent: truncate(client.userAgent),
      },
    });
    return { raw, id: row.id };
  }

  const revokeFamily = (db: Pick<SessionTx, 'refreshToken'>, familyId: string) =>
    db.refreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: now() },
    });

  async function auditLoginFailure(
    organizationId: string | null,
    entityId: string,
    email: string,
    reason: string,
    client: ClientInfo,
  ) {
    await auditBestEffort(() =>
      audit.record({
        organizationId,
        action: 'AUTH_LOGIN_FAILURE',
        entityType: 'User',
        entityId,
        after: { email, reason },
        ...client,
      }),
    );
  }

  /**
   * Records the failure of a reserved attempt for the (normalized) email, whether or not it
   * belongs to a user, so the response sequence is identical for both. The 5th failure still
   * answers 401; from then on every attempt answers 423 until the lock expires.
   */
  async function registerFailedAttempt(
    org: { organizationId: string | null; entityId: string },
    email: string,
    attempt: number,
    client: ClientInfo,
  ) {
    const result = await throttle.registerFailure(email, attempt);
    if (!result.locked) return;
    await auditBestEffort(() =>
      audit.record({
        organizationId: org.organizationId,
        action: 'AUTH_ACCOUNT_LOCKED',
        entityType: 'User',
        entityId: org.entityId,
        after: { email, lockedUntil: result.lockedUntil },
        ...client,
      }),
    );
  }

  return {
    async login(email, password, client) {
      const found = await prisma.user.findUnique({ where: { email } });
      const subject = found
        ? { organizationId: found.organizationId, entityId: found.id }
        : { organizationId: null, entityId: 'unknown' };

      const locked = async (): Promise<never> => {
        await auditLoginFailure(subject.organizationId, subject.entityId, email, 'locked', client);
        throw new AppError(
          423,
          'ACCOUNT_LOCKED',
          'Demasiados intentos fallidos. Probá de nuevo en 15 minutos o recuperá tu contraseña.',
        );
      };

      // Reserve the attempt BEFORE checking the password. Same answer for every email while
      // locked or while 5 attempts are already in flight (existing or not, right password or not).
      const reservation = await throttle.reserveAttempt(email);
      if (!reservation.allowed) {
        await hasher.verifyDummy(password); // keeps the cost of this path like the others
        return locked();
      }
      const failed = async (reason: string): Promise<never> => {
        // Register FIRST so the lock is set even if the audit write fails (a row stranded at 5
        // attempts without a lock would be reset by the stuck-slot rule), then audit best-effort.
        await registerFailedAttempt(subject, email, reservation.attempt, client);
        await auditLoginFailure(subject.organizationId, subject.entityId, email, reason, client);
        throw invalidCredentials();
      };

      if (!found || !found.isActive || !found.passwordHash) {
        await hasher.verifyDummy(password); // same cost as a real check: timing reveals nothing
        return failed(!found ? 'unknown_email' : found.isActive ? 'no_password' : 'inactive');
      }

      const db = scopeFor(found.organizationId);

      if (!(await hasher.verify(found.passwordHash, password))) return failed('wrong_password');

      // A concurrent failure may have locked the key while this password was being checked: a
      // correct guess inside a burst must not log in.
      if (!(await throttle.clearUnlessLocked(email))) return locked();
      await deps.afterLoginVerify?.();

      // The family is issued under the user's session lock (auth/session-lock.ts), and the user
      // is re-read there: a password change/reset or a deactivation that committed while argon2
      // was running (outside the lock) wins, so no family is born after that revocation.
      const familyId = randomUUID();
      const issued = await withSessionLock<
        { refused: string } | { user: AuthUser; refresh: { raw: string } }
      >(
        db,
        found.id,
        async (tx, defer) => {
          const current = await tx.user.findUnique({ where: { id: found.id } });
          if (!current?.isActive) return { refused: 'inactive' };
          if (current.passwordHash !== found.passwordHash) return { refused: 'password_changed' };
          await tx.user.update({ where: { id: found.id }, data: { lastLoginAt: now() } });
          const user = toAuthUser(current);
          const refresh = await issueRefreshToken(tx, user, familyId, client);
          defer(() =>
            audit.record({
              organizationId: user.organizationId,
              actorUserId: user.id,
              action: 'AUTH_LOGIN_SUCCESS',
              entityType: 'User',
              entityId: user.id,
              after: { familyId },
              ...client,
            }),
          );
          return { user, refresh };
        },
        now(),
        onDeferredError,
      );
      // Same generic 401 as any other failed login.
      if ('refused' in issued) return failed(issued.refused);
      const { user, refresh } = issued;

      return {
        accessToken: accessTokenFor(user, familyId),
        refreshToken: refresh.raw,
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
        user,
      };
    },

    async refresh(rawToken, client) {
      const found = await prisma.refreshToken.findUnique({
        where: { tokenHash: hashToken(rawToken) },
      });
      if (!found) throw invalidSession();

      // The whole rotation runs under the user's session lock (auth/session-lock.ts): a
      // concurrent revocation either committed before (the re-read below sees the token revoked)
      // or waits and then revokes the committed successor.
      const result = await withSessionLock(
        scopeFor(found.organizationId),
        found.userId,
        (db, defer) => refreshLocked(db, defer, found.id, client),
        now(),
        onDeferredError,
      );
      // Started after the rotation committed and the lock was released, and NOT awaited: a slow
      // or failing purge must never delay or fail a refresh that already succeeded (the client
      // would lose the response of a committed rotation). Its failure is only logged.
      void cleanup.runIfDue().catch((error: unknown) => {
        const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
        deps.logger?.warn(
          {
            errName: typeof name === 'string' ? name : undefined,
            errCode: typeof code === 'string' ? code : undefined,
          },
          'Refresh token purge failed',
        );
      });
      return result;
    },

    async logout(rawToken, client) {
      if (!rawToken) return;
      const presented = await prisma.refreshToken.findUnique({
        where: { tokenHash: hashToken(rawToken) },
      });
      if (!presented) return;

      await withSessionLock(
        scopeFor(presented.organizationId),
        presented.userId,
        async (db, defer) => {
          await revokeFamily(db, presented.familyId);
          defer(() =>
            audit.record({
              organizationId: presented.organizationId,
              actorUserId: presented.userId,
              action: 'AUTH_LOGOUT',
              entityType: 'User',
              entityId: presented.userId,
              after: { familyId: presented.familyId },
              ...client,
            }),
          );
        },
        now(),
        onDeferredError,
      );
    },

    async changePassword({ db, user, currentPassword, newPassword, client }) {
      const found = await db.user.findUnique({ where: { id: user.id } });
      if (!found?.passwordHash || !(await hasher.verify(found.passwordHash, currentPassword))) {
        throw new AppError(400, 'INVALID_CREDENTIALS', 'La contraseña actual no es correcta.');
      }

      const check = validatePassword(newPassword, { email: user.email });
      if (!check.ok) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Los datos enviados no son válidos.', [
          { location: 'body', path: 'newPassword', message: check.message },
        ]);
      }

      // Hash BEFORE taking the session lock: argon2 is slow and must not hold the user's row.
      const passwordHash = await hasher.hash(newPassword);
      await withSessionLock(
        db,
        user.id,
        async (tx, defer) => {
          await tx.user.update({ where: { id: user.id }, data: { passwordHash } });
          // A password change ends EVERY session, including the current one.
          await tx.refreshToken.updateMany({
            where: { userId: user.id, revokedAt: null },
            data: { revokedAt: now() },
          });
          defer(() =>
            audit.record({
              organizationId: user.organizationId,
              actorUserId: user.id,
              action: 'AUTH_PASSWORD_CHANGED',
              entityType: 'User',
              entityId: user.id,
              ...client,
            }),
          );
        },
        now(),
        onDeferredError,
      );
      await throttle.clear(user.email);
    },
  };

  /** Refresh of the token `tokenId`, run while holding the user's session lock. */
  async function refreshLocked(
    db: SessionTx,
    defer: Defer,
    tokenId: string,
    client: ClientInfo,
  ): Promise<RefreshResult> {
    // Re-read under the lock: whatever a concurrent revocation committed is visible now.
    const stored = await db.refreshToken.findUnique({ where: { id: tokenId } });
    if (!stored) throw invalidSession();

    async function reuseDetected(row: RefreshRow): Promise<never> {
      // A rotated token came back outside its grace: someone holds a stolen copy. Kill the
      // whole session family (the successor included). The revocation commits even though
      // this throws (withSessionLock); the audit row is written after the commit.
      await revokeFamily(db, row.familyId);
      defer(() =>
        audit.record({
          organizationId: row.organizationId,
          actorUserId: row.userId,
          action: 'AUTH_REFRESH_REUSE_DETECTED',
          entityType: 'User',
          entityId: row.userId,
          after: { familyId: row.familyId },
          ...client,
        }),
      );
      throw invalidSession();
    }

    /** Active user and the idle rule: the checks shared by the normal and the grace path. */
    async function activeUserOf(row: RefreshRow): Promise<AuthUser> {
      const found = await db.user.findUnique({ where: { id: row.userId } });
      if (!found || !found.isActive) {
        await revokeFamily(db, row.familyId);
        throw invalidSession();
      }
      const user = toAuthUser(found);
      if (isIdleExpired(user.role, row.lastUsedAt, now())) {
        await revokeFamily(db, row.familyId);
        throw invalidSession('Tu sesión expiró por inactividad. Iniciá sesión de nuevo.');
      }
      return user;
    }

    /**
     * A ROTATED token (revoked with a successor) shows up again. Within the grace period and
     * once only it yields a fresh access token for the same session and NOTHING else: no new
     * refresh token, because the browser already holds the successor from the first response.
     */
    async function graceRefresh(row: RefreshRow): Promise<RefreshResult> {
      if (row.expiresAt.getTime() <= now().getTime()) throw invalidSession();

      const withinGrace =
        row.revokedAt !== null && now().getTime() - row.revokedAt.getTime() <= graceMs;
      if (!row.replacedById || row.graceUsedAt !== null || !withinGrace) {
        return reuseDetected(row);
      }

      // Revoked by logout, password change or an admin AFTER the rotation: the family is dead
      // (those revocations leave no successor). Rotation alone never matches this filter.
      const killed = await db.refreshToken.count({
        where: { familyId: row.familyId, revokedAt: { not: null }, replacedById: null },
      });
      if (killed > 0) return reuseDetected(row);

      const user = await activeUserOf(row);

      // Atomic single use: of two concurrent requests only one flips graceUsedAt.
      const claimed = await db.refreshToken.updateMany({
        where: { id: row.id, graceUsedAt: null },
        data: { graceUsedAt: now() },
      });
      if (claimed.count !== 1) return reuseDetected(row);

      defer(() =>
        audit.record({
          organizationId: row.organizationId,
          actorUserId: row.userId,
          action: 'AUTH_REFRESH_GRACE_USED',
          entityType: 'User',
          entityId: row.userId,
          after: { familyId: row.familyId },
          ...client,
        }),
      );
      return {
        accessToken: accessTokenFor(user, row.familyId),
        refreshToken: null,
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      };
    }

    if (stored.revokedAt) {
      // Rotated tokens carry replacedById; tokens revoked by logout, password change or an
      // admin do not and never get grace.
      if (!stored.replacedById) throw invalidSession();
      return graceRefresh(stored);
    }
    if (stored.expiresAt.getTime() <= now().getTime()) throw invalidSession();

    const user = await activeUserOf(stored);

    // Claim the token: only one concurrent request can flip revokedAt from null. The successor
    // id is written in the same statement, so a concurrent request that loses the race already
    // sees a properly rotated token.
    const nextId = randomUUID();
    const claimed = await db.refreshToken.updateMany({
      where: { id: stored.id, revokedAt: null },
      data: { revokedAt: now(), replacedById: nextId },
    });
    if (claimed.count !== 1) {
      // Lost the race to a concurrent refresh with the same token (two tabs): evaluate it as a
      // rotated token, i.e. the grace period decides.
      const current = await db.refreshToken.findUnique({ where: { id: stored.id } });
      if (current?.revokedAt && current.replacedById) return graceRefresh(current);
      throw invalidSession();
    }

    await deps.afterRotationClaim?.();
    const next = await issueRefreshToken(db, user, stored.familyId, client, nextId);
    return {
      accessToken: accessTokenFor(user, stored.familyId),
      refreshToken: next.raw,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    };
  }
}
