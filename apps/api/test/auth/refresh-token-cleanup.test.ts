import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EXPIRED_RETENTION_MS,
  MAX_BATCHES_PER_RUN,
  PURGE_BATCH_SIZE,
  REVOKED_RETENTION_MS,
  createRefreshTokenCleanup,
  type RefreshTokenCleanup,
} from '../../src/auth/refresh-token-cleanup.js';
import { createAuditService } from '../../src/audit/audit-service.js';
import { createAuthService } from '../../src/auth/auth-service.js';
import { createLoginThrottle } from '../../src/auth/login-throttle.js';
import type { PrismaClient } from '../../src/db/client.js';
import { scopedPrisma } from '../../src/db/scoped-prisma.js';
import { createTestUser, testHasher } from '../support/auth-helpers.js';
import {
  JWT_SECRET,
  LOGIN_THROTTLE_SECRET,
  buildTestApp,
  refreshWith,
  signIn,
} from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const T0 = new Date('2026-06-01T12:00:00Z');
const client = { ip: '127.0.0.1', userAgent: 'vitest' };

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
      revokedAt: times.revokedAgo === undefined ? null : new Date(T0.getTime() - times.revokedAgo),
      replacedById: times.revokedAgo === undefined ? null : randomUUID(),
    },
  });
}

describe('refresh token cleanup', () => {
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

  it('keeps deleting batches while they come back full and stops at the first partial one', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    for (let i = 0; i < 5; i += 1) await token(user, `old-${i}`, { expiresIn: -2 * DAY });
    await token(user, 'live', { expiresIn: 20 * DAY });
    // The real client behind a counting wrapper: the run must not query once more after the
    // partial batch (a 4th, empty select would mean the early return is gone).
    const findMany = vi.fn((args: Parameters<typeof db.refreshToken.findMany>[0]) =>
      db.refreshToken.findMany(args),
    );
    const prisma = {
      refreshToken: { findMany, deleteMany: db.refreshToken.deleteMany.bind(db.refreshToken) },
    } as unknown as PrismaClient;
    const cleanup = createRefreshTokenCleanup({ prisma, now: () => T0, batchSize: 2 });

    await cleanup.runIfDue(); // batches of 2, 2 and 1: the partial one ends the run

    expect(await db.refreshToken.count()).toBe(1);
    expect(findMany).toHaveBeenCalledTimes(3);
  });

  it('stops after MAX_BATCHES_PER_RUN full batches; the rest drains in the next runs', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    for (let i = 0; i < 7; i += 1) await token(user, `old-${i}`, { expiresIn: -2 * DAY });
    let at = T0;
    const cleanup = createRefreshTokenCleanup({
      prisma: db,
      now: () => at,
      batchSize: 2,
      maxBatchesPerRun: 2,
    });

    await cleanup.runIfDue();
    expect(await db.refreshToken.count()).toBe(3); // 2 batches of 2 deleted, cap reached
    at = new Date(T0.getTime() + 61 * 60 * 1000);
    await cleanup.runIfDue();
    expect(await db.refreshToken.count()).toBe(0);
  });

  it('never runs twice in parallel, even when the previous run outlives the interval', async () => {
    let finish!: (rows: { id: string }[]) => void;
    const pending = new Promise<{ id: string }[]>((resolve) => (finish = resolve));
    const findMany = vi.fn(() => pending);
    const deleteMany = vi.fn(async () => ({ count: 0 }));
    const stub = { refreshToken: { findMany, deleteMany } } as unknown as PrismaClient;
    let at = T0;
    const cleanup = createRefreshTokenCleanup({ prisma: stub, now: () => at });

    const first = cleanup.runIfDue();
    at = new Date(T0.getTime() + 3 * HOUR); // due again, but the first run is still going
    await cleanup.runIfDue();
    expect(findMany).toHaveBeenCalledTimes(1);

    finish([]);
    await first;
    expect(deleteMany).not.toHaveBeenCalled(); // nothing selected, nothing to delete
  });

  it('exposes the retention windows and the batch size and cap used by the docs', () => {
    expect(REVOKED_RETENTION_MS).toBe(30 * DAY);
    expect(EXPIRED_RETENTION_MS).toBe(DAY);
    expect(PURGE_BATCH_SIZE).toBe(1000);
    expect(MAX_BATCHES_PER_RUN).toBe(20);
  });
});

