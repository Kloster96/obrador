import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { AuthUser } from '@obrador/shared';
import { scopedPrisma, type ScopedPrisma } from '../../src/db/scoped-prisma.js';
import { createEligibilityService } from '../../src/eligibility/eligibility-service.js';
import { createTestUser } from '../support/auth-helpers.js';
import { signIn } from '../support/api.js';
import {
  NOW,
  seedCompanyDocument,
  seedEmployeeDocument,
  setupDocuments,
  TODAY_BA,
} from '../support/documents.js';
import {
  createTestClient,
  createTestEmployee,
  createTestRequirement,
} from '../support/factories.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);

async function setup() {
  const s = await setupDocuments();
  const client = await createTestClient(db, { ...s.org, name: 'Cliente A' });
  await createTestRequirement(db, {
    ...s.org,
    clientId: client.id,
    documentTypeId: s.types.art.id,
  });
  return { ...s, client };
}
type Setup = Awaited<ReturnType<typeof setup>>;

async function matrix(s: Setup, user: { email: string }, query: Record<string, string> = {}) {
  const { auth } = await signIn(s.app, user);
  return request(s.app).get('/api/eligibility/matrix').query(query).set(auth);
}

describe('GET /api/eligibility/matrix', () => {
  it('has one row per active employee and one cell per active client', async () => {
    const s = await setup();
    await seedEmployeeDocument(s, { status: 'APPROVED' }); // mine has the ART
    const res = await matrix(s, s.admin);
    expect(res.status).toBe(200);
    expect(res.body.date).toBe(TODAY_BA);
    expect(res.body.clients).toEqual([{ id: s.client.id, name: 'Cliente A' }]);
    expect(res.body.meta).toMatchObject({ page: 1, total: 2, totalPages: 1 });
    const byId = new Map(
      (res.body.data as { employeeId: string }[]).map((row) => [row.employeeId, row]),
    );
    expect(byId.get(s.mine.id)).toMatchObject({
      fileNumber: s.mine.fileNumber,
      firstName: s.mine.firstName,
      lastName: s.mine.lastName,
      active: true,
      cells: { [s.client.id]: { eligible: true, blockingCount: 0, reason: null } },
    });
    expect(byId.get(s.hers.id)).toMatchObject({
      cells: { [s.client.id]: { eligible: false, blockingCount: 1, reason: 'MISSING' } },
    });
  });

  it('exposes only id, file number, names and activity of an employee: never CUIL or DNI', async () => {
    const s = await setup();
    const res = await matrix(s, s.admin);
    for (const row of res.body.data) {
      expect(Object.keys(row).sort()).toEqual(
        ['active', 'cells', 'employeeId', 'fileNumber', 'firstName', 'lastName'].sort(),
      );
    }
    const text = JSON.stringify(res.body);
    for (const e of [s.mine, s.hers]) {
      expect(text).not.toContain(e.cuil);
      expect(text).not.toContain(e.dni);
    }
  });

  it('shows a SUPERVISOR only their own crew; a VIEWER reads everything; no session is 401', async () => {
    const s = await setup();
    const mine = await matrix(s, s.sergio);
    expect(mine.body.data.map((r: { employeeId: string }) => r.employeeId)).toEqual([s.mine.id]);
    expect(mine.body.meta.total).toBe(1);
    expect((await matrix(s, s.viewer)).body.meta.total).toBe(2);
    expect((await request(s.app).get('/api/eligibility/matrix')).status).toBe(401);
  });

  it('leaves inactive employees out unless includeInactive, and marks them EMPLOYEE_INACTIVE', async () => {
    const s = await setup();
    await db.employee.update({ where: { id: s.hers.id }, data: { active: false } });
    expect((await matrix(s, s.admin)).body.meta.total).toBe(1);
    const all = await matrix(s, s.admin, { includeInactive: 'true' });
    expect(all.body.meta.total).toBe(2);
    const row = all.body.data.find((r: { employeeId: string }) => r.employeeId === s.hers.id);
    expect(row.cells[s.client.id]).toMatchObject({ eligible: false, reason: 'EMPLOYEE_INACTIVE' });
  });

  it('a lapsed company document turns every cell of that client red', async () => {
    const s = await setup();
    await db.documentType.update({
      where: { id: s.types.company.id },
      data: { mandatoryForAll: true },
    });
    await seedEmployeeDocument(s, { status: 'APPROVED' });
    await seedEmployeeDocument(s, { status: 'APPROVED', employeeId: s.hers.id });
    const red = await matrix(s, s.admin);
    for (const row of red.body.data) {
      expect(row.cells[s.client.id]).toMatchObject({ eligible: false, reason: 'MISSING' });
    }
    await seedCompanyDocument(s, { status: 'APPROVED' });
    const green = await matrix(s, s.admin);
    for (const row of green.body.data) expect(row.cells[s.client.id].eligible).toBe(true);
  });

  describe('columns', () => {
    it('are the active clients; clientId narrows to one (even an inactive one)', async () => {
      const s = await setup();
      const second = await createTestClient(db, { ...s.org, name: 'Cliente B' });
      const off = await createTestClient(db, { ...s.org, name: 'Cliente C', active: false });
      const res = await matrix(s, s.admin);
      expect(res.body.clients.map((c: { id: string }) => c.id)).toEqual([s.client.id, second.id]);
      const one = await matrix(s, s.admin, { clientId: off.id });
      expect(one.body.clients).toEqual([{ id: off.id, name: 'Cliente C' }]);
      expect(one.body.data[0].cells[off.id]).toMatchObject({
        eligible: false,
        reason: 'CLIENT_INACTIVE',
      });
    });

    it('404 for an unknown client or one of another organization', async () => {
      const s = await setup();
      const outsider = await createTestUser(db, { label: 'outsider' });
      const foreign = await createTestClient(db, { organizationId: outsider.organizationId });
      expect((await matrix(s, s.admin, { clientId: foreign.id })).status).toBe(404);
    });

    it('refuses more than 50 active clients with 422, and clientId still works', async () => {
      const s = await setup();
      for (let i = 0; i < 50; i++) await createTestClient(db, s.org); // 51 in total
      const res = await matrix(s, s.admin);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('ELIGIBILITY_TOO_MANY_CLIENTS');
      expect((await matrix(s, s.admin, { clientId: s.client.id })).status).toBe(200);
    });

    it('accepts exactly 50', async () => {
      const s = await setup();
      for (let i = 0; i < 49; i++) await createTestClient(db, s.org);
      const res = await matrix(s, s.admin);
      expect(res.status).toBe(200);
      expect(res.body.clients).toHaveLength(50);
    });
  });

  it('paginates employees with the shared contract (limit capped at 100)', async () => {
    const s = await setup();
    for (let i = 0; i < 3; i++) await createTestEmployee(db, s.org);
    const first = await matrix(s, s.admin, { limit: '2' });
    expect(first.body.data).toHaveLength(2);
    expect(first.body.meta).toEqual({ page: 1, limit: 2, total: 5, totalPages: 3 });
    const last = await matrix(s, s.admin, { limit: '2', page: '3' });
    expect(last.body.data).toHaveLength(1);
    const ids = [
      ...first.body.data,
      ...(await matrix(s, s.admin, { limit: '2', page: '2' })).body.data,
      ...last.body.data,
    ].map((r: { employeeId: string }) => r.employeeId);
    expect(new Set(ids).size).toBe(5);
    expect((await matrix(s, s.admin, { limit: '500' })).body.meta.limit).toBe(100);
  });

  it('applies the date window and the date', async () => {
    const s = await setup();
    await seedEmployeeDocument(s, {
      status: 'EXPIRED',
      issueDate: '2026-11-01',
      expiryDate: '2026-12-03',
      approvedAt: new Date('2026-11-10T15:00:00Z'),
    });
    const past = await matrix(s, s.admin, { date: '2026-12-02' });
    const row = past.body.data.find((r: { employeeId: string }) => r.employeeId === s.mine.id);
    expect(past.body.date).toBe('2026-12-02');
    expect(row.cells[s.client.id].eligible).toBe(true);
    expect((await matrix(s, s.admin, { date: '2026-11-07' })).body.error.code).toBe(
      'ELIGIBILITY_DATE_TOO_OLD',
    );
    expect((await matrix(s, s.admin, { date: '2026-12-10' })).body.error.code).toBe(
      'ELIGIBILITY_DATE_IN_FUTURE',
    );
  });

  it('is isolated per organization', async () => {
    const s = await setup();
    const other = await createTestUser(db, { label: 'other-admin' });
    await createTestEmployee(db, { organizationId: other.organizationId });
    const res = await matrix(s, other);
    expect(res.status).toBe(200);
    expect(res.body.meta.total).toBe(1);
    expect(res.body.clients).toEqual([]);
    expect(JSON.stringify(res.body)).not.toContain(s.mine.id);
  });
});

