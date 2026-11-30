import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createAuditService } from '../../src/audit/audit-service.js';
import { createAuthService } from '../../src/auth/auth-service.js';
import { createLoginThrottle } from '../../src/auth/login-throttle.js';
import { withSessionLock } from '../../src/auth/session-lock.js';
import { scopedPrisma } from '../../src/db/scoped-prisma.js';
import { createTestUser, testHasher } from '../support/auth-helpers.js';
import {
  CSRF,
  JWT_SECRET,
  LOGIN_THROTTLE_SECRET,
  buildTestEnv,
  refreshWith,
  cookieValue,
  signIn,
  tokenSentTo,
} from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

/**
 * Refresh rotation and every session revocation are serialized per user (auth/session-lock.ts).
 * These tests pause a rotation between claiming the old token and inserting its successor, fire a
 * revocation in that window, and check that no live token survives. No sleeps decide the order:
 * the paused rotation is released either when the revocation has finished (no serialization) or
 * when Postgres reports a backend waiting on a row lock (serialization in place).
 */

const db = getTestPrisma();
const client = { ip: '127.0.0.1', userAgent: 'vitest' };
const NEW_PASSWORD = 'a brand new passphrase 42';

const liveTokensOf = (userId: string) =>
  db.refreshToken.count({ where: { userId, revokedAt: null } });

/** An auth service whose rotation stops right after claiming the old token until released. */
function pausedRotationService() {
  let signalClaimed!: () => void;
  const claimed = new Promise<void>((resolve) => (signalClaimed = resolve));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const service = createAuthService({
    prisma: db,
    scopeFor: (organizationId) => scopedPrisma(db, organizationId),
    audit: createAuditService(db),
    hasher: testHasher,
    throttle: createLoginThrottle({ prisma: db, secret: LOGIN_THROTTLE_SECRET }),
    jwtAccessSecret: JWT_SECRET,
    afterRotationClaim: async () => {
      signalClaimed();
      await released;
    },
  });
  return { service, claimed, release };
}

/** Resolves once some backend of the test database waits on a lock (or when stopped). */
async function lockWaitObserved(stop: { done: boolean }): Promise<void> {
  for (;;) {
    if (stop.done) return;
    const [row] = await db.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if ((row?.waiting ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10)); // poll interval, not an ordering guess
  }
}

/** Runs `revoke` while a rotation of `rawToken` is paused between claim and insert. */
async function revokeDuringRotation(rawToken: string, revoke: () => PromiseLike<unknown>) {
  const { service, claimed, release } = pausedRotationService();
  const rotation = service.refresh(rawToken, client);
  await claimed;

  const revocation = Promise.resolve(revoke());
  const stop = { done: false };
  await Promise.race([revocation, lockWaitObserved(stop)]);
  stop.done = true;
  release();

  const [rotated, revoked] = await Promise.allSettled([rotation, revocation]);
  return { rotated, revoked };
}

async function setup() {
  const { app, mailer } = buildTestEnv();
  const admin = await createTestUser(db, { label: 'admin', role: 'ADMIN' });
  const user = await createTestUser(db, {
    label: 'ana',
    role: 'SUPERVISOR',
    organizationId: admin.organizationId,
  });
  const session = await signIn(app, user);
  const familyId = (await db.refreshToken.findFirstOrThrow({ where: { userId: user.id } }))
    .familyId;
  return { app, mailer, admin, user, session, familyId };
}

const responseStatus = (settled: PromiseSettledResult<unknown>) =>
  settled.status === 'fulfilled' ? (settled.value as { status: number }).status : undefined;