describe('refresh token cleanup inside the refresh flow', () => {
  function serviceWith(cleanup: RefreshTokenCleanup) {
    const logger = { error: vi.fn(), warn: vi.fn() };
    const service = createAuthService({
      prisma: db,
      scopeFor: (organizationId) => scopedPrisma(db, organizationId),
      audit: createAuditService(db),
      hasher: testHasher,
      throttle: createLoginThrottle({ prisma: db, secret: LOGIN_THROTTLE_SECRET }),
      jwtAccessSecret: JWT_SECRET,
      logger,
      cleanup,
    });
    return { service, logger };
  }

  it('runs after a successful refresh', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    const runIfDue = vi.fn(async () => undefined);
    const { service } = serviceWith({ runIfDue });
    const session = await service.login(user.email, user.password, client);
    expect(runIfDue).not.toHaveBeenCalled();

    const refreshed = await service.refresh(session.refreshToken, client);
    expect(refreshed.refreshToken).toEqual(expect.any(String));
    expect(runIfDue).toHaveBeenCalledTimes(1);
  });

  it('a failing purge does not fail the refresh (new refresh token) and is logged', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    let failed!: () => void;
    const purgeFailed = new Promise<void>((resolve) => (failed = resolve));
    const { service, logger } = serviceWith({
      runIfDue: () => {
        const rejection = Promise.reject(new Error('purge exploded'));
        rejection.catch(() => failed());
        return rejection;
      },
    });
    const session = await service.login(user.email, user.password, client);

    const refreshed = await service.refresh(session.refreshToken, client);
    expect(refreshed.refreshToken).toEqual(expect.any(String));
    expect(refreshed.refreshToken).not.toBe(session.refreshToken);

    await purgeFailed;
    await vi.waitFor(() => expect(logger.error).toHaveBeenCalledTimes(1));
    // Its own message: an operator must tell it apart from a failed post-commit audit write.
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ errName: 'Error' }),
      'Refresh token purge failed',
    );
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(session.refreshToken);
  });

  it('a failing purge with a throwing logger leaves no unhandled rejection', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let failed!: () => void;
      const purgeFailed = new Promise<void>((resolve) => (failed = resolve));
      const logger = {
        error: vi.fn(() => {
          throw new Error('logger exploded');
        }),
        warn: vi.fn(() => {
          throw new Error('logger exploded');
        }),
      };
      const service = createAuthService({
        prisma: db,
        scopeFor: (organizationId) => scopedPrisma(db, organizationId),
        audit: createAuditService(db),
        hasher: testHasher,
        throttle: createLoginThrottle({ prisma: db, secret: LOGIN_THROTTLE_SECRET }),
        jwtAccessSecret: JWT_SECRET,
        logger,
        cleanup: {
          runIfDue: () => {
            const rejection = Promise.reject(new Error('purge exploded'));
            rejection.catch(() => failed());
            return rejection;
          },
        },
      });
      const session = await service.login(user.email, user.password, client);

      const refreshed = await service.refresh(session.refreshToken, client);
      expect(refreshed.refreshToken).toEqual(expect.any(String));
      await purgeFailed;
      await vi.waitFor(() => expect(logger.error).toHaveBeenCalledTimes(1)); // the logger did run
      await new Promise((resolve) => setTimeout(resolve, 50)); // let a stray rejection surface
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('a purge that never finishes does not delay the refresh response', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    let finish!: () => void;
    const never = new Promise<void>((resolve) => (finish = resolve));
    const { service } = serviceWith({ runIfDue: () => never });
    const session = await service.login(user.email, user.password, client);

    const refreshed = await service.refresh(session.refreshToken, client);
    expect(refreshed.refreshToken).toEqual(expect.any(String));
    finish(); // no pending work left behind
  });
});

describe('refresh token cleanup in the shared test app', () => {
  // A long-expired row the real purge would delete on the first refresh of the process.
  async function sessionWithPurgeableRow() {
    const user = await createTestUser(db, { label: 'ana' });
    const stale = await db.refreshToken.create({
      data: {
        organizationId: user.organizationId,
        userId: user.id,
        familyId: randomUUID(),
        tokenHash: `stale-${randomUUID()}`,
        expiresAt: new Date(Date.now() - 2 * DAY), // real clock: the app uses it
      },
    });
    return { user, stale };
  }

  it('does not run the real purge by default (it would race with other tests)', async () => {
    const { user, stale } = await sessionWithPurgeableRow();
    const app = buildTestApp();
    const { refreshToken } = await signIn(app, user);
    expect((await refreshWith(app, refreshToken)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50)); // a started purge would be done
    expect(await db.refreshToken.findUnique({ where: { id: stale.id } })).not.toBeNull();
  });

  it('runs the real purge when a test passes it in', async () => {
    const { user, stale } = await sessionWithPurgeableRow();
    const app = buildTestApp({ cleanup: createRefreshTokenCleanup({ prisma: db }) });
    const { refreshToken } = await signIn(app, user);
    expect((await refreshWith(app, refreshToken)).status).toBe(200);
    await vi.waitFor(async () =>
      expect(await db.refreshToken.findUnique({ where: { id: stale.id } })).toBeNull(),
    );
  });
});