/** Counts every call made through the scoped client (model delegates and $-methods alike). */
function countingClient(organizationId: string) {
  const counter = { calls: 0 };
  const real = scopedPrisma(db, organizationId);
  const wrap = (target: object): object =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value = Reflect.get(obj, prop, receiver) as unknown;
        if (typeof value === 'function') {
          return (...args: unknown[]) => {
            counter.calls += 1;
            return (value as (...a: unknown[]) => unknown).apply(obj, args);
          };
        }
        return typeof value === 'object' && value !== null ? wrap(value) : value;
      },
    });
  return { db: wrap(real) as ScopedPrisma, counter };
}

describe('the matrix uses a fixed number of queries per page', () => {
  it('runs the same number of scoped-client calls for 1 employee and for 25', async () => {
    const s = await setup();
    const second = await createTestClient(db, { ...s.org, name: 'Cliente B' });
    await createTestRequirement(db, {
      ...s.org,
      clientId: second.id,
      documentTypeId: s.types.medical.id,
    });
    const actor: AuthUser = {
      id: s.admin.id,
      organizationId: s.org.organizationId,
      role: 'ADMIN',
      email: s.admin.email,
      firstName: 'a',
      lastName: 'b',
    };
    const service = createEligibilityService({ now: () => NOW });
    const query = { page: 1, limit: 100, includeInactive: false } as const;

    const one = countingClient(s.org.organizationId);
    const small = await service.matrix({ db: one.db, actor }, { ...query, limit: 1 });
    expect(small.data).toHaveLength(1);

    for (let i = 0; i < 24; i++) {
      const e = await createTestEmployee(db, s.org);
      await seedEmployeeDocument(s, { status: 'APPROVED', employeeId: e.id });
    }
    const many = countingClient(s.org.organizationId);
    const big = await service.matrix({ db: many.db, actor }, query);
    expect(big.data).toHaveLength(26);

    expect(many.counter.calls).toBe(one.counter.calls);
    expect(many.counter.calls).toBeLessThanOrEqual(10);
  });
});
