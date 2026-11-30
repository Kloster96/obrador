import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser } from '../support/auth-helpers.js';
import { CSRF, buildTestApp, loginAs, refreshWith, signIn } from '../support/api.js';
import { hashToken } from '../../src/auth/tokens.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

async function twoAdmins() {
  const app = buildTestApp();
  const admin = await createTestUser(db, { label: 'admin' });
  const second = await createTestUser(db, {
    label: 'second',
    organizationId: admin.organizationId,
  });
  return { app, admin, second, auth: (await signIn(app, admin)).auth };
}

describe('GET /api/users and /api/users/:id', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('lists only the own organization, paginated, with filters and a hard limit cap', async () => {
    const { app, admin, auth } = await twoAdmins();
    for (let i = 0; i < 4; i++) {
      await createTestUser(db, {
        label: `viewer${i}`,
        role: 'VIEWER',
        organizationId: admin.organizationId,
        isActive: i !== 0,
      });
    }
    const foreign = await createTestUser(db, { label: 'foreign' });

    const all = await request(app).get('/api/users').set(auth);
    expect(all.status).toBe(200);
    expect(all.body.meta).toMatchObject({ page: 1, limit: 20, total: 6 });
    expect(JSON.stringify(all.body)).not.toContain(foreign.email);

    const page = await request(app).get('/api/users?limit=4&page=2').set(auth);
    expect(page.body.data).toHaveLength(2);
    expect(page.body.meta).toMatchObject({ page: 2, limit: 4, total: 6, totalPages: 2 });

    const capped = await request(app).get('/api/users?limit=5000').set(auth);
    expect(capped.body.meta.limit).toBe(100);

    const viewers = await request(app).get('/api/users?role=VIEWER&isActive=true').set(auth);
    expect(viewers.body.meta.total).toBe(3);
    expect((await request(app).get('/api/users?role=ROOT').set(auth)).status).toBe(400);
    // `page` has a hard maximum: huge offsets are rejected before reaching Prisma.
    for (const page of ['10001', '99999999999', '2147483648', '1e12']) {
      const huge = await request(app).get(`/api/users?page=${page}`).set(auth);
      expect(huge.status, `page=${page}`).toBe(400);
      expect(huge.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect((await request(app).get('/api/users?page=10000').set(auth)).status).toBe(200);
    expect((await request(app).get('/api/users?isActive=maybe').set(auth)).status).toBe(400);
    expect((await request(app).get('/api/users?organizationId=x').set(auth)).status).toBe(400);
  });

  it('returns a user by id with an explicit shape, and 404 across organizations', async () => {
    const { app, admin, auth } = await twoAdmins();
    const foreign = await createTestUser(db, { label: 'foreign' });

    const res = await request(app).get(`/api/users/${admin.id}`).set(auth);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.user).sort()).toEqual([
      'createdAt',
      'email',
      'firstName',
      'id',
      'invitationPending',
      'isActive',
      'lastLoginAt',
      'lastName',
      'role',
    ]);
    const missing = await request(app).get(`/api/users/${foreign.id}`).set(auth);
    expect(missing.status).toBe(404);
    const unknown = await request(app)
      .get('/api/users/3f2b6d0e-0000-4000-8000-000000000009')
      .set(auth);
    expect(unknown.status).toBe(404);
    expect({ ...missing.body.error, requestId: '' }).toEqual({
      ...unknown.body.error,
      requestId: '',
    });
    expect((await request(app).get('/api/users/not-a-uuid').set(auth)).status).toBe(400);
  });
});

