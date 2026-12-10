import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser } from '../support/auth-helpers.js';
import { buildTestApp, signIn } from '../support/api.js';
import { dniOfCuil, nextCuil } from '../support/factories.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

async function setup() {
  const app = buildTestApp();
  const admin = await createTestUser(db, { label: 'admin' });
  const supervisor = await createTestUser(db, {
    label: 'sergio',
    role: 'SUPERVISOR',
    organizationId: admin.organizationId,
  });
  return { app, admin, supervisor, auth: (await signIn(app, admin)).auth };
}

const newBody = (overrides: Record<string, unknown> = {}) => {
  const cuil = nextCuil();
  return {
    fileNumber: `L-${Math.random().toString(36).slice(2, 8)}`,
    firstName: 'Juan',
    lastName: 'Pérez',
    dni: dniOfCuil(cuil),
    cuil,
    category: 'Oficial',
    position: 'Soldador',
    hireDate: '2026-03-15',
    ...overrides,
  };
};

describe('POST /api/employees', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('creates an active employee, normalizing DNI and CUIL, and audits it without DNI or CUIL', async () => {
    const { app, admin, supervisor, auth } = await setup();
    const cuil = '20-12345678-6';

    const res = await request(app)
      .post('/api/employees')
      .set(auth)
      .send(
        newBody({ cuil: cuil.replaceAll('-', ''), dni: '12.345.678', supervisorId: supervisor.id }),
      );

    expect(res.status).toBe(201);
    expect(res.body.employee).toMatchObject({
      firstName: 'Juan',
      cuil,
      dni: '12345678',
      personalDataMasked: false,
      category: 'Oficial',
      hireDate: '2026-03-15',
      active: true,
      supervisorId: supervisor.id,
    });
    const row = await db.employee.findUniqueOrThrow({ where: { id: res.body.employee.id } });
    expect(row.organizationId).toBe(admin.organizationId);

    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'EMPLOYEE_CREATED' } });
    expect(audit).toMatchObject({ actorUserId: admin.id, entityId: row.id });
    expect(audit.after).toMatchObject({ firstName: 'Juan', supervisorId: supervisor.id });
    const everything = JSON.stringify(await db.auditLog.findMany());
    expect(everything).not.toContain(cuil);
    expect(everything).not.toContain('12345678');
  });

  it('lets HSE create, but not SUPERVISOR or VIEWER', async () => {
    const { app, admin } = await setup();
    const allowed = { HSE: 201, SUPERVISOR: 403, VIEWER: 403 } as const;
    for (const [role, status] of Object.entries(allowed)) {
      const user = await createTestUser(db, {
        label: role.toLowerCase(),
        role: role as keyof typeof allowed,
        organizationId: admin.organizationId,
      });
      const { auth } = await signIn(app, user);
      const res = await request(app).post('/api/employees').set(auth).send(newBody());
      expect(res.status, role).toBe(status);
    }
    expect(await db.employee.count()).toBe(1);
  });

  it('rejects extra fields, an invalid CUIL check digit and a bad date (strict schema)', async () => {
    const { app, admin, auth } = await setup();
    const cuil = nextCuil();
    const wrongCheck = `${cuil.slice(0, -1)}${(Number(cuil.slice(-1)) + 1) % 10}`;

    for (const bad of [
      newBody({ organizationId: admin.organizationId }),
      newBody({ active: false }),
      newBody({ role: 'ADMIN' }),
      newBody({ cuil: wrongCheck }),
      newBody({ hireDate: '2026-02-30' }),
      newBody({ dni: '12' }),
    ]) {
      const res = await request(app).post('/api/employees').set(auth).send(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      // The submitted values are never echoed back, not even the CUIL or DNI.
      expect(JSON.stringify(res.body)).not.toContain(bad.cuil);
    }
    expect(await db.employee.count()).toBe(0);
  });

  it('rejects a DNI that is not the one inside the CUIL (400, values never echoed)', async () => {
    const { app, auth } = await setup();
    const cuil = nextCuil();
    const otherDni = dniOfCuil(nextCuil());

    const res = await request(app)
      .post('/api/employees')
      .set(auth)
      .send(newBody({ cuil, dni: otherDni }));

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details).toEqual([
      { location: 'body', path: 'dni', message: 'must be the DNI contained in the CUIL' },
    ]);
    expect(JSON.stringify(res.body)).not.toContain(otherDni);
    expect(JSON.stringify(res.body)).not.toContain(dniOfCuil(cuil));
    expect(await db.employee.count()).toBe(0);
  });

  it('answers 409 for a duplicate file number and for a duplicate CUIL, with distinct codes', async () => {
    const { app, auth } = await setup();
    const first = newBody();
    await request(app).post('/api/employees').set(auth).send(first).expect(201);

    const sameFile = await request(app)
      .post('/api/employees')
      .set(auth)
      .send(newBody({ fileNumber: first.fileNumber }));
    expect(sameFile.status).toBe(409);
    expect(sameFile.body.error.code).toBe('EMPLOYEE_FILE_NUMBER_TAKEN');

    const sameCuil = await request(app)
      .post('/api/employees')
      .set(auth)
      .send(newBody({ cuil: first.cuil.replaceAll('-', ''), dni: first.dni }));
    expect(sameCuil.status).toBe(409);
    expect(sameCuil.body.error.code).toBe('EMPLOYEE_CUIL_TAKEN');
    expect(JSON.stringify(sameCuil.body)).not.toContain(first.cuil);
    expect(await db.employee.count()).toBe(1);
  });

  it('two simultaneous creations of the same employee: one 201, one 409', async () => {
    const { app, auth } = await setup();
    const sent = newBody();
    const [a, b] = await Promise.all(
      [sent, sent].map((one) => request(app).post('/api/employees').set(auth).send(one)),
    );
    expect([a!.status, b!.status].sort()).toEqual([201, 409]);
    expect(['EMPLOYEE_FILE_NUMBER_TAKEN', 'EMPLOYEE_CUIL_TAKEN']).toContain(
      [a!, b!].find((r) => r.status === 409)!.body.error.code,
    );
    expect(await db.employee.count()).toBe(1);
  });

  it('lets another organization reuse a file number and a CUIL', async () => {
    const { app, auth } = await setup();
    const otherAdmin = await createTestUser(db, { label: 'beto' });
    const other = await signIn(app, otherAdmin);
    const body = newBody();

    await request(app).post('/api/employees').set(auth).send(body).expect(201);
    await request(app).post('/api/employees').set(other.auth).send(body).expect(201);
    expect(await db.employee.count()).toBe(2);
  });

  it('accepts only an ACTIVE SUPERVISOR of the same organization as supervisor (422)', async () => {
    const { app, admin, auth } = await setup();
    const hse = await createTestUser(db, {
      label: 'hse',
      role: 'HSE',
      organizationId: admin.organizationId,
    });
    const inactive = await createTestUser(db, {
      label: 'inactive',
      role: 'SUPERVISOR',
      organizationId: admin.organizationId,
      isActive: false,
    });
    const foreign = await createTestUser(db, { label: 'foreign', role: 'SUPERVISOR' });

    for (const supervisorId of [
      hse.id,
      admin.id,
      inactive.id,
      foreign.id,
      '3f2b6d0e-0000-4000-8000-000000000009',
    ]) {
      const res = await request(app)
        .post('/api/employees')
        .set(auth)
        .send(newBody({ supervisorId }));
      expect(res.status, supervisorId).toBe(422);
      expect(res.body.error.code).toBe('INVALID_SUPERVISOR');
    }
    expect(await db.employee.count()).toBe(0);
  });
});

