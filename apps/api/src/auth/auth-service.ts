import { randomUUID } from 'node:crypto';
import type { AuthUser, Role } from '@obrador/shared';
import type { AuditService } from '../audit/audit-service.js';
import type { PrismaClient } from '../db/client.js';
import type { ScopedPrisma } from '../db/scoped-prisma.js';
import { AppError } from '../http/errors.js';
import { ACCESS_TOKEN_TTL_SECONDS, signAccessToken } from './jwt.js';
import type { LoginThrottle } from './login-throttle.js';
import type { PasswordHasher } from './password-hasher.js';
import { validatePassword } from './password-policy.js';
import { REFRESH_TOKEN_TTL_MS, isIdleExpired } from './session-policy.js';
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

export interface AuthServiceDeps {
  prisma: PrismaClient;
  scopeFor: (organizationId: string) => ScopedPrisma;
  audit: AuditService;
  hasher: PasswordHasher;
  throttle: LoginThrottle;
  jwtAccessSecret: string;
  now?: () => Date;
}

export interface AuthService {
  login(email: string, password: string, client: ClientInfo): Promise<Session & { user: AuthUser }>;
  refresh(rawToken: string, client: ClientInfo): Promise<Session>;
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

const truncate = (value: string | null): string | null => (value ? value.slice(0, 255) : null);

export function createAuthService(deps: AuthServiceDeps): AuthService {
  const { prisma, scopeFor, audit, hasher, throttle, jwtAccessSecret } = deps;
  const now = deps.now ?? (() => new Date());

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
    db: ScopedPrisma,
    user: AuthUser,
    familyId: string,
    client: ClientInfo,
  ): Promise<{ raw: string; id: string }> {
    const raw = generateToken();
    const issuedAt = now();
    const row = await db.refreshToken.create({
      data: {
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

  const revokeFamily = (db: ScopedPrisma, familyId: string) =>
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
    await audit.record({
      organizationId,
      action: 'AUTH_LOGIN_FAILURE',
      entityType: 'User',
      entityId,
      after: { email, reason },
      ...client,
    });
  }

  /**
   * Counts a failed attempt for the (normalized) email, whether or not it belongs to a user, so
   * the response sequence is identical for both. The 5th failure still answers 401; from then on
   * every attempt answers 423 until the lock expires.
   */
  async function registerFailedAttempt(
    org: { organizationId: string | null; entityId: string },
    email: string,
    client: ClientInfo,
  ) {
    const result = await throttle.registerFailure(email);
    if (!result.locked) return;
    await audit.record({
      organizationId: org.organizationId,
      action: 'AUTH_ACCOUNT_LOCKED',
      entityType: 'User',
      entityId: org.entityId,
      after: { email, lockedUntil: result.lockedUntil },
      ...client,
    });
  }

  return {
    async login(email, password, client) {
      const found = await prisma.user.findUnique({ where: { email } });
      const subject = found
        ? { organizationId: found.organizationId, entityId: found.id }
        : { organizationId: null, entityId: 'unknown' };

      // Same answer for every email while locked (existing or not, right password or not).
      if (await throttle.isLocked(email)) {
        await hasher.verifyDummy(password); // keeps the cost of this path like the others
        await auditLoginFailure(subject.organizationId, subject.entityId, email, 'locked', client);
        throw new AppError(
          423,
          'ACCOUNT_LOCKED',
          'Demasiados intentos fallidos. Probá de nuevo en 15 minutos o recuperá tu contraseña.',
        );
      }

      if (!found || !found.isActive || !found.passwordHash) {
        await hasher.verifyDummy(password); // same cost as a real check: timing reveals nothing
        const reason = !found ? 'unknown_email' : found.isActive ? 'no_password' : 'inactive';
        await auditLoginFailure(subject.organizationId, subject.entityId, email, reason, client);
        await registerFailedAttempt(subject, email, client);
        throw invalidCredentials();
      }

      const db = scopeFor(found.organizationId);

      if (!(await hasher.verify(found.passwordHash, password))) {
        await auditLoginFailure(
          subject.organizationId,
          subject.entityId,
          email,
          'wrong_password',
          client,
        );
        await registerFailedAttempt(subject, email, client);
        throw invalidCredentials();
      }

      await throttle.clear(email);
      await db.user.update({ where: { id: found.id }, data: { lastLoginAt: now() } });

      const user = toAuthUser(found);
      const familyId = randomUUID();
      const refresh = await issueRefreshToken(db, user, familyId, client);
      await audit.record({
        organizationId: user.organizationId,
        actorUserId: user.id,
        action: 'AUTH_LOGIN_SUCCESS',
        entityType: 'User',
        entityId: user.id,
        after: { familyId },
        ...client,
      });

      return {
        accessToken: accessTokenFor(user, familyId),
        refreshToken: refresh.raw,
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
        user,
      };
    },

    async refresh(rawToken, client) {
      const stored = await prisma.refreshToken.findUnique({
        where: { tokenHash: hashToken(rawToken) },
      });
      if (!stored) throw invalidSession();
      const presented = stored; // const: stays narrowed inside the closure below

      const db = scopeFor(presented.organizationId);

      async function reuseDetected(): Promise<never> {
        // A rotated token came back: someone holds a stolen copy. Kill the whole session family.
        await revokeFamily(db, presented.familyId);
        await audit.record({
          organizationId: presented.organizationId,
          actorUserId: presented.userId,
          action: 'AUTH_REFRESH_REUSE_DETECTED',
          entityType: 'User',
          entityId: presented.userId,
          after: { familyId: presented.familyId },
          ...client,
        });
        throw invalidSession();
      }

      if (presented.revokedAt) {
        // Rotated tokens carry replacedById; tokens revoked by logout or password change do not.
        if (presented.replacedById) return reuseDetected();
        throw invalidSession();
      }
      if (presented.expiresAt.getTime() <= now().getTime()) throw invalidSession();

      const found = await db.user.findUnique({ where: { id: presented.userId } });
      if (!found || !found.isActive) {
        await revokeFamily(db, presented.familyId);
        throw invalidSession();
      }

      const user = toAuthUser(found);
      if (isIdleExpired(user.role, presented.lastUsedAt, now())) {
        await revokeFamily(db, presented.familyId);
        throw invalidSession('Tu sesión expiró por inactividad. Iniciá sesión de nuevo.');
      }

      // Claim the token: only one concurrent request can flip revokedAt from null.
      const claimed = await db.refreshToken.updateMany({
        where: { id: presented.id, revokedAt: null },
        data: { revokedAt: now() },
      });
      if (claimed.count !== 1) return reuseDetected();

      const next = await issueRefreshToken(db, user, presented.familyId, client);
      await db.refreshToken.update({
        where: { id: presented.id },
        data: { replacedById: next.id },
      });

      return {
        accessToken: accessTokenFor(user, presented.familyId),
        refreshToken: next.raw,
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      };
    },

    async logout(rawToken, client) {
      if (!rawToken) return;
      const presented = await prisma.refreshToken.findUnique({
        where: { tokenHash: hashToken(rawToken) },
      });
      if (!presented) return;

      await revokeFamily(scopeFor(presented.organizationId), presented.familyId);
      await audit.record({
        organizationId: presented.organizationId,
        actorUserId: presented.userId,
        action: 'AUTH_LOGOUT',
        entityType: 'User',
        entityId: presented.userId,
        after: { familyId: presented.familyId },
        ...client,
      });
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

      await db.user.update({
        where: { id: user.id },
        data: { passwordHash: await hasher.hash(newPassword) },
      });
      await throttle.clear(user.email);
      // A password change ends EVERY session, including the current one.
      await db.refreshToken.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: now() },
      });
      await audit.record({
        organizationId: user.organizationId,
        actorUserId: user.id,
        action: 'AUTH_PASSWORD_CHANGED',
        entityType: 'User',
        entityId: user.id,
        ...client,
      });
    },
  };
}