describe('PATCH /api/users/:id', () => {
  beforeEach(resetDatabase);

  it('updates names and role, auditing the role change with before/after', async () => {
    const { app, admin, auth } = await twoAdmins();
    const target = await createTestUser(db, {
      label: 'tina',
      role: 'VIEWER',
      organizationId: admin.organizationId,
    });

    const res = await request(app)
      .patch(`/api/users/${target.id}`)
      .set(auth)
      .send({ firstName: 'Tina', role: 'HSE' });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ firstName: 'Tina', role: 'HSE' });

    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'AUTH_ROLE_CHANGED' } });
    expect(audit.actorUserId).toBe(admin.id);
    expect(audit.before).toEqual({ role: 'VIEWER' });
    expect(audit.after).toMatchObject({ role: 'HSE' });
  });

  it('the new role applies on the very next request', async () => {
    const { app, admin, auth } = await twoAdmins();
    const target = await createTestUser(db, {
      label: 'tina',
      role: 'ADMIN',
      organizationId: admin.organizationId,
    });
    const tina = await signIn(app, target);
    expect((await request(app).get('/api/users').set(tina.auth)).status).toBe(200);
    await request(app).patch(`/api/users/${target.id}`).set(auth).send({ role: 'VIEWER' });
    expect((await request(app).get('/api/users').set(tina.auth)).status).toBe(403);
  });

  it('rejects mass assignment and empty bodies', async () => {
    const { app, admin, auth } = await twoAdmins();
    const target = await createTestUser(db, {
      label: 'tina',
      role: 'VIEWER',
      organizationId: admin.organizationId,
    });
    for (const extra of [
      { organizationId: '3f2b6d0e-0000-4000-8000-000000000009' },
      { isActive: false },
      { passwordHash: 'x' },
      { email: 'new@example.test' },
      {},
    ]) {
      const res = await request(app)
        .patch(`/api/users/${target.id}`)
        .set(auth)
        .send({ firstName: 'Ok', ...extra });
      if (Object.keys(extra).length === 0) continue;
      expect(res.status).toBe(400);
    }
    expect((await request(app).patch(`/api/users/${target.id}`).set(auth).send({})).status).toBe(
      400,
    );
    expect(
      (await request(app).patch(`/api/users/${target.id}`).set(auth).send({ role: 'SERVICE' }))
        .status,
    ).toBe(400);
    const row = await db.user.findUniqueOrThrow({ where: { id: target.id } });
    expect(row.organizationId).toBe(admin.organizationId);
    expect(row.isActive).toBe(true);
    expect(row.email).toBe(target.email);
  });

  it('cannot demote the last active ADMIN, but can once another exists', async () => {
    const app = buildTestApp();
    const admin = await createTestUser(db, { label: 'solo' });
    const { auth } = await signIn(app, admin);
    const blocked = await request(app)
      .patch(`/api/users/${admin.id}`)
      .set(auth)
      .send({ role: 'VIEWER' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('CONFLICT');
    expect((await db.user.findUniqueOrThrow({ where: { id: admin.id } })).role).toBe('ADMIN');

    // Keeping the role (or only renaming) is fine.
    expect(
      (
        await request(app)
          .patch(`/api/users/${admin.id}`)
          .set(auth)
          .send({ role: 'ADMIN', firstName: 'Solo' })
      ).status,
    ).toBe(200);

    await createTestUser(db, { label: 'backup', organizationId: admin.organizationId });
    expect(
      (await request(app).patch(`/api/users/${admin.id}`).set(auth).send({ role: 'VIEWER' }))
        .status,
    ).toBe(200);
  });

  it('an inactive ADMIN does not count as the remaining admin', async () => {
    const app = buildTestApp();
    const admin = await createTestUser(db, { label: 'solo' });
    await createTestUser(db, {
      label: 'gone',
      organizationId: admin.organizationId,
      isActive: false,
    });
    const { auth } = await signIn(app, admin);
    expect(
      (await request(app).patch(`/api/users/${admin.id}`).set(auth).send({ role: 'HSE' })).status,
    ).toBe(409);
  });
});

describe('deactivate / activate / revoke-sessions', () => {
  beforeEach(resetDatabase);

  it('deactivation revokes sessions, blocks login and refresh, and is audited; activation restores', async () => {
    const { app, admin, auth } = await twoAdmins();
    const target = await createTestUser(db, {
      label: 'tina',
      role: 'SUPERVISOR',
      organizationId: admin.organizationId,
    });
    const session = await signIn(app, target);

    const res = await request(app).post(`/api/users/${target.id}/deactivate`).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.user.isActive).toBe(false);
    expect(await db.refreshToken.count({ where: { userId: target.id, revokedAt: null } })).toBe(0);
    expect((await loginAs(app, target)).status).toBe(401);
    expect((await refreshWith(app, session.refreshToken)).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set(session.auth)).status).toBe(401);

    const audit = await db.auditLog.findFirstOrThrow({
      where: { action: 'AUTH_USER_DEACTIVATED' },
    });
    expect(audit.actorUserId).toBe(admin.id);
    expect(audit.before).toEqual({ isActive: true });

    const back = await request(app).post(`/api/users/${target.id}/activate`).set(auth);
    expect(back.body.user.isActive).toBe(true);
    expect((await loginAs(app, target)).status).toBe(200);
    expect(await db.auditLog.count({ where: { action: 'AUTH_USER_ACTIVATED' } })).toBe(1);
  });

  it('refuses to deactivate the last active ADMIN (self) but not when another exists', async () => {
    const app = buildTestApp();
    const admin = await createTestUser(db, { label: 'solo' });
    const { auth } = await signIn(app, admin);
    expect((await request(app).post(`/api/users/${admin.id}/deactivate`).set(auth)).status).toBe(
      409,
    );
    expect((await db.user.findUniqueOrThrow({ where: { id: admin.id } })).isActive).toBe(true);
    await createTestUser(db, { label: 'backup', organizationId: admin.organizationId });
    expect((await request(app).post(`/api/users/${admin.id}/deactivate`).set(auth)).status).toBe(
      200,
    );
  });

  it('revoke-sessions kills every session of the target and reports the count', async () => {
    const { app, admin, auth } = await twoAdmins();
    const target = await createTestUser(db, {
      label: 'tina',
      role: 'VIEWER',
      organizationId: admin.organizationId,
    });
    const a = await signIn(app, target);
    await signIn(app, target);

    const res = await request(app).post(`/api/users/${target.id}/revoke-sessions`).set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ revoked: 2 });
    expect((await refreshWith(app, a.refreshToken)).status).toBe(401);
    const audit = await db.auditLog.findFirstOrThrow({
      where: { action: 'AUTH_SESSIONS_REVOKED' },
    });
    expect(audit.after).toMatchObject({ sessionsRevoked: 2 });
    // The target can log in again afterwards.
    expect((await loginAs(app, target)).status).toBe(200);
  });
});