describe('PATCH /api/employees/:id', () => {
  beforeEach(resetDatabase);

  async function created() {
    const ctx = await setup();
    const res = await request(ctx.app).post('/api/employees').set(ctx.auth).send(newBody());
    return { ...ctx, id: res.body.employee.id as string, body: res.body.employee };
  }

  it('updates only the sent fields and audits the change with before and after', async () => {
    const { app, supervisor, auth, id, admin } = await created();

    const res = await request(app).patch(`/api/employees/${id}`).set(auth).send({
      position: 'Capataz',
      category: 'Oficial especializado',
      supervisorId: supervisor.id,
    });

    expect(res.status).toBe(200);
    expect(res.body.employee).toMatchObject({
      id,
      position: 'Capataz',
      category: 'Oficial especializado',
      supervisorId: supervisor.id,
      firstName: 'Juan',
    });
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'EMPLOYEE_UPDATED' } });
    expect(audit.actorUserId).toBe(admin.id);
    expect(audit.before).toMatchObject({ position: 'Soldador', supervisorId: null });
    expect(audit.after).toMatchObject({ position: 'Capataz', supervisorId: supervisor.id });
  });

  it('changes DNI and CUIL without writing them to the audit trail, and can unassign the supervisor', async () => {
    const { app, auth, id, supervisor } = await created();
    await request(app)
      .patch(`/api/employees/${id}`)
      .set(auth)
      .send({ supervisorId: supervisor.id });
    const newCuil = nextCuil();

    const res = await request(app)
      .patch(`/api/employees/${id}`)
      .set(auth)
      .send({ cuil: newCuil, dni: dniOfCuil(newCuil), supervisorId: null });

    expect(res.status).toBe(200);
    expect(res.body.employee).toMatchObject({ cuil: newCuil, supervisorId: null });
    const everything = JSON.stringify(await db.auditLog.findMany());
    expect(everything).not.toContain(newCuil);
    expect(everything).not.toContain(dniOfCuil(newCuil));
    expect(await db.auditLog.count({ where: { action: 'EMPLOYEE_UPDATED' } })).toBe(2);
  });

  it('checks a DNI or a CUIL sent alone against the stored value of the other', async () => {
    const { app, auth, id } = await created();
    const stored = await db.employee.findUniqueOrThrow({ where: { id } });
    const foreignCuil = nextCuil();

    for (const bad of [{ dni: dniOfCuil(foreignCuil) }, { cuil: foreignCuil }]) {
      const res = await request(app).patch(`/api/employees/${id}`).set(auth).send(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.details).toEqual([
        { location: 'body', path: 'dni', message: 'must be the DNI contained in the CUIL' },
      ]);
      expect(JSON.stringify(res.body)).not.toContain(dniOfCuil(foreignCuil));
      expect(JSON.stringify(res.body)).not.toContain(stored.dni);
    }
    expect(await db.employee.findUniqueOrThrow({ where: { id } })).toMatchObject({
      dni: stored.dni,
      cuil: stored.cuil,
    });

    // Resending the stored DNI alone is fine.
    await request(app)
      .patch(`/api/employees/${id}`)
      .set(auth)
      .send({ dni: stored.dni })
      .expect(200);
  });

  it('does not block other fields of an employee stored before the DNI/CUIL rule', async () => {
    const { app, auth, id } = await created();
    await db.employee.update({ where: { id }, data: { dni: dniOfCuil(nextCuil()) } });

    await request(app)
      .patch(`/api/employees/${id}`)
      .set(auth)
      .send({ position: 'Capataz' })
      .expect(200);
  });

  it('accepts resending the stored supervisor even if it is no longer a valid one', async () => {
    const { app, auth, id, supervisor } = await created();
    await request(app)
      .patch(`/api/employees/${id}`)
      .set(auth)
      .send({ supervisorId: supervisor.id })
      .expect(200);
    // The user stops being a valid supervisor behind the API's back (e.g. data loaded by hand).
    await db.user.update({ where: { id: supervisor.id }, data: { isActive: false } });

    const res = await request(app)
      .patch(`/api/employees/${id}`)
      .set(auth)
      .send({ supervisorId: supervisor.id, position: 'Capataz' });
    expect(res.status).toBe(200);
    expect(res.body.employee).toMatchObject({ supervisorId: supervisor.id, position: 'Capataz' });

    // A CHANGE to an invalid supervisor is still refused.
    const other = await createTestUser(db, {
      label: 'otro',
      role: 'SUPERVISOR',
      organizationId: (await db.employee.findUniqueOrThrow({ where: { id } })).organizationId,
      isActive: false,
    });
    const change = await request(app)
      .patch(`/api/employees/${id}`)
      .set(auth)
      .send({ supervisorId: other.id });
    expect(change.status).toBe(422);
    expect(change.body.error.code).toBe('INVALID_SUPERVISOR');
  });

  it('rejects active, organizationId, an empty body and an invalid supervisor', async () => {
    const { app, admin, auth, id } = await created();
    for (const [bad, status] of [
      [{ active: false }, 400],
      [{ organizationId: admin.organizationId }, 400],
      [{ id: '3f2b6d0e-0000-4000-8000-000000000009' }, 400],
      [{}, 400],
      [{ supervisorId: admin.id }, 422],
    ] as const) {
      const res = await request(app).patch(`/api/employees/${id}`).set(auth).send(bad);
      expect(res.status, JSON.stringify(bad)).toBe(status);
    }
    const row = await db.employee.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ active: true, supervisorId: null });
  });

  it('answers 409 when the new file number or CUIL belongs to another employee', async () => {
    const { app, auth, id } = await created();
    const other = newBody();
    await request(app).post('/api/employees').set(auth).send(other).expect(201);

    const file = await request(app)
      .patch(`/api/employees/${id}`)
      .set(auth)
      .send({ fileNumber: other.fileNumber });
    expect(file.body.error.code).toBe('EMPLOYEE_FILE_NUMBER_TAKEN');
    const cuil = await request(app)
      .patch(`/api/employees/${id}`)
      .set(auth)
      .send({ cuil: other.cuil, dni: other.dni });
    expect(cuil.status).toBe(409);
    expect(cuil.body.error.code).toBe('EMPLOYEE_CUIL_TAKEN');
    // Keeping its own values is not a conflict.
    const same = await request(app)
      .patch(`/api/employees/${id}`)
      .set(auth)
      .send({ fileNumber: (await db.employee.findUniqueOrThrow({ where: { id } })).fileNumber });
    expect(same.status).toBe(200);
  });

  it('is allowed for HSE and refused for SUPERVISOR and VIEWER', async () => {
    const { app, admin, id, supervisor } = await created();
    await db.employee.update({ where: { id }, data: { supervisorId: supervisor.id } });
    const allowed = { HSE: 200, SUPERVISOR: 403, VIEWER: 403 } as const;
    for (const [role, status] of Object.entries(allowed)) {
      const user =
        role === 'SUPERVISOR'
          ? supervisor
          : await createTestUser(db, {
              label: role.toLowerCase(),
              role: role as keyof typeof allowed,
              organizationId: admin.organizationId,
            });
      const { auth } = await signIn(app, user);
      const res = await request(app)
        .patch(`/api/employees/${id}`)
        .set(auth)
        .send({ position: role });
      expect(res.status, role).toBe(status);
    }
  });
});

