import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAccountService } from '../../src/accounts/account-service.js';
import { createLastAdminGuard } from '../../src/accounts/last-admin-guard.js';
import { issueUserToken } from '../../src/accounts/user-tokens.js';
import { createAuditService, type AuditService } from '../../src/audit/audit-service.js';
import { reportBestEffortFailure } from '../../src/audit/best-effort.js';
import { createLoginThrottle, throttleKey } from '../../src/auth/login-throttle.js';
import { scopedPrisma } from '../../src/db/scoped-prisma.js';
import { createFakeMailer } from '../../src/mail/fake-mailer.js';
import { createSessionService } from '../../src/users/session-service.js';
import { createUserAdminService } from '../../src/users/user-admin-service.js';
import { LOGIN_THROTTLE_SECRET } from '../support/api.js';
import { createTestUser, testHasher, type TestUser } from '../support/auth-helpers.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

/**
 * Audit writes that happen AFTER the change is persisted are best-effort: a failing audit store
 * is logged (error name/code only) and never changes the operation's result.
 */

const db = getTestPrisma();
const client = { ip: '127.0.0.1', userAgent: 'vitest' };
const SECRET_IN_ERROR = 'sensitive-detail-must-not-be-logged';

function failingAudit() {
  const real = createAuditService(db);
  const state = { failing: false, attempts: 0 };
  const audit: AuditService = {
    async record(event) {
      if (!state.failing) return real.record(event);
      state.attempts++;
      throw new Error(`audit store unavailable ${SECRET_IN_ERROR}`);
    },
  };
  return { audit, state };
}

function spyLogger() {
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  return { logger, asPino: logger as unknown as Logger };
}

const scopeFor = (organizationId: string) => scopedPrisma(db, organizationId);

function build() {
  const { audit, state } = failingAudit();
  const { logger, asPino } = spyLogger();
  const mailer = createFakeMailer();
  const throttle = createLoginThrottle({ prisma: db, secret: LOGIN_THROTTLE_SECRET });
  const accounts = createAccountService({
    prisma: db,
    scopeFor,
    audit,
    hasher: testHasher,
    throttle,
    mailer,
    webBaseUrl: 'http://web.test',
    logger: asPino,
  });
  const admin = createUserAdminService({
    audit,
    throttle,
    lastAdminGuard: createLastAdminGuard(db),
    mailer,
    webBaseUrl: 'http://web.test',
    logger: asPino,
  });
  const sessions = createSessionService({ audit, logger: asPino });
  return { state, logger, mailer, accounts, admin, sessions };
}

const ctxOf = (actor: TestUser) => ({
  db: scopeFor(actor.organizationId),
  actor: {
    id: actor.id,
    organizationId: actor.organizationId,
    email: actor.email,
    firstName: 'Admin',
    lastName: 'Tester',
    role: actor.role,
  },
  client,
});

