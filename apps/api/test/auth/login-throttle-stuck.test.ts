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

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);
const client = { ip: '127.0.0.1', userAgent: 'vitest' };
const WRONG = 'wrong password here';
const EMAIL = 'stuck@example.test';

describe('failed login registers the attempt before auditing it', () => {
  it('a throwing audit on the 5th failure still locks the account and keeps the normal answers', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    // Records, for every audit write, whether the throttle row was already locked at that moment,
    // then fails. Auditing before registering (the old order) shows up as an unlocked row on the
    // 5th attempt; the swallowed error alone could not tell the two orders apart.
    let attempt = 0;
    const seen: { attempt: number; action: string; locked: boolean }[] = [];
    const audit: AuditService = {
      async record(event) {
        const row = await db.loginThrottle.findFirst();
        seen.push({ attempt, action: event.action, locked: row?.lockedUntil != null });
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
      attempt = i + 1;
      await expect(service.login(user.email, WRONG, client)).rejects.toMatchObject({
        status: 401,
        code: 'INVALID_CREDENTIALS',
      });
    }
    const fifth = seen.filter((call) => call.attempt === MAX_FAILED_ATTEMPTS);
    expect(fifth.map((call) => call.action).sort()).toEqual([
      'AUTH_ACCOUNT_LOCKED',
      'AUTH_LOGIN_FAILURE',
    ]);
    for (const call of fifth) expect(call.locked, call.action).toBe(true);
    for (const call of seen.filter((c) => c.attempt < MAX_FAILED_ATTEMPTS)) {
      expect(call.locked, `attempt ${call.attempt}`).toBe(false); // the check can tell them apart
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
