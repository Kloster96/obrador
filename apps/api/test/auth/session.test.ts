import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { hashToken } from '../../src/auth/tokens.js';
import { createTestUser } from '../support/auth-helpers.js';
import {
  CSRF,
  JWT_SECRET,
  bearer,
  buildTestApp,
  cookieLine,
  cookieValue,
  loginAs,
  refreshWith,
} from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();
const HOURS = 60 * 60 * 1000;
const DAYS = 24 * HOURS;

/** Pretends every rotation happened long enough ago to be outside the refresh grace period. */
const ageRotations = () =>
  db.refreshToken.updateMany({
    where: { replacedById: { not: null } },
    data: { revokedAt: new Date(Date.now() - 31_000) },
  });

async function loginRefreshToken(app: ReturnType<typeof buildTestApp>, user: { email: string }) {
  const res = await loginAs(app, user);
  expect(res.status).toBe(200);
  return { res, refreshToken: cookieValue(res, 'refresh_token') as string };
}

describe('refresh token rotation', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('issues a new access token and rotates the refresh token', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    const { res: loginRes, refreshToken } = await loginRefreshToken(app, user);

    const res = await refreshWith(app, refreshToken);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['accessToken', 'expiresIn']);
    const next = cookieValue(res, 'refresh_token') as string;
    expect(next).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(next).not.toBe(refreshToken);
    expect(JSON.stringify(res.body)).not.toContain(next);

    // Same session (family), new access token claims.
    const before = jwt.decode(loginRes.body.accessToken) as { sid: string };
    const after = jwt.decode(res.body.accessToken) as { sid: string; sub: string };
    expect(after.sid).toBe(before.sid);
    expect(after.sub).toBe(user.id);

    const old = await db.refreshToken.findUniqueOrThrow({
      where: { tokenHash: hashToken(refreshToken) },
    });
    const fresh = await db.refreshToken.findUniqueOrThrow({
      where: { tokenHash: hashToken(next) },
    });
    expect(old.revokedAt).not.toBeNull();
    expect(old.replacedById).toBe(fresh.id);
    expect(fresh.revokedAt).toBeNull();
    expect(fresh.familyId).toBe(old.familyId);
  });

  it('keeps working along a chain of rotations', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    let { refreshToken } = await loginRefreshToken(app, user);
    for (let i = 0; i < 3; i++) {
      const res = await refreshWith(app, refreshToken);
      expect(res.status).toBe(200);
      refreshToken = cookieValue(res, 'refresh_token') as string;
    }
  });

  it('revokes the whole family when a rotated token is reused, and audits it', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    const { refreshToken: stolen } = await loginRefreshToken(app, user);
    const rotated = await refreshWith(app, stolen);
    const legitimate = cookieValue(rotated, 'refresh_token') as string;
    await ageRotations(); // outside the 30 s grace period: a replay is reuse

    const replay = await refreshWith(app, stolen); // the attacker presents the old token
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('INVALID_TOKEN');

    // The legitimate token of the same family is dead too.
    expect((await refreshWith(app, legitimate)).status).toBe(401);
    const rows = await db.refreshToken.findMany();
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.revokedAt !== null)).toBe(true);

    const reuse = await db.auditLog.findMany({ where: { action: 'AUTH_REFRESH_REUSE_DETECTED' } });
    expect(reuse).toHaveLength(1);
    expect(reuse[0]).toMatchObject({ organizationId: user.organizationId, actorUserId: user.id });
  });

  it('does not touch other sessions of the same user when one family is compromised', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    const { refreshToken: phone } = await loginRefreshToken(app, user);
    const { refreshToken: laptop } = await loginRefreshToken(app, user);
    const rotated = await refreshWith(app, phone);
    await ageRotations();
    await refreshWith(app, phone); // reuse on the phone family
    void rotated;
    expect((await refreshWith(app, laptop)).status).toBe(200);
  });

  it('rejects a missing, unknown or malformed cookie and clears it', async () => {
    const app = buildTestApp();
    const missing = await request(app).post('/api/auth/refresh').set(CSRF);
    expect(missing.status).toBe(401);
    const unknown = await refreshWith(app, 'A'.repeat(43));
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.code).toBe('INVALID_TOKEN');
    expect(cookieLine(unknown, 'refresh_token')).toMatch(/refresh_token=;/);
  });

  it('requires the CSRF header and does not consume the token without it', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    const { refreshToken } = await loginRefreshToken(app, user);

    for (const headers of [{}, { 'X-Requested-With': 'XMLHttpRequest' }]) {
      const res = await request(app)
        .post('/api/auth/refresh')
        .set(headers)
        .set('Cookie', `refresh_token=${refreshToken}`);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('CSRF_REJECTED');
    }
    expect((await refreshWith(app, refreshToken)).status).toBe(200);
  });

  it('rejects an expired refresh token', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    const { refreshToken } = await loginRefreshToken(app, user);
    await db.refreshToken.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await refreshWith(app, refreshToken)).status).toBe(401);
  });

  it('refuses ADMIN and HSE sessions idle for more than 8 hours and revokes them', async () => {
    const app = buildTestApp();
    for (const role of ['ADMIN', 'HSE'] as const) {
      const user = await createTestUser(db, { label: role, role });
      const { refreshToken } = await loginRefreshToken(app, user);
      await db.refreshToken.updateMany({
        where: { userId: user.id },
        data: { lastUsedAt: new Date(Date.now() - 9 * HOURS) },
      });

      const res = await refreshWith(app, refreshToken);
      expect(res.status, role).toBe(401);
      expect(res.body.error.message).toMatch(/inactividad/);
      const row = await db.refreshToken.findFirstOrThrow({ where: { userId: user.id } });
      expect(row.revokedAt).not.toBeNull();
    }
  });

  it('accepts ADMIN and HSE sessions idle for less than 8 hours', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana', role: 'ADMIN' });
    const { refreshToken } = await loginRefreshToken(app, user);
    await db.refreshToken.updateMany({ data: { lastUsedAt: new Date(Date.now() - 7 * HOURS) } });
    expect((await refreshWith(app, refreshToken)).status).toBe(200);
  });

  it('keeps SUPERVISOR and VIEWER sessions valid after long idle periods (up to 30 days)', async () => {
    const app = buildTestApp();
    for (const role of ['SUPERVISOR', 'VIEWER'] as const) {
      const user = await createTestUser(db, { label: role, role });
      const { refreshToken } = await loginRefreshToken(app, user);
      await db.refreshToken.updateMany({
        where: { userId: user.id },
        data: { lastUsedAt: new Date(Date.now() - 20 * DAYS) },
      });
      expect((await refreshWith(app, refreshToken)).status, role).toBe(200);
    }
  });

  it('does not let a deactivated user refresh or call /me', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    const { res: loginRes, refreshToken } = await loginRefreshToken(app, user);
    await db.user.update({ where: { id: user.id }, data: { isActive: false } });

    expect((await refreshWith(app, refreshToken)).status).toBe(401);
    const me = await request(app).get('/api/auth/me').set(bearer(loginRes.body.accessToken));
    expect(me.status).toBe(401);
    expect((await db.refreshToken.findMany()).every((r) => r.revokedAt !== null)).toBe(true);
  });

  it('never lets a refresh token act inside another organization', async () => {
    const app = buildTestApp();
    const a = await createTestUser(db, { label: 'alice' });
    const b = await createTestUser(db, { label: 'bob' });
    const { refreshToken } = await loginRefreshToken(app, a);

    const res = await refreshWith(app, refreshToken);
    const claims = jwt.decode(res.body.accessToken) as { org: string; sub: string };
    expect(claims).toMatchObject({ org: a.organizationId, sub: a.id });
    expect(claims.org).not.toBe(b.organizationId);

    // A token minted for A's user but claiming B's organization finds no user in B.
    const forged = jwt.sign(
      { sub: a.id, org: b.organizationId, role: 'ADMIN', sid: claims.sub },
      JWT_SECRET,
      { algorithm: 'HS256', expiresIn: 60 },
    );
    expect((await request(app).get('/api/auth/me').set(bearer(forged))).status).toBe(401);
  });
});

