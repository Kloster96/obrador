import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser } from '../support/auth-helpers.js';
import { buildTestApp, signIn } from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

async function setup() {
  const app = buildTestApp();
  const admin = await createTestUser(db, { label: 'admin' });
  const org = { organizationId: admin.organizationId };
  const sergio = await createTestUser(db, { label: 'sergio', role: 'SUPERVISOR', ...org });
  const silvia = await createTestUser(db, { label: 'silvia', role: 'SUPERVISOR', ...org });
  await createTestUser(db, { label: 'inactivo', role: 'SUPERVISOR', isActive: false, ...org });
  const hse = await createTestUser(db, { label: 'hse', role: 'HSE', ...org });
  await createTestUser(db, { label: 'ajeno', role: 'SUPERVISOR' }); // another organization
  return { app, admin, sergio, silvia, hse, org };
}

describe('GET /api/supervisors', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('lists only the active SUPERVISORs of the own organization, with id and names only', async () => {
    const { app, admin, sergio, silvia } = await setup();
    const { auth } = await signIn(app, admin);

    const res = await request(app).get('/api/supervisors').set(auth);

    expect(res.status).toBe(200);
    expect(res.body.meta).toMatchObject({ page: 1, limit: 20, total: 2 });
    expect(res.body.data).toEqual([
      { id: sergio.id, firstName: 'sergio', lastName: 'Tester' },
      { id: silvia.id, firstName: 'silvia', lastName: 'Tester' },
    ]);
    expect(JSON.stringify(res.body)).not.toContain('@example.test');
  });

  it('is paginated and rejects unknown query keys', async () => {
    const { app, admin, silvia } = await setup();
    const { auth } = await signIn(app, admin);

    const second = await request(app).get('/api/supervisors?limit=1&page=2').set(auth);
    expect(second.body.data.map((s: { id: string }) => s.id)).toEqual([silvia.id]);
    expect(second.body.meta).toMatchObject({ page: 2, limit: 1, total: 2, totalPages: 2 });
    for (const bad of ['role=ADMIN', 'isActive=false', 'organizationId=x']) {
      const res = await request(app).get(`/api/supervisors?${bad}`).set(auth);
      expect(res.status, bad).toBe(400);
    }
  });

  it('is for ADMIN and HSE: SUPERVISOR and VIEWER get 403, no session gets 401', async () => {
    const { app, org, sergio, hse } = await setup();
    const viewer = await createTestUser(db, { label: 'viewer', role: 'VIEWER', ...org });
    const expected = [
      [sergio, 403],
      [viewer, 403],
      [hse, 200],
    ] as const;
    for (const [user, status] of expected) {
      const { auth } = await signIn(app, user);
      const res = await request(app).get('/api/supervisors').set(auth);
      expect(res.status, user.role).toBe(status);
    }
    expect((await request(app).get('/api/supervisors')).status).toBe(401);
  });
});