describe('POST /api/employees/:id/deactivate and /activate', () => {
  beforeEach(resetDatabase);

  it('deactivates and reactivates (never deletes), auditing each change once', async () => {
    const { app, auth, admin } = await setup();
    const { body } = await request(app).post('/api/employees').set(auth).send(newBody());
    const id = body.employee.id as string;

    const off = await request(app).post(`/api/employees/${id}/deactivate`).set(auth);
    expect(off.status).toBe(200);
    expect(off.body.employee).toMatchObject({ id, active: false });
    // Idempotent: the second call changes nothing and is not audited again.
    await request(app).post(`/api/employees/${id}/deactivate`).set(auth).expect(200);
    expect(await db.auditLog.count({ where: { action: 'EMPLOYEE_DEACTIVATED' } })).toBe(1);

    const on = await request(app).post(`/api/employees/${id}/activate`).set(auth);
    expect(on.body.employee).toMatchObject({ id, active: true });
    expect(await db.auditLog.count({ where: { action: 'EMPLOYEE_ACTIVATED' } })).toBe(1);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'EMPLOYEE_DEACTIVATED' } });
    expect(audit).toMatchObject({
      actorUserId: admin.id,
      before: { active: true },
      after: { active: false },
    });
    expect(await db.employee.count()).toBe(1);
  });

  it('is allowed for HSE and refused for SUPERVISOR and VIEWER', async () => {
    const { app, admin, auth } = await setup();
    const { body } = await request(app).post('/api/employees').set(auth).send(newBody());
    const allowed = { VIEWER: 403, SUPERVISOR: 403, HSE: 200 } as const;
    for (const [role, status] of Object.entries(allowed)) {
      const user = await createTestUser(db, {
        label: `x${role.toLowerCase()}`,
        role: role as keyof typeof allowed,
        organizationId: admin.organizationId,
      });
      const { auth: userAuth } = await signIn(app, user);
      for (const action of ['deactivate', 'activate']) {
        const res = await request(app)
          .post(`/api/employees/${body.employee.id}/${action}`)
          .set(userAuth);
        expect(res.status, `${role} ${action}`).toBe(status);
      }
    }
  });
});
