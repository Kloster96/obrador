import type { Logger } from 'pino';
import type { AuditService } from '../audit/audit-service.js';
import { bestEffortAudit } from '../audit/best-effort.js';
import type { ClientInfo } from '../auth/auth-service.js';
import type { LoginThrottle } from '../auth/login-throttle.js';
import type { PasswordHasher } from '../auth/password-hasher.js';
import { validatePassword } from '../auth/password-policy.js';
import { generateToken, hashToken } from '../auth/tokens.js';
import type { PrismaClient } from '../db/client.js';
import type { ScopedPrisma } from '../db/scoped-prisma.js';
import { AppError } from '../http/errors.js';
import type { Mailer } from '../mail/mailer.js';
import { buildResetEmail } from '../mail/templates.js';
import { buildResetLink } from './links.js';
import {
  RESET_TTL_MS,
  issueUserToken,
  revokeAllSessions,
  type UserTokenKind,
} from './user-tokens.js';

/**
 * Public account flows: accept an invitation, request and complete a password reset.
 *
 * This file uses the UNSCOPED client (listed in test/unscoped-client-guard.test.ts) only for the
 * two lookups that happen before the organization is known: user by email and token by hash.
 * Everything after that goes through the client scoped to the found row's organization.
 */

export interface AccountServiceDeps {
  prisma: PrismaClient;
  scopeFor: (organizationId: string) => ScopedPrisma;
  audit: AuditService;
  hasher: PasswordHasher;
  throttle: LoginThrottle;
  mailer: Mailer;
  webBaseUrl: string;
  logger: Logger;
  now?: () => Date;
}

export interface AccountService {
  acceptInvite(token: string, password: string, client: ClientInfo): Promise<void>;
  /** Always resolves the same way, whether or not the email belongs to a user. */
  forgotPassword(email: string, client: ClientInfo): Promise<void>;
  resetPassword(token: string, password: string, client: ClientInfo): Promise<void>;
}

// One error for unknown, expired, used or otherwise unusable tokens.
const invalidToken = () =>
  new AppError(
    400,
    'INVALID_OR_EXPIRED_TOKEN',
    'El enlace no es válido o ya venció. Pedí uno nuevo.',
  );

export function createAccountService(deps: AccountServiceDeps): AccountService {
  const { prisma, scopeFor, hasher, throttle, mailer, webBaseUrl, logger } = deps;
  // Every audit write here follows an already persisted change: best-effort (audit/best-effort.ts).
  const audit = bestEffortAudit(deps.audit, logger);
  const now = deps.now ?? (() => new Date());

  /** Finds a usable (existing, unused, unexpired) token of the type whose user can still log in. */
  async function findRedeemable(raw: string, type: UserTokenKind) {
    const token = await prisma.userToken.findUnique({ where: { tokenHash: hashToken(raw) } });
    if (!token || token.type !== type || token.usedAt || token.expiresAt <= now()) {
      throw invalidToken();
    }
    const db = scopeFor(token.organizationId);
    const user = await db.user.findUnique({ where: { id: token.userId } });
    if (!user?.isActive) throw invalidToken();
    return { db, token, user };
  }

  /** Atomic single-use claim: of two concurrent requests only one flips usedAt. */
  async function claim(db: ScopedPrisma, tokenId: string): Promise<void> {
    const claimed = await db.userToken.updateMany({
      where: { id: tokenId, usedAt: null, expiresAt: { gt: now() } },
      data: { usedAt: now() },
    });
    if (claimed.count !== 1) throw invalidToken();
  }

  function checkPassword(password: string, email: string): void {
    const check = validatePassword(password, { email });
    if (!check.ok) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Los datos enviados no son válidos.', [
        { location: 'body', path: 'password', message: check.message },
      ]);
    }
  }

  /** Same shape of work as the real path, so response time does not reveal the email. */
  async function decoyWork(): Promise<void> {
    const fake = hashToken(generateToken());
    await prisma.userToken.updateMany({ where: { tokenHash: fake }, data: { usedAt: now() } });
    await prisma.userToken.findUnique({ where: { tokenHash: fake } });
  }

  return {
    async acceptInvite(rawToken, password, client) {
      const { db, token, user } = await findRedeemable(rawToken, 'INVITE');
      if (user.passwordHash) throw invalidToken(); // invitations only activate pending accounts
      checkPassword(password, user.email); // a weak password does not burn the token
      const passwordHash = await hasher.hash(password);

      await claim(db, token.id);
      await db.user.update({ where: { id: user.id }, data: { passwordHash } });
      await audit.record({
        organizationId: user.organizationId,
        actorUserId: user.id,
        action: 'AUTH_INVITE_ACCEPTED',
        entityType: 'User',
        entityId: user.id,
        ...client,
      });
    },

    async forgotPassword(email, client) {
      const user = await prisma.user.findUnique({ where: { email } });
      if (!user || !user.isActive || !user.passwordHash) {
        await decoyWork();
        return;
      }

      const db = scopeFor(user.organizationId);
      const { raw } = await issueUserToken(db, {
        organizationId: user.organizationId,
        userId: user.id,
        type: 'PASSWORD_RESET',
        now: now(),
      });
      await audit.record({
        organizationId: user.organizationId,
        actorUserId: user.id,
        action: 'AUTH_PASSWORD_RESET_REQUESTED',
        entityType: 'User',
        entityId: user.id,
        after: { reason: 'self_service' },
        ...client,
      });

      // Not awaited: SMTP latency must not reveal that the email exists.
      const message = buildResetEmail({
        firstName: user.firstName,
        link: buildResetLink(webBaseUrl, raw),
        ttlMinutes: RESET_TTL_MS / 60_000,
      });
      mailer.send({ to: user.email, ...message }).catch((err: unknown) => {
        logger.warn(
          { errorName: err instanceof Error ? err.name : 'unknown' },
          'reset email failed',
        );
      });
    },

    async resetPassword(rawToken, password, client) {
      const { db, token, user } = await findRedeemable(rawToken, 'PASSWORD_RESET');
      checkPassword(password, user.email);
      const passwordHash = await hasher.hash(password);

      await claim(db, token.id);
      await db.user.update({
        where: { id: user.id },
        data: { passwordHash },
      });
      // Recovery must work for a locked account: finishing a reset lets the user in right away.
      await throttle.clear(user.email);
      // A reset ends EVERY session of the account.
      await revokeAllSessions(db, { id: user.id, role: user.role }, now());
      await audit.record({
        organizationId: user.organizationId,
        actorUserId: user.id,
        action: 'AUTH_PASSWORD_RESET_COMPLETED',
        entityType: 'User',
        entityId: user.id,
        ...client,
      });
    },
  };
}
