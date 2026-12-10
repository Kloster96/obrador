import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { maskCuil } from '@obrador/shared';
import { createTestUser } from '../support/auth-helpers.js';
import { buildTestApp, signIn } from '../support/api.js';
import { createTestEmployee } from '../support/factories.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

async function setup() {
  const app = buildTestApp();
  const admin = await createTestUser(db, { label: 'admin' });
  const org = { organizationId: admin.organizationId };
  const sergio = await createTestUser(db, { label: 'sergio', role: 'SUPERVISOR', ...org });
  const assigned = await createTestEmployee(db, { ...org, supervisorId: sergio.id });
  const loose = await createTestEmployee(db, { ...org, lastName: 'Acosta' });
  const looseInactive = await createTestEmployee(db, {
    ...org,
    lastName: 'Benítez',
    active: false,
  });
  const foreign = await createTestUser(db, { label: 'foreign' });
  await createTestEmployee(db, { organizationId: foreign.organizationId });
  return { app, admin, org, sergio, assigned, loose, looseInactive };
}

describe('GET /api/employees/unassigned', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('lists only the own employees without supervisor, masked and paginated', async () => {
    const { app, admin, loose, looseInactive } = await setup();
    const { auth } = await signIn(app, admin);

    const res = await request(app).get('/api/employees/unassigned').set(auth);

    expect(res.status).toBe(200);
    expect(res.body.meta).toMatchObject({ page: 1, limit: 20, total: 2 });
    expect(res.body.data.map((e: { id: string }) => e.id)).toEqual([loose.id, looseInactive.id]);
    expect(res.body.data[0]).toMatchObject({
      supervisorId: null,
      personalDataMasked: true,
      cuil: maskCuil(loose.cuil),
    });

    const active = await request(app).get('/api/employees/unassigned?active=true').set(auth);
    expect(active.body.data.map((e: { id: string }) => e.id)).toEqual([loose.id]);
    const page = await request(app).get('/api/employees/unassigned?limit=1&page=2').set(auth);
    expect(page.body.data.map((e: { id: string }) => e.id)).toEqual([looseInactive.id]);
  });

  it('rejects other filters (supervisorId, unknown keys): strict query', async () => {
    const { app, admin, sergio } = await setup();
    const { auth } = await signIn(app, admin);
    for (const bad of [`supervisorId=${sergio.id}`, 'organizationId=x', 'search=a']) {
      const res = await request(app).get(`/api/employees/unassigned?${bad}`).set(auth);
      expect(res.status, bad).toBe(400);
    }
  });

  it('includes the employees left behind by a deactivated SUPERVISOR', async () => {
    const { app, admin, sergio, assigned } = await setup();
    const { auth } = await signIn(app, admin);
    await request(app).post(`/api/users/${sergio.id}/deactivate`).set(auth).expect(200);

    const res = await request(app).get('/api/employees/unassigned').set(auth);
    expect(res.body.data.map((e: { id: string }) => e.id)).toContain(assigned.id);
  });

  it('is for ADMIN and HSE: SUPERVISOR and VIEWER get 403', async () => {
    const { app, org, sergio } = await setup();
    const hse = await createTestUser(db, { label: 'hse', role: 'HSE', ...org });
    const viewer = await createTestUser(db, { label: 'viewer', role: 'VIEWER', ...org });
    for (const [user, status] of [
      [hse, 200],
      [sergio, 403],
      [viewer, 403],
    ] as const) {
      const { auth } = await signIn(app, user);
      const res = await request(app).get('/api/employees/unassigned').set(auth);
      expect(res.status, user.role).toBe(status);
    }
    expect((await request(app).get('/api/employees/unassigned')).status).toBe(401);
  });
});
