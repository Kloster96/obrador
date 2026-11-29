import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { throttleKey } from '../../src/auth/login-throttle.js';
import { hashToken } from '../../src/auth/tokens.js';
import { createTestUser, TEST_PASSWORD } from '../support/auth-helpers.js';
import {
  LOGIN_THROTTLE_SECRET,
  TEST_WEB_BASE_URL,
  buildTestEnv,
  loginAs,
  refreshWith,
  signIn,
  tokenSentTo,
} from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();
const NEW_PASSWORD = 'a brand new passphrase 42';

describe('POST /api/auth/forgot-password', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  const forgot = (app: ReturnType<typeof buildTestEnv>['app'], email: string) =>
    request(app).post('/api/auth/forgot-password').send({ email });

  it('answers identically for an existing and an unknown email', async () => {
    const { app, mailer } = buildTestEnv();
    const user = await createTestUser(db, { label: 'carla' });

    const known = await forgot(app, user.email);
    const unknown = await forgot(app, 'nadie@example.test');
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(known.status);
    expect(unknown.body).toEqual(known.body);
    expect(
      Object.keys(unknown.headers)
        .filter((h) => h !== 'x-request-id' && h !== 'date')
        .sort(),
    ).toEqual(
      Object.keys(known.headers)
        .filter((h) => h !== 'x-request-id' && h !== 'date')
        .sort(),
    );
    expect(mailer.sent).toHaveLength(1);
  });

  it('emails a 30 minute single-use token (hash stored) and audits without the token', async () => {
    const { app, mailer } = buildTestEnv();
    const user = await createTestUser(db, { label: 'carla' });
    await forgot(app, user.email);

    expect(mailer.last()?.text).toContain(`${TEST_WEB_BASE_URL}/restablecer-contrasena?token=`);
    const token = tokenSentTo(mailer, user.email);
    const stored = await db.userToken.findFirstOrThrow({ where: { userId: user.id } });
    expect(stored.type).toBe('PASSWORD_RESET');
    expect(stored.tokenHash).toBe(hashToken(token));
    const minutes = (stored.expiresAt.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(29.5);
    expect(minutes).toBeLessThanOrEqual(30);

    const audit = await db.auditLog.findFirstOrThrow({
      where: { action: 'AUTH_PASSWORD_RESET_REQUESTED' },
    });
    expect(audit.entityId).toBe(user.id);
    expect(JSON.stringify(audit)).not.toContain(token);
  });

  it('sends nothing for inactive users or users without a password', async () => {
    const { app, mailer } = buildTestEnv();
    const inactive = await createTestUser(db, { label: 'inactive', isActive: false });
    const pending = await createTestUser(db, { label: 'pending', password: null });
    expect((await forgot(app, inactive.email)).status).toBe(200);
    expect((await forgot(app, pending.email)).status).toBe(200);
    expect(mailer.sent).toHaveLength(0);
    expect(await db.userToken.count()).toBe(0);
  });

  it('invalidates previous unused reset tokens of the user', async () => {
    const { app, mailer } = buildTestEnv();
    const user = await createTestUser(db, { label: 'carla' });
    await forgot(app, user.email);
    const first = tokenSentTo(mailer, user.email);
    await forgot(app, user.email);
    const second = tokenSentTo(mailer, user.email);
    expect(second).not.toBe(first);

    const old = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: first, password: NEW_PASSWORD });
    expect(old.body.error.code).toBe('INVALID_OR_EXPIRED_TOKEN');
    const fresh = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: second, password: NEW_PASSWORD });
    expect(fresh.status).toBe(204);
  });

  it('does not fail (or leak) when the mail transport is down', async () => {
    const { app, mailer } = buildTestEnv();
    const user = await createTestUser(db, { label: 'carla' });
    mailer.send = async () => {
      throw new Error('smtp down');
    };
    expect((await forgot(app, user.email)).status).toBe(200);
  });

  it('is rate limited and rejects extra fields', async () => {
    const limited = buildTestEnv({
      rateLimits: { forgotPassword: { windowMs: 60_000, limit: 2 } },
    });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await forgot(limited.app, 'a@example.test')).status);
    expect(statuses).toEqual([200, 200, 429]);

    const extra = await request(buildTestEnv().app)
      .post('/api/auth/forgot-password')
      .send({ email: 'a@example.test', role: 'ADMIN' });
    expect(extra.status).toBe(400);
  });
});