describe('rotation vs revocation: a revocation landing mid-rotation leaves no live token', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('logout', async () => {
    const { app, user, session } = await setup();
    const { revoked } = await revokeDuringRotation(session.refreshToken, () =>
      request(app)
        .post('/api/auth/logout')
        .set(CSRF)
        .set('Cookie', `refresh_token=${session.refreshToken}`),
    );
    expect(responseStatus(revoked)).toBe(204);
    expect(await liveTokensOf(user.id)).toBe(0);
  });

  it('change-password', async () => {
    const { app, user, session } = await setup();
    const { revoked } = await revokeDuringRotation(session.refreshToken, () =>
      request(app)
        .post('/api/auth/change-password')
        .set(session.auth)
        .send({ currentPassword: user.password, newPassword: NEW_PASSWORD }),
    );
    expect(responseStatus(revoked)).toBe(204);
    expect(await liveTokensOf(user.id)).toBe(0);
  });

  it('reset-password', async () => {
    const { app, mailer, user, session } = await setup();
    const forgot = await request(app).post('/api/auth/forgot-password').send({ email: user.email });
    expect(forgot.status).toBe(200);
    const token = tokenSentTo(mailer, user.email);

    const { revoked } = await revokeDuringRotation(session.refreshToken, () =>
      request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD }),
    );
    expect(responseStatus(revoked)).toBe(204);
    expect(await liveTokensOf(user.id)).toBe(0);
  });

  it('admin revoke-sessions', async () => {
    const { app, admin, user, session } = await setup();
    const adminSession = await signIn(app, admin);
    const { revoked } = await revokeDuringRotation(session.refreshToken, () =>
      request(app).post(`/api/users/${user.id}/revoke-sessions`).set(adminSession.auth),
    );
    expect(responseStatus(revoked)).toBe(200);
    expect(await liveTokensOf(user.id)).toBe(0);
  });

  it('admin deactivation', async () => {
    const { app, admin, user, session } = await setup();
    const adminSession = await signIn(app, admin);
    const { revoked } = await revokeDuringRotation(session.refreshToken, () =>
      request(app).post(`/api/users/${user.id}/deactivate`).set(adminSession.auth),
    );
    expect(responseStatus(revoked)).toBe(200);
    expect(await liveTokensOf(user.id)).toBe(0);
  });

  it('own session revoke (DELETE /api/sessions/:id)', async () => {
    const { app, user, session, familyId } = await setup();
    const { revoked } = await revokeDuringRotation(session.refreshToken, () =>
      request(app).delete(`/api/sessions/${familyId}`).set(session.auth),
    );
    expect(responseStatus(revoked)).toBe(204);
    expect(await liveTokensOf(user.id)).toBe(0);
  });

  it('reuse detection (family kill) while the legitimate holder is rotating', async () => {
    const { app, user, session } = await setup();
    const rotation = await refreshWith(app, session.refreshToken);
    expect(rotation.status).toBe(200);
    const current = cookieValue(rotation, 'refresh_token') as string;
    // The stolen copy (the first token) comes back well outside the 30 s grace period.
    await db.refreshToken.updateMany({
      where: { replacedById: { not: null } },
      data: { revokedAt: new Date(Date.now() - 60_000) },
    });

    const { revoked } = await revokeDuringRotation(current, () =>
      refreshWith(app, session.refreshToken),
    );
    expect(responseStatus(revoked)).toBe(401);
    expect(await liveTokensOf(user.id)).toBe(0);
    const actions = (await db.auditLog.findMany()).map((row) => row.action);
    expect(actions).toContain('AUTH_REFRESH_REUSE_DETECTED');
  });
});

describe('rotation vs revocation: a rotation arriving after a revocation creates no live token', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('after logout', async () => {
    const { app, user, session } = await setup();
    const logout = await request(app)
      .post('/api/auth/logout')
      .set(CSRF)
      .set('Cookie', `refresh_token=${session.refreshToken}`);
    expect(logout.status).toBe(204);

    const late = await refreshWith(app, session.refreshToken);
    expect(late.status).toBe(401);
    expect(await liveTokensOf(user.id)).toBe(0);
  });

  it('after change-password', async () => {
    const { app, user, session } = await setup();
    const change = await request(app)
      .post('/api/auth/change-password')
      .set(session.auth)
      .send({ currentPassword: user.password, newPassword: NEW_PASSWORD });
    expect(change.status).toBe(204);

    const late = await refreshWith(app, session.refreshToken);
    expect(late.status).toBe(401);
    expect(await liveTokensOf(user.id)).toBe(0);
  });
});

describe('session lock', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  /** True when the user row can be locked right now (nobody else holds it). */
  const rowIsFree = async (userId: string): Promise<boolean> => {
    try {
      await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE NOWAIT`;
      });
      return true;
    } catch {
      return false;
    }
  };

  it('locks only the given user row of its own organization (isolation)', async () => {
    const a = await createTestUser(db, { label: 'org-a' });
    const b = await createTestUser(db, { label: 'org-b' });

    const seen = await withSessionLock(scopedPrisma(db, a.organizationId), b.id, async () => ({
      ownFree: await rowIsFree(a.id),
      otherFree: await rowIsFree(b.id),
    }));
    expect(seen).toEqual({ ownFree: true, otherFree: true }); // b is in another org: untouched

    const own = await withSessionLock(scopedPrisma(db, a.organizationId), a.id, async () => ({
      ownFree: await rowIsFree(a.id),
      otherFree: await rowIsFree(b.id),
    }));
    expect(own).toEqual({ ownFree: false, otherFree: true });
  });

  it('is the only interactive transaction on the scoped client in src', () => {
    const srcDir = fileURLToPath(new URL('../../src', import.meta.url));
    const list = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) return entry.name === 'generated' ? [] : list(full);
        return entry.name.endsWith('.ts') ? [full] : [];
      });
    // Unscoped transactions are already confined by the unscoped-client allowlist.
    const allowed = new Set([
      'auth/session-lock.ts',
      'accounts/last-admin-guard.ts',
      'scripts/create-admin.ts',
    ]);
    const offenders = list(srcDir)
      .map((file) => relative(srcDir, file))
      .filter((file) => !allowed.has(file))
      .filter((file) => /\.\$transaction\s*\(/.test(readFileSync(join(srcDir, file), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