describe('refresh cookie attributes', () => {
  beforeEach(resetDatabase);

  it('is httpOnly, SameSite=Strict, scoped to /api/auth, 30 days, not Secure outside production', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    const res = await loginAs(buildTestApp({ nodeEnv: 'development' }), user);
    const line = cookieLine(res, 'refresh_token') as string;
    expect(line).toContain('HttpOnly');
    expect(line).toContain('SameSite=Strict');
    expect(line).toContain('Path=/api/auth');
    expect(line).toContain(`Max-Age=${30 * 24 * 60 * 60}`);
    expect(line).not.toContain('Secure');
  });

  it('is Secure in production, on login and on refresh', async () => {
    const app = buildTestApp({ nodeEnv: 'production' });
    const user = await createTestUser(db, { label: 'ana' });
    const login = await loginAs(app, user);
    expect(cookieLine(login, 'refresh_token')).toContain('Secure');
    const refreshed = await refreshWith(app, cookieValue(login, 'refresh_token') as string);
    expect(cookieLine(refreshed, 'refresh_token')).toContain('Secure');
    expect(cookieLine(refreshed, 'refresh_token')).toContain('HttpOnly');
  });
});

describe('POST /api/auth/logout', () => {
  beforeEach(resetDatabase);

  it('revokes the session, clears the cookie and audits', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    const { refreshToken } = await loginRefreshToken(app, user);

    const res = await request(app)
      .post('/api/auth/logout')
      .set(CSRF)
      .set('Cookie', `refresh_token=${refreshToken}`);
    expect(res.status).toBe(204);
    const cleared = cookieLine(res, 'refresh_token') as string;
    expect(cleared).toMatch(/^refresh_token=;/);
    expect(cleared).toContain('Path=/api/auth');
    expect(cleared).toContain('HttpOnly');

    const rows = await db.refreshToken.findMany();
    expect(rows.every((r) => r.revokedAt !== null)).toBe(true);
    const refreshed = await refreshWith(app, refreshToken);
    expect(refreshed.status).toBe(401);

    const actions = (await db.auditLog.findMany()).map((r) => r.action);
    expect(actions).toContain('AUTH_LOGOUT');
    // A logged-out token is not a stolen rotated token: no false reuse alarm.
    expect(actions).not.toContain('AUTH_REFRESH_REUSE_DETECTED');
  });

  it('revokes every token of the family', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    const { refreshToken } = await loginRefreshToken(app, user);
    const rotated = cookieValue(await refreshWith(app, refreshToken), 'refresh_token') as string;
    await request(app).post('/api/auth/logout').set(CSRF).set('Cookie', `refresh_token=${rotated}`);
    expect((await db.refreshToken.findMany()).every((r) => r.revokedAt !== null)).toBe(true);
  });

  it('requires the CSRF header and leaves the session alone without it', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    const { refreshToken } = await loginRefreshToken(app, user);
    const res = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', `refresh_token=${refreshToken}`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CSRF_REJECTED');
    expect((await refreshWith(app, refreshToken)).status).toBe(200);
  });

  it('is idempotent without a cookie', async () => {
    const res = await request(buildTestApp()).post('/api/auth/logout').set(CSRF);
    expect(res.status).toBe(204);
  });
});