describe('POST /api/auth/reset-password', () => {
  beforeEach(resetDatabase);

  async function requested() {
    const ctx = buildTestEnv();
    const user = await createTestUser(db, { label: 'carla', role: 'SUPERVISOR' });
    await request(ctx.app).post('/api/auth/forgot-password').send({ email: user.email });
    return { ...ctx, user, token: tokenSentTo(ctx.mailer, user.email) };
  }

  it('sets the password, revokes ALL sessions, resets lockout and audits', async () => {
    const { app, user, token } = await requested();
    const s1 = await signIn(app, user);
    await signIn(app, user);
    await db.loginThrottle.create({
      data: {
        keyHash: throttleKey(LOGIN_THROTTLE_SECRET, user.email),
        failedAttempts: 4,
        lockedUntil: new Date(Date.now() + 600_000),
      },
    });

    const res = await request(app)
      .post('/api/auth/reset-password')
      .send({ token, password: NEW_PASSWORD });
    expect(res.status).toBe(204);

    expect(await db.refreshToken.count({ where: { userId: user.id, revokedAt: null } })).toBe(0);
    expect((await refreshWith(app, s1.refreshToken)).status).toBe(401);
    expect(await db.loginThrottle.count()).toBe(0);
    expect((await loginAs(app, user, TEST_PASSWORD)).status).toBe(401);
    expect((await loginAs(app, user, NEW_PASSWORD)).status).toBe(200);

    const audit = await db.auditLog.findFirstOrThrow({
      where: { action: 'AUTH_PASSWORD_RESET_COMPLETED' },
    });
    expect(audit.entityId).toBe(user.id);
    expect(JSON.stringify(audit)).not.toContain(token);
    expect(JSON.stringify(audit)).not.toContain(NEW_PASSWORD);
  });

  it('is single use and rejects expired or unknown tokens with the same generic 400', async () => {
    const { app, token } = await requested();
    expect(
      (await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD }))
        .status,
    ).toBe(204);
    const reused = await request(app)
      .post('/api/auth/reset-password')
      .send({ token, password: 'yet another phrase 77' });
    expect(reused.status).toBe(400);
    expect(reused.body.error.code).toBe('INVALID_OR_EXPIRED_TOKEN');

    const unknown = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: 'z'.repeat(43), password: NEW_PASSWORD });
    expect(unknown.body.error).toMatchObject({
      code: reused.body.error.code,
      message: reused.body.error.message,
    });
  });

  it('rejects an expired token', async () => {
    const { app, token } = await requested();
    await db.userToken.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    const res = await request(app)
      .post('/api/auth/reset-password')
      .send({ token, password: NEW_PASSWORD });
    expect(res.body.error.code).toBe('INVALID_OR_EXPIRED_TOKEN');
  });

  it('applies the password policy without burning the token, and refuses a deactivated user', async () => {
    const { app, user, token } = await requested();
    const weak = await request(app)
      .post('/api/auth/reset-password')
      .send({ token, password: 'short' });
    expect(weak.body.error.code).toBe('VALIDATION_ERROR');
    await db.user.update({ where: { id: user.id }, data: { isActive: false } });
    const inactive = await request(app)
      .post('/api/auth/reset-password')
      .send({ token, password: NEW_PASSWORD });
    expect(inactive.body.error.code).toBe('INVALID_OR_EXPIRED_TOKEN');
  });

  it('cannot use an invitation token', async () => {
    const { app, token } = await requested();
    await db.userToken.updateMany({ data: { type: 'INVITE' } });
    const res = await request(app)
      .post('/api/auth/reset-password')
      .send({ token, password: NEW_PASSWORD });
    expect(res.body.error.code).toBe('INVALID_OR_EXPIRED_TOKEN');
  });

  it('only one of two concurrent redemptions wins', async () => {
    const { app, token } = await requested();
    const results = await Promise.all([
      request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD }),
      request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([204, 400]);
  });
});

