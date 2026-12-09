import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuditService, type AuditService } from '../../src/audit/audit-service.js';
import { createAuthService } from '../../src/auth/auth-service.js';
import { createLoginThrottle } from '../../src/auth/login-throttle.js';
import { withSessionLock } from '../../src/auth/session-lock.js';
import { scopedPrisma } from '../../src/db/scoped-prisma.js';
import { AppError } from '../../src/http/errors.js';
import { createTestUser, testHasher } from '../support/auth-helpers.js';
import { JWT_SECRET, LOGIN_THROTTLE_SECRET } from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

/**
 * Jobs deferred until after the session-lock transaction commits (audit writes) are best-effort:
 * a failing job is logged and swallowed, it never changes the outcome of what already committed.
 */

const db = getTestPrisma();

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);
const client = { ip: '127.0.0.1', userAgent: 'vitest' };
const NEW_PASSWORD = 'a brand new passphrase 42';

const liveTokensOf = (userId: string) =>
  db.refreshToken.count({ where: { userId, revokedAt: null } });

/** Real audit service that can be switched to fail on every write. */
function switchableAudit() {
  const real = createAuditService(db);
  const state = { failing: false };
  const audit: AuditService = {
    async record(event) {
      if (state.failing) throw new Error('audit store unavailable');
      return real.record(event);
    },
  };
  return { audit, state };
}

function serviceWith(audit: AuditService) {
  const logger = { error: vi.fn(), warn: vi.fn() };
  const service = createAuthService({
    prisma: db,
    scopeFor: (organizationId) => scopedPrisma(db, organizationId),
    audit,
    hasher: testHasher,
    throttle: createLoginThrottle({ prisma: db, secret: LOGIN_THROTTLE_SECRET }),
    jwtAccessSecret: JWT_SECRET,
    logger,
    // These tests are not about the purge: a no-op keeps it from touching the shared database.
    cleanup: { runIfDue: async () => undefined },
  });
  return { service, logger };
}

describe('withSessionLock deferred jobs', () => {
  it('a failing job does not change the result and the remaining jobs still run', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    const onDeferredError = vi.fn();
    const ran: string[] = [];
    const result = await withSessionLock(
      scopedPrisma(db, user.organizationId),
      user.id,
      async (_tx, defer) => {
        defer(async () => {
          throw new Error('boom');
        });
        defer(async () => {
          ran.push('second');
        });
        return 'committed';
      },
      new Date(),
      onDeferredError,
    );
    expect(result).toBe('committed');
    expect(ran).toEqual(['second']);
    expect(onDeferredError).toHaveBeenCalledTimes(1);
  });

  it('a failing job does not replace the AppError of the committed work', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    const outcome = withSessionLock(
      scopedPrisma(db, user.organizationId),
      user.id,
      async (_tx, defer) => {
        defer(async () => {
          throw new Error('boom');
        });
        throw new AppError(401, 'INVALID_TOKEN', 'nope');
      },
      new Date(),
      () => undefined,
    );
    await expect(outcome).rejects.toMatchObject({ status: 401, code: 'INVALID_TOKEN' });
  });
});

describe('a failing audit after commit never changes the outcome', () => {
  async function rotatedSession() {
    const user = await createTestUser(db, { label: 'ana', role: 'SUPERVISOR' });
    const { audit, state } = switchableAudit();
    const { service, logger } = serviceWith(audit);
    const session = await service.login(user.email, user.password, client);
    const rotated = await service.refresh(session.refreshToken, client);
    return { user, service, logger, state, first: session.refreshToken, rotated };
  }

  it('grace claim: still 200 with an access token; a retry follows the normal rules', async () => {
    const { user, service, logger, state, first } = await rotatedSession();
    state.failing = true;

    const grace = await service.refresh(first, client);
    expect(grace.accessToken).toEqual(expect.any(String));
    expect(grace.refreshToken).toBeNull();
    const row = await db.refreshToken.findFirstOrThrow({ where: { replacedById: { not: null } } });
    expect(row.graceUsedAt).not.toBeNull();
    expect(logger.error).toHaveBeenCalled();
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(first);

    // Second use of the grace: reuse detection, as always (family revoked, 401).
    await expect(service.refresh(first, client)).rejects.toMatchObject({
      status: 401,
      code: 'INVALID_TOKEN',
    });
    expect(await liveTokensOf(user.id)).toBe(0);
  });

  it('reuse detection: still 401 and the family stays revoked', async () => {
    const { user, service, state, first } = await rotatedSession();
    await db.refreshToken.updateMany({
      where: { replacedById: { not: null } },
      data: { revokedAt: new Date(Date.now() - 60_000) },
    });
    state.failing = true;

    await expect(service.refresh(first, client)).rejects.toMatchObject({
      status: 401,
      code: 'INVALID_TOKEN',
    });
    expect(await liveTokensOf(user.id)).toBe(0);
  });

  it('rotation, logout and change-password still succeed', async () => {
    const { user, service, state, rotated } = await rotatedSession();
    state.failing = true;

    const next = await service.refresh(rotated.refreshToken as string, client);
    expect(next.refreshToken).toEqual(expect.any(String));

    await expect(service.logout(next.refreshToken as string, client)).resolves.toBeUndefined();
    expect(await liveTokensOf(user.id)).toBe(0);

    state.failing = false;
    const again = await service.login(user.email, user.password, client);
    expect(again.refreshToken).toEqual(expect.any(String));
    state.failing = true;
    await expect(
      service.changePassword({
        db: scopedPrisma(db, user.organizationId),
        user: again.user,
        currentPassword: user.password,
        newPassword: NEW_PASSWORD,
        client,
      }),
    ).resolves.toBeUndefined();
    expect(await liveTokensOf(user.id)).toBe(0);
  });
});
