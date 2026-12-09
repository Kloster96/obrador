import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser } from '../support/auth-helpers.js';
import { buildTestEnv, signIn, tokenSentTo } from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();
const NEW_USER = {
  email: 'nuevo@example.test',
  firstName: 'Nuria',
  lastName: 'Nueva',
  role: 'VIEWER',
};
const UUID = '3f2b6d0e-0000-4000-8000-000000000009';

describe('authorization on users.* routes', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it.each(['HSE', 'SUPERVISOR', 'VIEWER'] as const)(
    '%s gets 403 on every user administration route',
    async (role) => {
      const { app } = buildTestEnv();
      const admin = await createTestUser(db, { label: 'admin' });
      const caller = await createTestUser(db, {
        label: 'caller',
        role,
        organizationId: admin.organizationId,
      });
      const { auth } = await signIn(app, caller);
      const id = admin.id;

      const responses = [
        request(app).post('/api/users').set(auth).send(NEW_USER),
        request(app).get('/api/users').set(auth),
        request(app).get(`/api/users/${id}`).set(auth),
        request(app).patch(`/api/users/${id}`).set(auth).send({ firstName: 'X' }),
        request(app).post(`/api/users/${id}/deactivate`).set(auth),
        request(app).post(`/api/users/${id}/activate`).set(auth),
        request(app).post(`/api/users/${id}/recovery-link`).set(auth),
        request(app).post(`/api/users/${id}/revoke-sessions`).set(auth),
        request(app).post(`/api/users/${id}/unlock`).set(auth),
      ];
      for (const res of await Promise.all(responses)) {
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('FORBIDDEN');
      }
      expect(await db.user.count()).toBe(2);
      expect(await db.userToken.count()).toBe(0);
    },
  );

  it('every users.* route is 401 without a token', async () => {
    const { app } = buildTestEnv();
    for (const res of await Promise.all([
      request(app).post('/api/users').send(NEW_USER),
      request(app).get('/api/users'),
      request(app).get(`/api/users/${UUID}`),
      request(app).patch(`/api/users/${UUID}`).send({ firstName: 'X' }),
      request(app).post(`/api/users/${UUID}/deactivate`),
      request(app).post(`/api/users/${UUID}/activate`),
      request(app).post(`/api/users/${UUID}/recovery-link`),
      request(app).post(`/api/users/${UUID}/revoke-sessions`),
      request(app).post(`/api/users/${UUID}/unlock`),
    ])) {
      expect(res.status).toBe(401);
    }
  });
});

describe('mass assignment', () => {
  beforeEach(resetDatabase);

  it('POST /api/users rejects privileged extras from an admin and from a non-admin', async () => {
    const { app } = buildTestEnv();
    const admin = await createTestUser(db, { label: 'admin' });
    const viewer = await createTestUser(db, {
      label: 'viewer',
      role: 'VIEWER',
      organizationId: admin.organizationId,
    });
    const adminAuth = (await signIn(app, admin)).auth;
    const viewerAuth = (await signIn(app, viewer)).auth;

    for (const extra of [
      { organizationId: UUID },
      { isActive: false },
      { passwordHash: '$argon2id$x' },
      { password: 'a brand new passphrase 42' },
      { id: UUID },
    ]) {
      const asAdmin = await request(app)
        .post('/api/users')
        .set(adminAuth)
        .send({ ...NEW_USER, ...extra });
      expect(asAdmin.status).toBe(400);
      expect(asAdmin.body.error.code).toBe('VALIDATION_ERROR');
      const asViewer = await request(app)
        .post('/api/users')
        .set(viewerAuth)
        .send({ ...NEW_USER, ...extra });
      expect(asViewer.status).toBe(403); // authorization is checked before the body
    }
    expect(await db.user.count()).toBe(2);
  });

  it('own-account endpoints reject privileged extras too', async () => {
    const { app } = buildTestEnv();
    const viewer = await createTestUser(db, { label: 'viewer', role: 'VIEWER' });
    const { auth } = await signIn(app, viewer);
    const res = await request(app).post('/api/auth/change-password').set(auth).send({
      currentPassword: viewer.password,
      newPassword: 'whatever long passphrase 1',
      role: 'ADMIN',
    });
    expect(res.status).toBe(400);
    expect((await db.user.findUniqueOrThrow({ where: { id: viewer.id } })).role).toBe('VIEWER');
  });
});

describe('responses never leak hashes or secrets', () => {
  beforeEach(resetDatabase);

  it('scans the body of every account/user/session response', async () => {
    const { app, mailer } = buildTestEnv();
    const admin = await createTestUser(db, { label: 'admin' });
    const target = await createTestUser(db, {
      label: 'target',
      role: 'SUPERVISOR',
      organizationId: admin.organizationId,
    });
    const { auth } = await signIn(app, admin);
    await signIn(app, target);

    const bodies: unknown[] = [];
    const collect = async (res: Promise<request.Response>) => bodies.push((await res).body);
    await collect(request(app).post('/api/users').set(auth).send(NEW_USER));
    await collect(request(app).get('/api/users').set(auth));
    await collect(request(app).get(`/api/users/${target.id}`).set(auth));
    await collect(request(app).patch(`/api/users/${target.id}`).set(auth).send({ firstName: 'T' }));
    await collect(request(app).get('/api/sessions').set(auth));
    await collect(request(app).get('/api/auth/me').set(auth));
    await collect(request(app).post(`/api/users/${target.id}/revoke-sessions`).set(auth));
    await collect(request(app).post(`/api/users/${target.id}/deactivate`).set(auth));
    await collect(request(app).post(`/api/users/${target.id}/activate`).set(auth));
    await collect(request(app).post('/api/auth/forgot-password').send({ email: admin.email }));
    await collect(request(app).post(`/api/users/${UUID}/deactivate`).set(auth));

    const hashes = (await db.user.findMany())
      .map((u) => u.passwordHash)
      .filter(Boolean) as string[];
    const tokenHashes = (await db.userToken.findMany()).map((t) => t.tokenHash);
    const serialized = JSON.stringify(bodies);
    expect(serialized).not.toMatch(/passwordHash|tokenHash|argon2|failedLoginAttempts|lockedUntil/);
    for (const secret of [...hashes, ...tokenHashes]) expect(serialized).not.toContain(secret);
    // The invitation token is only in the email, never in the API response.
    expect(serialized).not.toContain(tokenSentTo(mailer, NEW_USER.email));
  });

  it('audit rows never contain hashes, tokens or passwords', async () => {
    const { app, mailer } = buildTestEnv();
    const admin = await createTestUser(db, { label: 'admin' });
    const { auth } = await signIn(app, admin);
    await request(app).post('/api/users').set(auth).send(NEW_USER);
    const token = tokenSentTo(mailer, NEW_USER.email);
    await request(app)
      .post('/api/auth/accept-invite')
      .send({ token, password: 'a brand new passphrase 42' });

    const rows = JSON.stringify(await db.auditLog.findMany());
    expect(rows).not.toContain(token);
    expect(rows).not.toContain('a brand new passphrase 42');
    expect(rows).not.toMatch(/argon2|tokenHash|passwordHash/);
  });
});
