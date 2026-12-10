import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { maskCuil, maskDni } from '@obrador/shared';
import { createTestUser } from '../support/auth-helpers.js';
import { buildTestApp, signIn } from '../support/api.js';
import { createTestEmployee } from '../support/factories.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

/** One organization: an admin, two supervisors and employees assigned to each (and one to nobody). */
async function setup() {
  const app = buildTestApp();
  const admin = await createTestUser(db, { label: 'admin' });
  const org = { organizationId: admin.organizationId };
  const sergio = await createTestUser(db, { label: 'sergio', role: 'SUPERVISOR', ...org });
  const silvia = await createTestUser(db, { label: 'silvia', role: 'SUPERVISOR', ...org });
  const hse = await createTestUser(db, { label: 'hse', role: 'HSE', ...org });
  const viewer = await createTestUser(db, { label: 'viewer', role: 'VIEWER', ...org });
  const mine = await createTestEmployee(db, { ...org, supervisorId: sergio.id });
  const mine2 = await createTestEmployee(db, { ...org, supervisorId: sergio.id });
  const hers = await createTestEmployee(db, { ...org, supervisorId: silvia.id });
  const nobodys = await createTestEmployee(db, org);
  return { app, admin, sergio, silvia, hse, viewer, mine, mine2, hers, nobodys };
}

describe('SUPERVISOR sees only the employees assigned to them', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('filters the list: own employees only, whatever filter is sent', async () => {
    const { app, sergio, silvia, mine, mine2, hers } = await setup();
    const { auth } = await signIn(app, sergio);

    const list = await request(app).get('/api/employees').set(auth);
    expect(list.status).toBe(200);
    expect(list.body.meta.total).toBe(2);
    expect(list.body.data.map((e: { id: string }) => e.id).sort()).toEqual(
      [mine.id, mine2.id].sort(),
    );

    // Asking for someone else's crew returns nothing instead of leaking it.
    const other = await request(app).get(`/api/employees?supervisorId=${silvia.id}`).set(auth);
    expect(other.body.meta.total).toBe(0);
    expect(JSON.stringify(other.body)).not.toContain(hers.id);
    // Asking for their own crew works.
    const own = await request(app).get(`/api/employees?supervisorId=${sergio.id}`).set(auth);
    expect(own.body.meta.total).toBe(2);
    // The search cannot widen the scope either.
    const search = await request(app).get(`/api/employees?search=${hers.lastName}`).set(auth);
    expect(search.body.meta.total).toBe(0);
  });

  it('answers 404 (not 403) for the detail of an employee of another supervisor or of nobody', async () => {
    const { app, sergio, mine, hers, nobodys } = await setup();
    const { auth } = await signIn(app, sergio);

    const ok = await request(app).get(`/api/employees/${mine.id}`).set(auth);
    expect(ok.status).toBe(200);
    expect(ok.body.employee.id).toBe(mine.id);

    const forbiddenLooking = await request(app).get(`/api/employees/${hers.id}`).set(auth);
    const unassigned = await request(app).get(`/api/employees/${nobodys.id}`).set(auth);
    const unknown = await request(app)
      .get('/api/employees/3f2b6d0e-0000-4000-8000-000000000009')
      .set(auth);
    for (const res of [forbiddenLooking, unassigned, unknown]) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    expect({ ...forbiddenLooking.body.error, requestId: '' }).toEqual({
      ...unknown.body.error,
      requestId: '',
    });
  });

  it('ADMIN, HSE and VIEWER see every employee of the organization', async () => {
    const { app, admin, hse, viewer } = await setup();
    for (const user of [admin, hse, viewer]) {
      const { auth } = await signIn(app, user);
      const list = await request(app).get('/api/employees').set(auth);
      expect(list.body.meta.total, user.role).toBe(4);
    }
  });

  it('filters by supervisor and by active, and searches by name and file number', async () => {
    const { app, admin, sergio, mine, hers } = await setup();
    await db.employee.update({ where: { id: hers.id }, data: { active: false } });
    const { auth } = await signIn(app, admin);

    const bySupervisor = await request(app)
      .get(`/api/employees?supervisorId=${sergio.id}`)
      .set(auth);
    expect(bySupervisor.body.meta.total).toBe(2);
    const inactive = await request(app).get('/api/employees?active=false').set(auth);
    expect(inactive.body.data.map((e: { id: string }) => e.id)).toEqual([hers.id]);
    const byFile = await request(app).get(`/api/employees?search=${mine.fileNumber}`).set(auth);
    expect(byFile.body.data.map((e: { id: string }) => e.id)).toEqual([mine.id]);
    const byName = await request(app)
      .get(
        `/api/employees?search=${encodeURIComponent(`${mine.lastName.toLowerCase()} ${mine.firstName}`)}`,
      )
      .set(auth);
    expect(byName.body.data.map((e: { id: string }) => e.id)).toEqual([mine.id]);
    const none = await request(app).get('/api/employees?search=zzzzzz').set(auth);
    expect(none.body.meta.total).toBe(0);
  });

  it('treats %, _ and \\ in the search as literal characters, not wildcards', async () => {
    const { app, admin } = await setup();
    const org = { organizationId: admin.organizationId };
    const literal = await createTestEmployee(db, { ...org, fileNumber: 'A_1%' });
    await createTestEmployee(db, { ...org, fileNumber: 'AB12' });
    await createTestEmployee(db, { ...org, lastName: 'Back\\slash' });
    const { auth } = await signIn(app, admin);
    const ids = async (search: string) =>
      (
        await request(app)
          .get(`/api/employees?search=${encodeURIComponent(search)}`)
          .set(auth)
      ).body.data.map((e: { id: string }) => e.id);

    expect(await ids('A_1')).toEqual([literal.id]); // `_` would also match AB12
    expect(await ids('%')).toEqual([literal.id]); // `%` would match everyone
    expect(await ids('_')).toEqual([literal.id]);
    expect(await ids('\\')).toHaveLength(1);
  });
});

