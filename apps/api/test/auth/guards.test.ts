import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/config/logger.js';
import { createRequireAuth, requireAuthContext, requirePermission } from '../../src/auth/guards.js';
import { signAccessToken } from '../../src/auth/jwt.js';
import { scopedPrisma } from '../../src/db/scoped-prisma.js';
import { createTestUser } from '../support/auth-helpers.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const SECRET = 's'.repeat(40);
const db = getTestPrisma();

function buildApp() {
  const requireAuth = createRequireAuth({
    jwtAccessSecret: SECRET,
    scopeFor: (organizationId) => scopedPrisma(db, organizationId),
  });
  return createApp({
    logger: createLogger('silent'),
    routes(app: Express) {
      app.get('/whoami', requireAuth, requirePermission('auth.me'), async (req, res) => {
        const ctx = requireAuthContext(req);
        // The scoped client must only see the caller's organization.
        const visible = await ctx.db.user.count();
        res.json({ user: ctx.auth.user, sessionId: ctx.auth.sessionId, visible });
      });
      app.get('/admin-only', requireAuth, requirePermission('users.read'), (_req, res) => {
        res.json({ ok: true });
      });
    },
  });
}

const tokenFor = (
  user: { id: string; organizationId: string; role: 'ADMIN' | 'HSE' | 'SUPERVISOR' | 'VIEWER' },
  sid = randomUUID(),
) => signAccessToken({ sub: user.id, org: user.organizationId, role: user.role, sid }, SECRET);

describe('requireAuth / requirePermission', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('rejects requests without a bearer token with the uniform 401 shape', async () => {
    const res = await request(buildApp()).get('/whoami');
    expect(res.status).toBe(401);
    expect(res.body.error).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(res.body.error.requestId).toBeTruthy();
  });

  it('rejects garbage and wrongly signed tokens', async () => {
    const user = await createTestUser(db, { label: 'a' });
    const forged = signAccessToken(
      { sub: user.id, org: user.organizationId, role: 'ADMIN', sid: randomUUID() },
      'x'.repeat(40),
    );
    const app = buildApp();
    for (const header of ['Bearer nonsense', `Bearer ${forged}`, 'Basic abc', 'Bearer']) {
      const res = await request(app).get('/whoami').set('Authorization', header);
      expect(res.status, header).toBe(401);
    }
  });

  it('accepts a valid token and builds the context with an org-scoped client', async () => {
    const a = await createTestUser(db, { label: 'a' });
    await createTestUser(db, { label: 'b' }); // other organization
    const sid = randomUUID();
    const res = await request(buildApp())
      .get('/whoami')
      .set('Authorization', `Bearer ${tokenFor(a, sid)}`);
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ id: a.id, email: a.email, role: 'ADMIN' });
    expect(res.body.sessionId).toBe(sid);
    expect(res.body.visible).toBe(1);
  });

  it('rejects deactivated users even with a valid token', async () => {
    const user = await createTestUser(db, { label: 'a', isActive: false });
    const res = await request(buildApp())
      .get('/whoami')
      .set('Authorization', `Bearer ${tokenFor(user)}`);
    expect(res.status).toBe(401);
  });

  it('rejects a token whose org claim does not match the user organization', async () => {
    const a = await createTestUser(db, { label: 'a' });
    const b = await createTestUser(db, { label: 'b' });
    const forged = tokenFor({ id: a.id, organizationId: b.organizationId, role: 'ADMIN' });
    const res = await request(buildApp()).get('/whoami').set('Authorization', `Bearer ${forged}`);
    expect(res.status).toBe(401);
  });

  it('takes the role from the database, not from the token', async () => {
    const viewer = await createTestUser(db, { label: 'v', role: 'VIEWER' });
    const res = await request(buildApp())
      .get('/admin-only')
      .set('Authorization', `Bearer ${tokenFor({ ...viewer, role: 'ADMIN' })}`);
    expect(res.status).toBe(403);
  });

  it('forbids roles without the permission and allows ADMIN', async () => {
    const app = buildApp();
    for (const role of ['HSE', 'SUPERVISOR', 'VIEWER'] as const) {
      const user = await createTestUser(db, { label: role, role });
      const res = await request(app)
        .get('/admin-only')
        .set('Authorization', `Bearer ${tokenFor(user)}`);
      expect(res.status, role).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    const admin = await createTestUser(db, { label: 'admin', role: 'ADMIN' });
    const ok = await request(app)
      .get('/admin-only')
      .set('Authorization', `Bearer ${tokenFor(admin)}`);
    expect(ok.status).toBe(200);
  });
});
