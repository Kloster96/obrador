import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser } from '../support/auth-helpers.js';
import { buildTestApp, refreshWith, signIn } from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';
import { describeDevice } from '../../src/users/device-label.js';
import { hashToken } from '../../src/auth/tokens.js';

const db = getTestPrisma();
const HOURS = 60 * 60 * 1000;
const CHROME_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

describe('device label', () => {
  it('summarizes the user agent and tolerates missing ones', () => {
    expect(describeDevice(CHROME_MAC)).toBe('Chrome en macOS');
    expect(describeDevice('Mozilla/5.0 (Windows NT 10.0) Gecko/20100101 Firefox/127.0')).toBe(
      'Firefox en Windows',
    );
    expect(describeDevice(null)).toBe('Dispositivo desconocido');
    expect(describeDevice('curl/8')).toBe('Dispositivo desconocido');
  });
});

describe('own sessions', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('lists only active sessions of the caller with a current flag and no secrets', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana', role: 'VIEWER' });
    const other = await createTestUser(db, { label: 'bea', role: 'VIEWER' });
    await signIn(app, other);

    const first = await request(app)
      .post('/api/auth/login')
      .set('User-Agent', CHROME_MAC)
      .send({ email: user.email, password: user.password });
    const second = await signIn(app, user);
    // A third, revoked session must not be listed.
    const third = await signIn(app, user);
    await request(app)
      .post('/api/auth/logout')
      .set('X-Requested-With', 'obrador')
      .set('Cookie', `refresh_token=${third.refreshToken}`);

    const res = await request(app).get('/api/sessions').set(second.auth);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    const current = res.body.data.filter((s: { current: boolean }) => s.current);
    expect(current).toHaveLength(1);
    expect(res.body.data.map((s: { device: string }) => s.device)).toContain('Chrome en macOS');
    for (const s of res.body.data) {
      expect(Object.keys(s).sort()).toEqual([
        'createdAt',
        'current',
        'device',
        'id',
        'ip',
        'lastUsedAt',
      ]);
    }
    expect(JSON.stringify(res.body)).not.toMatch(/tokenHash|userAgent|refresh/i);
    void first;
  });

  it('does not list expired families nor ADMIN/HSE sessions idle for more than 8 h', async () => {
    const app = buildTestApp();
    const admin = await createTestUser(db, { label: 'ana', role: 'ADMIN' });
    const current = await signIn(app, admin);
    const idle = await signIn(app, admin);
    const expired = await signIn(app, admin);
    const familyOf = async (raw: string) =>
      (await db.refreshToken.findFirstOrThrow({ where: { tokenHash: hashToken(raw) } })).familyId;
    await db.refreshToken.updateMany({
      where: { familyId: await familyOf(idle.refreshToken) },
      data: { lastUsedAt: new Date(Date.now() - 9 * HOURS) },
    });
    await db.refreshToken.updateMany({
      where: { familyId: await familyOf(expired.refreshToken) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    const res = await request(app).get('/api/sessions').set(current.auth);
    expect(res.status).toBe(200);
    expect(res.body.data.map((s: { id: string }) => s.id)).toEqual([
      await familyOf(current.refreshToken),
    ]);
    // The idle session really is dead: it cannot refresh any more.
    expect((await refreshWith(app, idle.refreshToken)).status).toBe(401);
  });

  it('keeps listing SUPERVISOR/VIEWER sessions idle for more than 8 h (30-day sessions)', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana', role: 'SUPERVISOR' });
    const current = await signIn(app, user);
    const quiet = await signIn(app, user);
    await db.refreshToken.updateMany({
      where: { tokenHash: hashToken(quiet.refreshToken) },
      data: { lastUsedAt: new Date(Date.now() - 9 * HOURS) },
    });
    const res = await request(app).get('/api/sessions').set(current.auth);
    expect(res.body.data).toHaveLength(2);
  });

  it('requires authentication', async () => {
    expect((await request(buildTestApp()).get('/api/sessions')).status).toBe(401);
  });

  it('revokes an own session, which can no longer refresh', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana', role: 'SUPERVISOR' });
    const a = await signIn(app, user);
    const b = await signIn(app, user);
    const list = await request(app).get('/api/sessions').set(a.auth);
    const other = list.body.data.find((s: { current: boolean }) => !s.current);

    const del = await request(app).delete(`/api/sessions/${other.id}`).set(a.auth);
    expect(del.status).toBe(204);
    expect((await refreshWith(app, b.refreshToken)).status).toBe(401);
    expect((await refreshWith(app, a.refreshToken)).status).toBe(200);

    const audit = await db.auditLog.findFirstOrThrow({
      where: { action: 'AUTH_SESSIONS_REVOKED' },
    });
    expect(audit.actorUserId).toBe(user.id);
    const again = await request(app).delete(`/api/sessions/${other.id}`).set(a.auth);
    expect(again.status).toBe(404);
    // The repeated revocation is not audited again.
    expect(await db.auditLog.count({ where: { action: 'AUTH_SESSIONS_REVOKED' } })).toBe(1);
  });

  it('answers 404 and writes no audit row for an expired or idle session (not listed either)', async () => {
    const app = buildTestApp();
    const admin = await createTestUser(db, { label: 'ana', role: 'ADMIN' });
    const current = await signIn(app, admin);
    const expired = await signIn(app, admin);
    const idle = await signIn(app, admin);
    const familyOf = async (raw: string) =>
      (await db.refreshToken.findFirstOrThrow({ where: { tokenHash: hashToken(raw) } })).familyId;
    const expiredFamily = await familyOf(expired.refreshToken);
    const idleFamily = await familyOf(idle.refreshToken);
    await db.refreshToken.updateMany({
      where: { familyId: expiredFamily },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await db.refreshToken.updateMany({
      where: { familyId: idleFamily },
      data: { lastUsedAt: new Date(Date.now() - 9 * HOURS) },
    });

    for (const family of [expiredFamily, idleFamily]) {
      const res = await request(app).delete(`/api/sessions/${family}`).set(current.auth);
      expect(res.status, family).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    expect(await db.auditLog.count({ where: { action: 'AUTH_SESSIONS_REVOKED' } })).toBe(0);
  });

  it('IDOR: cannot revoke a session of another user or another organization (404)', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana', role: 'VIEWER' });
    const sameOrg = await createTestUser(db, {
      label: 'sam',
      role: 'VIEWER',
      organizationId: user.organizationId,
    });
    const otherOrg = await createTestUser(db, { label: 'oli', role: 'VIEWER' });
    const me = await signIn(app, user);
    await signIn(app, sameOrg);
    await signIn(app, otherOrg);

    for (const victim of [sameOrg, otherOrg]) {
      const family = await db.refreshToken.findFirstOrThrow({ where: { userId: victim.id } });
      const res = await request(app).delete(`/api/sessions/${family.familyId}`).set(me.auth);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(await db.refreshToken.count({ where: { userId: victim.id, revokedAt: null } })).toBe(
        1,
      );
    }
  });

  it('rejects a malformed id', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    const me = await signIn(app, user);
    expect((await request(app).delete('/api/sessions/not-a-uuid').set(me.auth)).status).toBe(400);
  });
});