describe('DNI and CUIL masking', () => {
  beforeEach(resetDatabase);

  it('masks them in the list for every role, ADMIN and HSE included', async () => {
    const { app, admin, hse, sergio, viewer, mine } = await setup();
    for (const user of [admin, hse, sergio, viewer]) {
      const { auth } = await signIn(app, user);
      const list = await request(app).get('/api/employees').set(auth);
      const row = list.body.data.find((e: { id: string }) => e.id === mine.id);
      expect(row, user.role).toMatchObject({
        cuil: maskCuil(mine.cuil),
        dni: maskDni(mine.dni),
        personalDataMasked: true,
      });
      expect(JSON.stringify(list.body), user.role).not.toContain(mine.cuil);
      expect(JSON.stringify(list.body), user.role).not.toContain(mine.dni);
    }
    expect(maskCuil(mine.cuil)).toMatch(/^\*{2}-\*{4}\d{4}-\*$/);
  });

  it('shows them in full in the detail to ADMIN and HSE only', async () => {
    const { app, admin, hse, sergio, viewer, mine } = await setup();
    const expected = {
      ADMIN: { cuil: mine.cuil, dni: mine.dni, personalDataMasked: false },
      HSE: { cuil: mine.cuil, dni: mine.dni, personalDataMasked: false },
      SUPERVISOR: { cuil: maskCuil(mine.cuil), dni: maskDni(mine.dni), personalDataMasked: true },
      VIEWER: { cuil: maskCuil(mine.cuil), dni: maskDni(mine.dni), personalDataMasked: true },
    } as const;
    for (const user of [admin, hse, sergio, viewer]) {
      const { auth } = await signIn(app, user);
      const res = await request(app).get(`/api/employees/${mine.id}`).set(auth);
      expect(res.status, user.role).toBe(200);
      expect(res.body.employee, user.role).toMatchObject(expected[user.role]);
    }
  });

  it('returns exactly the documented fields (no organizationId, no timestamps of update)', async () => {
    const { app, admin, mine } = await setup();
    const { auth } = await signIn(app, admin);
    const res = await request(app).get(`/api/employees/${mine.id}`).set(auth);
    expect(Object.keys(res.body.employee).sort()).toEqual(
      [
        'active',
        'category',
        'cuil',
        'createdAt',
        'dni',
        'fileNumber',
        'firstName',
        'hireDate',
        'id',
        'lastName',
        'personalDataMasked',
        'position',
        'supervisorId',
      ].sort(),
    );
  });
});
