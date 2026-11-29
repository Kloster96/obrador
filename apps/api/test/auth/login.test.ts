import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { LOCKOUT_MINUTES } from '../../src/auth/lockout.js';
import { createTestUser } from '../support/auth-helpers.js';
import { buildTestApp, cookieValue, loginAs } from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

describe('POST /api/auth/login', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('logs in: access token in the body, refresh token only in the cookie', async () => {
    const user = await createTestUser(db, { label: 'ana', role: 'HSE' });
    const res = await loginAs(buildTestApp(), user);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      expiresIn: 900,
      user: { id: user.id, email: user.email, role: 'HSE', organizationId: user.organizationId },
    });
    expect(Object.keys(res.body).sort()).toEqual(['accessToken', 'expiresIn', 'user']);
    const claims = jwt.decode(res.body.accessToken) as Record<string, string>;
    expect(claims).toMatchObject({ sub: user.id, org: user.organizationId, role: 'HSE' });

    const refreshToken = cookieValue(res, 'refresh_token');
    expect(refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(res.body)).not.toContain(refreshToken as string);
    expect(res.headers['cache-control']).toContain('no-store');
  });

  it('stores only the hash of the refresh token and updates lastLoginAt', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    const res = await loginAs(buildTestApp(), user);
    const raw = cookieValue(res, 'refresh_token') as string;

    const rows = await db.refreshToken.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tokenHash).not.toBe(raw);
    expect(rows[0]?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]?.familyId).toBe((jwt.decode(res.body.accessToken) as { sid: string }).sid);
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: user.id } })).lastLoginAt,
    ).not.toBeNull();
  });

  it('normalizes the email (case and spaces)', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    const res = await request(buildTestApp())
      .post('/api/auth/login')
      .send({ email: `  ${user.email.toUpperCase()} `, password: user.password });
    expect(res.status).toBe(200);
  });

  it('answers identically for unknown email, wrong password, deactivated and not-yet-activated users', async () => {
    const app = buildTestApp();
    const active = await createTestUser(db, { label: 'active' });
    const inactive = await createTestUser(db, { label: 'inactive', isActive: false });
    const invited = await createTestUser(db, { label: 'invited', password: null });

    const attempts = await Promise.all([
      request(app)
        .post('/api/auth/login')
        .send({ email: 'ghost@example.test', password: 'whatever password' }),
      loginAs(app, active, 'wrong password here'),
      loginAs(app, inactive),
      loginAs(app, invited, 'any password'),
    ]);

    for (const res of attempts) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
      expect(res.body.error.message).toBe('Credenciales inválidas');
      expect(cookieValue(res, 'refresh_token')).toBeUndefined();
    }
    const shape = attempts.map((res) => ({ ...res.body.error, requestId: 'x' }));
    for (const entry of shape) expect(entry).toEqual(shape[0]);
  });

  it('audits failures, with a null organization for unknown emails', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    await request(app)
      .post('/api/auth/login')
      .set('User-Agent', 'vitest-agent')
      .send({ email: 'ghost@example.test', password: 'whatever password' });
    await loginAs(app, user, 'wrong password here');

    const rows = await db.auditLog.findMany({ orderBy: { createdAt: 'asc' } });
    expect(rows.map((r) => [r.action, r.organizationId, r.entityId])).toEqual([
      ['AUTH_LOGIN_FAILURE', null, 'unknown'],
      ['AUTH_LOGIN_FAILURE', user.organizationId, user.id],
    ]);
    expect(rows[0]?.after).toMatchObject({ userAgent: 'vitest-agent', reason: 'unknown_email' });
    expect(JSON.stringify(rows)).not.toContain('wrong password here');
  });

  it('audits a successful login', async () => {
    const user = await createTestUser(db, { label: 'ana' });
    await loginAs(buildTestApp(), user);
    const [row] = await db.auditLog.findMany();
    expect(row).toMatchObject({
      action: 'AUTH_LOGIN_SUCCESS',
      organizationId: user.organizationId,
      actorUserId: user.id,
    });
  });

  it('rejects unknown fields and malformed input with a validation error', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    for (const body of [
      { email: user.email, password: user.password, role: 'ADMIN' },
      { email: 'not-an-email', password: 'x' },
      { email: user.email },
      { email: user.email, password: '' },
    ]) {
      const res = await request(app).post('/api/auth/login').send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  describe('lockout', () => {
    it('locks after 5 consecutive failures, even for the right password', async () => {
      const app = buildTestApp();
      const user = await createTestUser(db, { label: 'ana' });
      for (let i = 0; i < 5; i++) {
        expect((await loginAs(app, user, 'wrong password here')).status).toBe(401);
      }

      const locked = await loginAs(app, user); // correct password
      expect(locked.status).toBe(423);
      expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');

      const row = await db.user.findUniqueOrThrow({ where: { id: user.id } });
      const minutes = ((row.lockedUntil?.getTime() ?? 0) - Date.now()) / 60_000;
      expect(minutes).toBeGreaterThan(LOCKOUT_MINUTES - 1);
      expect(minutes).toBeLessThanOrEqual(LOCKOUT_MINUTES);

      const actions = (await db.auditLog.findMany({ orderBy: { createdAt: 'asc' } })).map(
        (r) => r.action,
      );
      expect(actions.filter((a) => a === 'AUTH_ACCOUNT_LOCKED')).toHaveLength(1);
    });

    it('does not lock after 4 failures and resets the counter on success', async () => {
      const app = buildTestApp();
      const user = await createTestUser(db, { label: 'ana' });
      for (let i = 0; i < 4; i++) await loginAs(app, user, 'wrong password here');
      expect((await loginAs(app, user)).status).toBe(200);
      expect(
        (await db.user.findUniqueOrThrow({ where: { id: user.id } })).failedLoginAttempts,
      ).toBe(0);

      // The counter restarted: 4 more failures still do not lock.
      for (let i = 0; i < 4; i++) await loginAs(app, user, 'wrong password here');
      expect((await loginAs(app, user)).status).toBe(200);
    });

    it('unlocks once the lock window has passed', async () => {
      const app = buildTestApp();
      const user = await createTestUser(db, { label: 'ana' });
      for (let i = 0; i < 5; i++) await loginAs(app, user, 'wrong password here');
      expect((await loginAs(app, user)).status).toBe(423);

      await db.user.update({
        where: { id: user.id },
        data: { lockedUntil: new Date(Date.now() - 1000) },
      });
      expect((await loginAs(app, user)).status).toBe(200);
      const row = await db.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(row).toMatchObject({ lockedUntil: null, failedLoginAttempts: 0 });
    });

    it('gives a fresh set of 5 attempts after the lock expires', async () => {
      const app = buildTestApp();
      const user = await createTestUser(db, { label: 'ana' });
      for (let i = 0; i < 5; i++) await loginAs(app, user, 'wrong password here');
      await db.user.update({
        where: { id: user.id },
        data: { lockedUntil: new Date(Date.now() - 1000) },
      });
      expect((await loginAs(app, user, 'wrong password here')).status).toBe(401); // not 423
    });
  });
});
