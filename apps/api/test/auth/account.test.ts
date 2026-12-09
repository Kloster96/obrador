import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { signAccessToken } from '../../src/auth/jwt.js';
import { createTestUser, TEST_PASSWORD } from '../support/auth-helpers.js';
import {
  JWT_SECRET,
  bearer,
  buildTestApp,
  cookieValue,
  loginAs,
  refreshWith,
} from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();
const NEW_PASSWORD = 'a brand new passphrase 42';

describe('GET /api/auth/me', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('returns the caller and never data from another organization', async () => {
    const app = buildTestApp();
    const a = await createTestUser(db, { label: 'alice', role: 'SUPERVISOR' });
    const b = await createTestUser(db, { label: 'bob' });
    const login = await loginAs(app, a);

    const res = await request(app).get('/api/auth/me').set(bearer(login.body.accessToken));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      user: {
        id: a.id,
        organizationId: a.organizationId,
        email: a.email,
        firstName: 'alice',
        lastName: 'Tester',
        role: 'SUPERVISOR',
      },
    });
    expect(JSON.stringify(res.body)).not.toContain(b.email);
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|argon2/);
  });

  it('requires authentication', async () => {
    const res = await request(buildTestApp()).get('/api/auth/me');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  describe('forged or expired access tokens', () => {
    const claimsFor = (user: { id: string; organizationId: string }) => ({
      sub: user.id,
      org: user.organizationId,
      role: 'ADMIN' as const,
      sid: '3f2b6d0e-0000-4000-8000-000000000003',
    });

    it('rejects alg none, a wrong secret, another algorithm and expired tokens', async () => {
      const app = buildTestApp();
      const user = await createTestUser(db, { label: 'ana' });
      const claims = claimsFor(user);
      const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(
        JSON.stringify({ ...claims, iat: Math.floor(Date.now() / 1000), exp: 9999999999 }),
      ).toString('base64url');

      const tokens = {
        'alg none': `${header}.${payload}.`,
        'wrong secret': signAccessToken({ ...claims }, 'z'.repeat(40)),
        HS512: jwt.sign(claims, JWT_SECRET, { algorithm: 'HS512', expiresIn: 60 }),
        expired: signAccessToken({ ...claims }, JWT_SECRET, Date.now() - 16 * 60 * 1000),
      };
      for (const [name, token] of Object.entries(tokens)) {
        const res = await request(app).get('/api/auth/me').set(bearer(token));
        expect(res.status, name).toBe(401);
      }
      // Control: a correctly signed token for the same user works.
      const ok = await request(app)
        .get('/api/auth/me')
        .set(bearer(signAccessToken({ ...claims }, JWT_SECRET)));
      expect(ok.status).toBe(200);
    });
  });
});

describe('POST /api/auth/change-password', () => {
  beforeEach(resetDatabase);

  const changePassword = (
    app: ReturnType<typeof buildTestApp>,
    accessToken: string,
    body: Record<string, unknown>,
  ) => request(app).post('/api/auth/change-password').set(bearer(accessToken)).send(body);

  it('requires authentication', async () => {
    const res = await request(buildTestApp())
      .post('/api/auth/change-password')
      .send({ currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD });
    expect(res.status).toBe(401);
  });

  it('changes the password, revokes ALL refresh tokens and audits', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    const phone = await loginAs(app, user);
    const laptop = await loginAs(app, user);

    const res = await changePassword(app, phone.body.accessToken, {
      currentPassword: TEST_PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(res.status).toBe(204);

    expect((await refreshWith(app, cookieValue(phone, 'refresh_token') as string)).status).toBe(
      401,
    );
    expect((await refreshWith(app, cookieValue(laptop, 'refresh_token') as string)).status).toBe(
      401,
    );
    expect((await db.refreshToken.findMany()).every((r) => r.revokedAt !== null)).toBe(true);

    expect((await loginAs(app, user, TEST_PASSWORD)).status).toBe(401);
    expect((await loginAs(app, user, NEW_PASSWORD)).status).toBe(200);

    const [audit] = await db.auditLog.findMany({ where: { action: 'AUTH_PASSWORD_CHANGED' } });
    expect(audit).toMatchObject({ actorUserId: user.id, organizationId: user.organizationId });
    const stored = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(stored.passwordHash).toMatch(/^\$argon2id\$/);
    expect(JSON.stringify(await db.auditLog.findMany())).not.toContain(NEW_PASSWORD);
  });

  it('rejects a wrong current password and changes nothing', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    const login = await loginAs(app, user);
    const res = await changePassword(app, login.body.accessToken, {
      currentPassword: 'not my password',
      newPassword: NEW_PASSWORD,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    expect((await loginAs(app, user, TEST_PASSWORD)).status).toBe(200);
  });

  it('applies the password policy to the new password', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    const login = await loginAs(app, user);
    for (const newPassword of ['short', 'password123!', 'Ana', 'x'.repeat(129)]) {
      const res = await changePassword(app, login.body.accessToken, {
        currentPassword: TEST_PASSWORD,
        newPassword,
      });
      expect(res.status, newPassword).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.details[0].path).toBe('newPassword');
    }
    expect((await db.refreshToken.findMany()).every((r) => r.revokedAt === null)).toBe(true);
  });

  it('rejects unknown fields (mass assignment)', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    const login = await loginAs(app, user);
    const res = await changePassword(app, login.body.accessToken, {
      currentPassword: TEST_PASSWORD,
      newPassword: NEW_PASSWORD,
      role: 'ADMIN',
      organizationId: user.organizationId,
    });
    expect(res.status).toBe(400);
  });
});

describe('role authorization end to end', () => {
  beforeEach(resetDatabase);

  it('forbids VIEWER, SUPERVISOR and HSE on an ADMIN-only route; allows ADMIN', async () => {
    const app = buildTestApp();
    for (const role of ['VIEWER', 'SUPERVISOR', 'HSE'] as const) {
      const user = await createTestUser(db, { label: role, role });
      const login = await loginAs(app, user);
      const res = await request(app)
        .get('/api/test/admin-only')
        .set(bearer(login.body.accessToken));
      expect(res.status, role).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    const admin = await createTestUser(db, { label: 'boss', role: 'ADMIN' });
    const login = await loginAs(app, admin);
    const ok = await request(app).get('/api/test/admin-only').set(bearer(login.body.accessToken));
    expect(ok.status).toBe(200);
  });

  it('answers 401, not 403, when there is no session', async () => {
    const res = await request(buildTestApp()).get('/api/test/admin-only');
    expect(res.status).toBe(401);
  });
});