const liveSession = (user: TestUser) => {
  const familyId = randomUUID();
  return db.refreshToken
    .create({
      data: {
        organizationId: user.organizationId,
        userId: user.id,
        familyId,
        tokenHash: randomUUID(),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    })
    .then(() => familyId);
};

function expectLoggedWithoutSecrets(logger: ReturnType<typeof spyLogger>['logger']) {
  expect(logger.error).toHaveBeenCalled();
  const logged = JSON.stringify(logger.error.mock.calls);
  expect(logged).not.toContain(SECRET_IN_ERROR);
  expect(logged).toContain('Error'); // the error name
}

describe('a failing audit store after commit never changes the result', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  describe('accounts', () => {
    it('acceptInvite resolves, the password is set and the token is used', async () => {
      const { state, logger, accounts } = build();
      const user = await createTestUser(db, { label: 'pending', password: null });
      const { raw } = await issueUserToken(scopeFor(user.organizationId), {
        organizationId: user.organizationId,
        userId: user.id,
        type: 'INVITE',
        now: new Date(),
      });
      state.failing = true;

      await expect(
        accounts.acceptInvite(raw, 'a long and unusual passphrase 91', client),
      ).resolves.toBeUndefined();
      expect(state.attempts).toBe(1);
      expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash).not.toBe(
        null,
      );
      expect((await db.userToken.findFirstOrThrow()).usedAt).not.toBeNull();
      expectLoggedWithoutSecrets(logger);
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain(raw);
    });

    it('forgotPassword resolves, issues the token and still sends the email', async () => {
      const { state, logger, accounts, mailer } = build();
      const user = await createTestUser(db, { label: 'ana' });
      state.failing = true;

      await expect(accounts.forgotPassword(user.email, client)).resolves.toBeUndefined();
      expect(state.attempts).toBe(1);
      expect(await db.userToken.count({ where: { type: 'PASSWORD_RESET' } })).toBe(1);
      await vi.waitFor(() => expect(mailer.sent).toHaveLength(1));
      expectLoggedWithoutSecrets(logger);
    });

    it('resetPassword resolves, changes the password and revokes the sessions', async () => {
      const { state, logger, accounts } = build();
      const user = await createTestUser(db, { label: 'ana' });
      await liveSession(user);
      const { raw } = await issueUserToken(scopeFor(user.organizationId), {
        organizationId: user.organizationId,
        userId: user.id,
        type: 'PASSWORD_RESET',
        now: new Date(),
      });
      const before = (await db.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash;
      state.failing = true;

      await expect(
        accounts.resetPassword(raw, 'another long unusual passphrase 17', client),
      ).resolves.toBeUndefined();
      expect(state.attempts).toBe(1);
      expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash).not.toBe(
        before,
      );
      expect(await db.refreshToken.count({ where: { revokedAt: null } })).toBe(0);
      expectLoggedWithoutSecrets(logger);
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain(raw);
    });
  });

  describe('user administration', () => {
    it('create returns the user and the invitation flag; the user and invite token exist', async () => {
      const { state, logger, admin, mailer } = build();
      const actor = await createTestUser(db, { label: 'boss' });
      state.failing = true;

      const result = await admin.create(ctxOf(actor), {
        email: 'new.hire@example.test',
        firstName: 'New',
        lastName: 'Hire',
        role: 'SUPERVISOR',
      });
      expect(result.invitationEmailSent).toBe(true);
      expect(result.user.email).toBe('new.hire@example.test');
      expect(mailer.sent).toHaveLength(1);
      expect(await db.userToken.count({ where: { type: 'INVITE' } })).toBe(1);
      expectLoggedWithoutSecrets(logger);
    });

    it('create on an existing email still answers the uniform 409, not a 500', async () => {
      const { state, logger, admin } = build();
      const actor = await createTestUser(db, { label: 'boss' });
      state.failing = true;

      await expect(
        admin.create(ctxOf(actor), {
          email: actor.email,
          firstName: 'Dup',
          lastName: 'Licate',
          role: 'VIEWER',
        }),
      ).rejects.toMatchObject({
        status: 409,
        code: 'CONFLICT',
        message: 'No pudimos crear el usuario con esos datos.',
      });
      expect(state.attempts).toBe(1);
      expectLoggedWithoutSecrets(logger);
    });

    it('update (role change and names) returns the updated user and persists both', async () => {
      const { state, logger, admin } = build();
      const actor = await createTestUser(db, { label: 'boss' });
      const target = await createTestUser(db, {
        label: 'second',
        organizationId: actor.organizationId,
      });
      state.failing = true;

      const dto = await admin.update(ctxOf(actor), target.id, {
        role: 'HSE',
        firstName: 'Renamed',
      });
      expect(dto).toMatchObject({ role: 'HSE', firstName: 'Renamed' });
      expect(state.attempts).toBe(2); // role changed + user updated
      expect(await db.user.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({
        role: 'HSE',
        firstName: 'Renamed',
      });
      expectLoggedWithoutSecrets(logger);
    });

    it('deactivate returns the user, deactivates it and revokes its sessions', async () => {
      const { state, logger, admin } = build();
      const actor = await createTestUser(db, { label: 'boss' });
      const target = await createTestUser(db, {
        label: 'worker',
        role: 'SUPERVISOR',
        organizationId: actor.organizationId,
      });
      await liveSession(target);
      state.failing = true;

      const dto = await admin.deactivate(ctxOf(actor), target.id);
      expect(dto.isActive).toBe(false);
      expect(state.attempts).toBe(1);
      expect((await db.user.findUniqueOrThrow({ where: { id: target.id } })).isActive).toBe(false);
      expect(await db.refreshToken.count({ where: { revokedAt: null } })).toBe(0);
      expectLoggedWithoutSecrets(logger);
    });

    it('activate returns the user and clears the login lock', async () => {
      const { state, logger, admin } = build();
      const actor = await createTestUser(db, { label: 'boss' });
      const target = await createTestUser(db, {
        label: 'off',
        isActive: false,
        organizationId: actor.organizationId,
      });
      await db.loginThrottle.create({
        data: { keyHash: throttleKey(LOGIN_THROTTLE_SECRET, target.email), failedAttempts: 3 },
      });
      state.failing = true;

      const dto = await admin.activate(ctxOf(actor), target.id);
      expect(dto.isActive).toBe(true);
      expect(state.attempts).toBe(1);
      expect(await db.loginThrottle.count()).toBe(0);
      expectLoggedWithoutSecrets(logger);
    });

    it('recoveryLink returns the link once and the token exists', async () => {
      const { state, logger, admin } = build();
      const actor = await createTestUser(db, { label: 'boss' });
      const target = await createTestUser(db, {
        label: 'worker',
        organizationId: actor.organizationId,
      });
      state.failing = true;

      const result = await admin.recoveryLink(ctxOf(actor), target.id);
      expect(result.link).toContain('http://web.test');
      expect(state.attempts).toBe(1);
      expect(await db.userToken.count({ where: { type: 'PASSWORD_RESET' } })).toBe(1);
      expectLoggedWithoutSecrets(logger);
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain(result.link);
    });

    it('revokeSessions returns the count and the sessions are revoked', async () => {
      const { state, logger, admin } = build();
      const actor = await createTestUser(db, { label: 'boss' });
      const target = await createTestUser(db, {
        label: 'worker',
        role: 'SUPERVISOR',
        organizationId: actor.organizationId,
      });
      await liveSession(target);
      state.failing = true;

      await expect(admin.revokeSessions(ctxOf(actor), target.id)).resolves.toEqual({ revoked: 1 });
      expect(state.attempts).toBe(1);
      expect(await db.refreshToken.count({ where: { revokedAt: null } })).toBe(0);
      expectLoggedWithoutSecrets(logger);
    });

    it('unlock resolves and the lock row is gone', async () => {
      const { state, logger, admin } = build();
      const actor = await createTestUser(db, { label: 'boss' });
      const target = await createTestUser(db, {
        label: 'locked',
        organizationId: actor.organizationId,
      });
      await db.loginThrottle.create({
        data: {
          keyHash: throttleKey(LOGIN_THROTTLE_SECRET, target.email),
          failedAttempts: 0,
          lockedUntil: new Date(Date.now() + 600_000),
        },
      });
      state.failing = true;

      await expect(admin.unlock(ctxOf(actor), target.id)).resolves.toBeUndefined();
      expect(state.attempts).toBe(1);
      expect(await db.loginThrottle.count()).toBe(0);
      expectLoggedWithoutSecrets(logger);
    });
  });

  describe('own sessions', () => {
    it('revoke resolves and the session is revoked; an unknown session is still a 404', async () => {
      const { state, logger, sessions } = build();
      const user = await createTestUser(db, { label: 'ana', role: 'SUPERVISOR' });
      const familyId = await liveSession(user);
      state.failing = true;
      const ctx = {
        db: scopeFor(user.organizationId),
        user: {
          id: user.id,
          organizationId: user.organizationId,
          email: user.email,
          firstName: 'Ana',
          lastName: 'Tester',
          role: user.role,
        },
        currentSessionId: randomUUID(),
        client,
      };

      await expect(sessions.revoke(ctx, familyId)).resolves.toBeUndefined();
      expect(state.attempts).toBe(1);
      expect(await db.refreshToken.count({ where: { revokedAt: null } })).toBe(0);
      expectLoggedWithoutSecrets(logger);

      await expect(sessions.revoke(ctx, randomUUID())).rejects.toMatchObject({
        status: 404,
        code: 'NOT_FOUND',
      });
    });
  });
});

describe('reportBestEffortFailure', () => {
  const failure = Object.assign(new Error('detail ' + SECRET_IN_ERROR), { code: 'P1001' });

  it('defaults to the post-commit wording', () => {
    const { logger } = spyLogger();
    reportBestEffortFailure(logger, failure);
    expect(logger.error).toHaveBeenCalledWith(
      { errName: 'Error', errCode: 'P1001' },
      'Best-effort job failed after the change was committed',
    );
  });

  it('logs the caller message instead, still without the error message', () => {
    const { logger } = spyLogger();
    reportBestEffortFailure(logger, failure, 'Refresh token purge failed');
    expect(logger.error).toHaveBeenCalledWith(
      { errName: 'Error', errCode: 'P1001' },
      'Refresh token purge failed',
    );
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(SECRET_IN_ERROR);
  });
});
