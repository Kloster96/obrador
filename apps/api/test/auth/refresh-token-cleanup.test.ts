import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  EXPIRED_RETENTION_MS,
  REVOKED_RETENTION_MS,
  createRefreshTokenCleanup,
} from '../../src/auth/refresh-token-cleanup.js';
import { createAuditService } from '../../src/audit/audit-service.js';
import { createAuthService } from '../../src/auth/auth-service.js';
import { createLoginThrottle } from '../../src/auth/login-throttle.js';
import { scopedPrisma } from '../../src/db/scoped-prisma.js';
import { createTestUser, testHasher } from '../support/auth-helpers.js';
import { JWT_SECRET, LOGIN_THROTTLE_SECRET } from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const T0 = new Date('2026-06-01T12:00:00Z');
const client = { ip: '127.0.0.1', userAgent: 'vitest' };

describe('refresh token cleanup', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  /** One refresh token row, `ago` ms before T0 for each timestamp (negative = in the future). */
  async function token(
    user: { id: string; organizationId: string },
    label: string,
    times: { revokedAgo?: number; expiresIn: number },
  ) {
    return db.refreshToken.create({
      data: {
        organizationId: user.organizationId,
        userId: user.id,
        familyId: randomUUID(),
        tokenHash: `${label}-${randomUUID()}`,
        expiresAt: new Date(T0.getTime() + times.expiresIn),
        revokedAt:
          times.revokedAgo === undefined ? null : new Date(T0.getTime() - times.revokedAgo),
        replacedById: times.revokedAgo === undefined ? null : randomUUID(),
      },
    });
  }

  it('purges long-revoked and long-expired rows and keeps everything reuse detection still needs', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    const gone = [
      await token(user, 'revoked-31d', { revokedAgo: 31 * DAY, expiresIn: 60 * DAY }),
      await token(user, 'expired-2d', { expiresIn: -2 * DAY }),
    ];
    const kept = [
      await token(user, 'live', { expiresIn: 20 * DAY }),
      await token(user, 'rotated-now', { revokedAgo: 5 * 1000, expiresIn: 30 * DAY }), // grace
      await token(user, 'rotated-yesterday', { revokedAgo: DAY, expiresIn: 29 * DAY }), // reuse
      await token(user, 'revoked-29d', { revokedAgo: 29 * DAY, expiresIn: 5 * DAY }),
      await token(user, 'expired-12h', { expiresIn: -12 * HOUR }),
    ];

    const cleanup = createRefreshTokenCleanup({ prisma: db, now: () => T0 });
    await cleanup.runIfDue();

    const remaining = new Set((await db.refreshToken.findMany()).map((r) => r.id));
    for (const row of gone) expect(remaining.has(row.id), row.tokenHash).toBe(false);
    for (const row of kept) expect(remaining.has(row.id), row.tokenHash).toBe(true);
  });

  it('runs at most once per interval per process (injected clock)', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    let at = T0;
    const cleanup = createRefreshTokenCleanup({ prisma: db, now: () => at });

    await token(user, 'first', { expiresIn: -2 * DAY });
    await cleanup.runIfDue();
    expect(await db.refreshToken.count()).toBe(0);

    await token(user, 'second', { expiresIn: -2 * DAY });
    at = new Date(T0.getTime() + 30 * 60 * 1000); // 30 min later: not due yet
    await cleanup.runIfDue();
    expect(await db.refreshToken.count()).toBe(1);

    at = new Date(T0.getTime() + 61 * 60 * 1000); // more than one hour later: due again
    await cleanup.runIfDue();
    expect(await db.refreshToken.count()).toBe(0);
  });

  it('exposes the retention windows used by the docs', () => {
    expect(REVOKED_RETENTION_MS).toBe(30 * DAY);
    expect(EXPIRED_RETENTION_MS).toBe(DAY);
  });

  it('piggybacks on a successful refresh, after the rotation, without ever failing it', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    await token(user, 'ancient', { revokedAgo: 40 * DAY, expiresIn: 60 * DAY });
    const service = createAuthService({
      prisma: db,
      scopeFor: (organizationId) => scopedPrisma(db, organizationId),
      audit: createAuditService(db),
      hasher: testHasher,
      throttle: createLoginThrottle({ prisma: db, secret: LOGIN_THROTTLE_SECRET }),
      jwtAccessSecret: JWT_SECRET,
    });
    const session = await service.login(user.email, user.password, client);

    const refreshed = await service.refresh(session.refreshToken, client);

    expect(refreshed.refreshToken).not.toBeNull();
    const rows = await db.refreshToken.findMany({
      where: { tokenHash: { startsWith: 'ancient' } },
    });
    expect(rows).toHaveLength(0);
    // The rotated pair of the real session is still there.
    expect(await db.refreshToken.count({ where: { userId: user.id } })).toBe(2);
  });
});