describe('POST /api/users/:id/recovery-link (admin)', () => {
  beforeEach(resetDatabase);

  it('returns the link once, single use, audited with the actor, and not retrievable later', async () => {
    const { app } = buildTestEnv();
    const admin = await createTestUser(db, { label: 'admin' });
    const target = await createTestUser(db, {
      label: 'tomas',
      role: 'VIEWER',
      organizationId: admin.organizationId,
    });
    const { auth } = await signIn(app, admin);
    const targetSession = await signIn(app, target);

    const res = await request(app).post(`/api/users/${target.id}/recovery-link`).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.link).toMatch(
      new RegExp(`^${TEST_WEB_BASE_URL}/restablecer-contrasena\\?token=[A-Za-z0-9_-]{43}$`),
    );
    expect(res.body.expiresAt).toBeTruthy();
    const token = new URL(res.body.link).searchParams.get('token')!;

    const stored = await db.userToken.findFirstOrThrow({ where: { userId: target.id } });
    expect(stored.tokenHash).toBe(hashToken(token));
    expect(stored.createdById).toBe(admin.id);
    expect(JSON.stringify(stored)).not.toContain(token);

    const audit = await db.auditLog.findFirstOrThrow({
      where: { action: 'AUTH_PASSWORD_RESET_REQUESTED' },
    });
    expect(audit.actorUserId).toBe(admin.id);
    expect(audit.entityId).toBe(target.id);
    expect(JSON.stringify(audit)).not.toContain(token);

    // Nothing in the user listing/detail exposes it.
    const detail = await request(app).get(`/api/users/${target.id}`).set(auth);
    expect(JSON.stringify(detail.body)).not.toContain(token);

    const redeem = await request(app)
      .post('/api/auth/reset-password')
      .send({ token, password: NEW_PASSWORD });
    expect(redeem.status).toBe(204);
    expect(
      (await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD }))
        .status,
    ).toBe(400);
    expect((await refreshWith(app, targetSession.refreshToken)).status).toBe(401);
  });

  it('is 404 for a user of another organization and 409 for a deactivated user', async () => {
    const { app } = buildTestEnv();
    const admin = await createTestUser(db, { label: 'admin' });
    const foreign = await createTestUser(db, { label: 'foreign' });
    const inactive = await createTestUser(db, {
      label: 'gone',
      isActive: false,
      organizationId: admin.organizationId,
    });
    const { auth } = await signIn(app, admin);

    expect(
      (await request(app).post(`/api/users/${foreign.id}/recovery-link`).set(auth)).status,
    ).toBe(404);
    expect(
      (await request(app).post(`/api/users/${inactive.id}/recovery-link`).set(auth)).status,
    ).toBe(409);
    expect(await db.userToken.count()).toBe(0);
  });
});

describe('POST /api/auth/reset-password rate limit', () => {
  beforeEach(resetDatabase);

  it('answers 429 with the uniform error shape once the limit is exceeded', async () => {
    const { app } = buildTestEnv({
      rateLimits: { resetPassword: { windowMs: 60_000, limit: 2 } },
    });
    const attempt = () =>
      request(app)
        .post('/api/auth/reset-password')
        .send({ token: 'not-a-real-token', password: 'a brand new passphrase 42' });

    expect((await attempt()).status).toBe(400);
    expect((await attempt()).status).toBe(400);
    const limited = await attempt();
    expect(limited.status).toBe(429);
    expect(limited.body.error).toMatchObject({ code: 'RATE_LIMITED' });
    expect(typeof limited.body.error.message).toBe('string');
    expect(typeof limited.body.error.requestId).toBe('string');
  });
});
