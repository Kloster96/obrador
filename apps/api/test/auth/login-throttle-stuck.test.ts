import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../../src/audit/audit-service.js';
import { createAuthService } from '../../src/auth/auth-service.js';
import { createLoginThrottle, throttleKey } from '../../src/auth/login-throttle.js';
import { MAX_FAILED_ATTEMPTS } from '../../src/auth/lockout.js';
import { scopedPrisma } from '../../src/db/scoped-prisma.js';
import { createTestUser, testHasher } from '../support/auth-helpers.js';
import { JWT_SECRET, LOGIN_THROTTLE_SECRET } from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();
const client = { ip: '127.0.0.1', userAgent: 'vitest' };
const WRONG = 'wrong password here';
const EMAIL = 'stuck@example.test';

describe('failed login registers the attempt before auditing it', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('a throwing audit on the 5th failure still locks the account and keeps the normal answers', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    const audit: AuditService = {
      async record() {
        throw new Error('audit store unavailable');
      },
    };
    const logger = { error: vi.fn(), warn: vi.fn() };
    const service = createAuthService({
      prisma: db,
      scopeFor: (organizationId) => scopedPrisma(db, organizationId),
      audit,
      hasher: testHasher,
      throttle: createLoginThrottle({ prisma: db, secret: LOGIN_THROTTLE_SECRET }),
      jwtAccessSecret: JWT_SECRET,
      logger,
    });

    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) {
      await expect(service.login(user.email, WRONG, client)).rejects.toMatchObject({
        status: 401,
        code: 'INVALID_CREDENTIALS',
      });
    }
    const row = await db.loginThrottle.findFirstOrThrow();
    expect(row.lockedUntil).not.toBeNull();
    expect(row.lockedUntil!.getTime()).toBeGreaterThan(Date.now());

    await expect(service.login(user.email, user.password, client)).rejects.toMatchObject({
      status: 423,
      code: 'ACCOUNT_LOCKED',
    });
    expect(logger.error).toHaveBeenCalled();
    const logged = JSON.stringify(logger.error.mock.calls);
    expect(logged).not.toContain(user.email);
    expect(logged).not.toContain(WRONG);
  });
});

describe('login throttle stuck-slot reset is derived from REQUEST_TIMEOUT_MS', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  const T = new Date('2030-01-01T12:00:00.000Z');
  const ageRow = (seconds: number) =>
    db.loginThrottle.update({
      where: { keyHash: throttleKey(LOGIN_THROTTLE_SECRET, EMAIL) },
      data: { updatedAt: new Date(T.getTime() - seconds * 1000) },
    });

  it('does not reset a row at 5 attempts without lock until twice the request timeout has passed', async () => {
    const throttle = createLoginThrottle({
      prisma: db,
      secret: LOGIN_THROTTLE_SECRET,
      requestTimeoutMs: 120_000,
      now: () => T,
    });
    const keyHash = throttleKey(LOGIN_THROTTLE_SECRET, EMAIL);
    await db.loginThrottle.create({ data: { keyHash, failedAttempts: MAX_FAILED_ATTEMPTS } });

    await ageRow(61); // an in-flight attempt can still be alive: threshold is 240 s
    expect(await throttle.reserveAttempt(EMAIL)).toEqual({ allowed: false });
    expect((await db.loginThrottle.findUniqueOrThrow({ where: { keyHash } })).failedAttempts).toBe(
      MAX_FAILED_ATTEMPTS,
    );

    await ageRow(241); // beyond 2 * 120 s: the slot was abandoned
    expect(await throttle.reserveAttempt(EMAIL)).toEqual({ allowed: true, attempt: 1 });
  });
});
