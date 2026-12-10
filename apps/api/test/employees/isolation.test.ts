import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser } from '../support/auth-helpers.js';
import { buildTestApp, signIn } from '../support/api.js';
import { createTestEmployee } from '../support/factories.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

async function twoOrganizations() {
  const app = buildTestApp();
  const adminA = await createTestUser(db, { label: 'ana' });
  const adminB = await createTestUser(db, { label: 'beto' });
  return {
    app,
    adminA,
    adminB,
    a: (await signIn(app, adminA)).auth,
    b: (await signIn(app, adminB)).auth,
  };
}

describe('employees and clients are isolated by organization', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('org B cannot read, update, deactivate or activate an employee of org A (guessed ids are 404)', async () => {
    const { app, adminA, b } = await twoOrganizations();
    const employee = await createTestEmployee(db, { organizationId: adminA.organizationId });
    const before = await db.employee.findUniqueOrThrow({ where: { id: employee.id } });

    const attempts = [
      request(app).get(`/api/employees/${employee.id}`).set(b),
      request(app).patch(`/api/employees/${employee.id}`).set(b).send({ position: 'Hackeado' }),
      request(app).post(`/api/employees/${employee.id}/deactivate`).set(b),
      request(app).post(`/api/employees/${employee.id}/activate`).set(b),
    ];
    for (const res of await Promise.all(attempts)) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    expect(await db.employee.findUniqueOrThrow({ where: { id: employee.id } })).toEqual(before);
  });

  it('org B lists none of org A employees or clients', async () => {
    const { app, adminA, b } = await twoOrganizations();
    const employee = await createTestEmployee(db, { organizationId: adminA.organizationId });
    await db.client.create({
      data: { organizationId: adminA.organizationId, name: 'Cliente de A', taxId: '30-00000042-2' },
    });

    const employees = await request(app).get('/api/employees').set(b);
    expect(employees.body.meta.total).toBe(0);
    expect(JSON.stringify(employees.body)).not.toContain(employee.id);
    const clients = await request(app).get('/api/clients').set(b);
    expect(clients.body.meta.total).toBe(0);
    expect(JSON.stringify(clients.body)).not.toContain('Cliente de A');
  });

  it('assigning a supervisor of another organization is refused', async () => {
    const { app, adminA, adminB } = await twoOrganizations();
    const foreignSupervisor = await createTestUser(db, {
      label: 'foreign',
      role: 'SUPERVISOR',
      organizationId: adminB.organizationId,
    });
    const employee = await createTestEmployee(db, { organizationId: adminA.organizationId });
    const { auth } = await signIn(app, adminA);

    const res = await request(app)
      .patch(`/api/employees/${employee.id}`)
      .set(auth)
      .send({ supervisorId: foreignSupervisor.id });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('INVALID_SUPERVISOR');
  });
});
