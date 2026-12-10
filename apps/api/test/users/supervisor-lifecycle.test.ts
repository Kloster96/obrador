import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser } from '../support/auth-helpers.js';
import { buildTestApp, signIn } from '../support/api.js';
import { createTestEmployee } from '../support/factories.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

/** A SUPERVISOR with two employees, another SUPERVISOR with one, and a foreign organization. */
async function setup() {
  const app = buildTestApp();
  const admin = await createTestUser(db, { label: 'admin' });
  const org = { organizationId: admin.organizationId };
  const sergio = await createTestUser(db, { label: 'sergio', role: 'SUPERVISOR', ...org });
  const silvia = await createTestUser(db, { label: 'silvia', role: 'SUPERVISOR', ...org });
  const first = await createTestEmployee(db, { ...org, supervisorId: sergio.id });
  const second = await createTestEmployee(db, { ...org, supervisorId: sergio.id });
  const hers = await createTestEmployee(db, { ...org, supervisorId: silvia.id });
  return { app, admin, sergio, silvia, first, second, hers, auth: (await signIn(app, admin)).auth };
}

const supervisorOf = async (id: string) =>
  (await db.employee.findUniqueOrThrow({ where: { id } })).supervisorId;

describe('a SUPERVISOR who stops supervising leaves their employees unassigned', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('deactivating the SUPERVISOR unassigns their employees and audits each one', async () => {
    const { app, admin, sergio, silvia, first, second, hers, auth } = await setup();

    const res = await request(app).post(`/api/users/${sergio.id}/deactivate`).set(auth);

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ id: sergio.id, isActive: false });
    expect(await supervisorOf(first.id)).toBeNull();
    expect(await supervisorOf(second.id)).toBeNull();
    expect(await supervisorOf(hers.id)).toBe(silvia.id); // other supervisors are untouched
    const audits = await db.auditLog.findMany({
      where: { action: 'EMPLOYEE_SUPERVISOR_UNASSIGNED' },
      orderBy: { entityId: 'asc' },
    });
    expect(audits.map((a) => a.entityId)).toEqual([first.id, second.id].sort());
    for (const audit of audits) {
      expect(audit).toMatchObject({
        actorUserId: admin.id,
        organizationId: admin.organizationId,
        entityType: 'Employee',
        before: { supervisorId: sergio.id },
        after: { supervisorId: null, reason: 'supervisor_deactivated' },
      });
    }
    expect(JSON.stringify(audits)).not.toContain(first.cuil);
  });

  it('changing the role away from SUPERVISOR unassigns their employees (any new role)', async () => {
    const { app, sergio, silvia, first, second, hers, auth } = await setup();

    await request(app).patch(`/api/users/${sergio.id}`).set(auth).send({ role: 'HSE' }).expect(200);
    expect(await supervisorOf(first.id)).toBeNull();
    expect(await supervisorOf(second.id)).toBeNull();
    const audit = await db.auditLog.findFirstOrThrow({
      where: { action: 'EMPLOYEE_SUPERVISOR_UNASSIGNED', entityId: first.id },
    });
    expect(audit.after).toEqual({ supervisorId: null, reason: 'supervisor_role_changed' });

    // Promotion to ADMIN takes the same path.
    await request(app)
      .patch(`/api/users/${silvia.id}`)
      .set(auth)
      .send({ role: 'ADMIN' })
      .expect(200);
    expect(await supervisorOf(hers.id)).toBeNull();
  });

  it('keeps the employees when the SUPERVISOR keeps the role (names, same role)', async () => {
    const { app, sergio, first, auth } = await setup();

    await request(app)
      .patch(`/api/users/${sergio.id}`)
      .set(auth)
      .send({ firstName: 'Sergio', role: 'SUPERVISOR' })
      .expect(200);
    expect(await supervisorOf(first.id)).toBe(sergio.id);
    expect(await db.auditLog.count({ where: { action: 'EMPLOYEE_SUPERVISOR_UNASSIGNED' } })).toBe(
      0,
    );
  });

  it('reactivating or re-promoting the user does not reassign anyone', async () => {
    const { app, sergio, first, auth } = await setup();
    await request(app).post(`/api/users/${sergio.id}/deactivate`).set(auth).expect(200);
    await request(app).post(`/api/users/${sergio.id}/activate`).set(auth).expect(200);
    expect(await supervisorOf(first.id)).toBeNull();

    await request(app).patch(`/api/users/${sergio.id}`).set(auth).send({ role: 'HSE' });
    await request(app).patch(`/api/users/${sergio.id}`).set(auth).send({ role: 'SUPERVISOR' });
    expect(await supervisorOf(first.id)).toBeNull();
  });

  it('never touches the employees of another organization', async () => {
    const { app, sergio, auth } = await setup();
    const foreignAdmin = await createTestUser(db, { label: 'foreign' });
    const foreignSupervisor = await createTestUser(db, {
      label: 'fsup',
      role: 'SUPERVISOR',
      organizationId: foreignAdmin.organizationId,
    });
    const foreignEmployee = await createTestEmployee(db, {
      organizationId: foreignAdmin.organizationId,
      supervisorId: foreignSupervisor.id,
    });

    await request(app).post(`/api/users/${sergio.id}/deactivate`).set(auth).expect(200);
    // Another organization's user is a 404 and nothing of theirs changes.
    await request(app).post(`/api/users/${foreignSupervisor.id}/deactivate`).set(auth).expect(404);
    expect(await supervisorOf(foreignEmployee.id)).toBe(foreignSupervisor.id);
  });

  it('a supervisor without employees is deactivated normally, with no extra audit', async () => {
    const { app, admin, auth } = await setup();
    const lonely = await createTestUser(db, {
      label: 'lonely',
      role: 'SUPERVISOR',
      organizationId: admin.organizationId,
    });
    await request(app).post(`/api/users/${lonely.id}/deactivate`).set(auth).expect(200);
    expect(await db.auditLog.count({ where: { action: 'EMPLOYEE_SUPERVISOR_UNASSIGNED' } })).toBe(
      0,
    );
  });
});