describe('revoke-sessions counts only sessions that were actually live', () => {
  beforeEach(resetDatabase);

  for (const role of ['VIEWER', 'HSE'] as const) {
    it(`ignores expired, already revoked and (for ADMIN/HSE) idle tokens: ${role}`, async () => {
      const { app, admin, auth } = await twoAdmins();
      const target = await createTestUser(db, {
        label: 'tina',
        role,
        organizationId: admin.organizationId,
      });
      const live = await signIn(app, target);
      const expired = await signIn(app, target);
      const loggedOut = await signIn(app, target);
      const idle = await signIn(app, target);
      await db.refreshToken.updateMany({
        where: { tokenHash: hashToken(expired.refreshToken) },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await request(app)
        .post('/api/auth/logout')
        .set(CSRF)
        .set('Cookie', `refresh_token=${loggedOut.refreshToken}`);
      await db.refreshToken.updateMany({
        where: { tokenHash: hashToken(idle.refreshToken) },
        data: { lastUsedAt: new Date(Date.now() - 9 * 60 * 60 * 1000) },
      });

      const res = await request(app).post(`/api/users/${target.id}/revoke-sessions`).set(auth);
      expect(res.status).toBe(200);
      const expected = role === 'HSE' ? 1 : 2; // a VIEWER idle 9 h is still a live session
      expect(res.body).toEqual({ revoked: expected });
      const audit = await db.auditLog.findFirstOrThrow({
        where: { action: 'AUTH_SESSIONS_REVOKED' },
      });
      expect(audit.after).toMatchObject({ sessionsRevoked: expected });
      // Nothing is left unrevoked, whatever was counted.
      expect(await db.refreshToken.count({ where: { userId: target.id, revokedAt: null } })).toBe(
        0,
      );
      expect((await refreshWith(app, live.refreshToken)).status).toBe(401);
    });
  }

  it('deactivation audits only the live sessions it closed', async () => {
    const { app, admin, auth } = await twoAdmins();
    const target = await createTestUser(db, {
      label: 'tina',
      role: 'VIEWER',
      organizationId: admin.organizationId,
    });
    await signIn(app, target);
    const expired = await signIn(app, target);
    await db.refreshToken.updateMany({
      where: { tokenHash: hashToken(expired.refreshToken) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await request(app).post(`/api/users/${target.id}/deactivate`).set(auth)).status).toBe(
      200,
    );
    const audit = await db.auditLog.findFirstOrThrow({
      where: { action: 'AUTH_USER_DEACTIVATED' },
    });
    expect(audit.after).toMatchObject({ isActive: false, sessionsRevoked: 1 });
  });
});

describe('cross-organization isolation (org A admin vs org B user)', () => {
  beforeEach(resetDatabase);

  it('returns 404 (not 403) for every object action and changes nothing', async () => {
    const { app, auth } = await twoAdmins();
    const victim = await createTestUser(db, { label: 'victim', role: 'VIEWER' });
    const session = await signIn(app, victim);
    const before = await db.user.findUniqueOrThrow({ where: { id: victim.id } });

    const attempts = [
      request(app).get(`/api/users/${victim.id}`).set(auth),
      request(app).patch(`/api/users/${victim.id}`).set(auth).send({ role: 'ADMIN' }),
      request(app).post(`/api/users/${victim.id}/deactivate`).set(auth),
      request(app).post(`/api/users/${victim.id}/activate`).set(auth),
      request(app).post(`/api/users/${victim.id}/revoke-sessions`).set(auth),
      request(app).post(`/api/users/${victim.id}/recovery-link`).set(auth),
    ];
    for (const res of await Promise.all(attempts)) {
      expect(res.status).toBe(404);
    }
    const after = await db.user.findUniqueOrThrow({ where: { id: victim.id } });
    expect(after).toEqual(before);
    expect(await db.refreshToken.count({ where: { userId: victim.id, revokedAt: null } })).toBe(1);
    expect((await refreshWith(app, session.refreshToken)).status).toBe(200);
  });
});
