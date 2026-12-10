import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser } from '../support/auth-helpers.js';
import { signIn } from '../support/api.js';
import {
  seedCompanyDocument,
  seedEmployeeDocument,
  setupDocuments,
  TODAY_BA,
  upload,
  type DocumentsSetup,
} from '../support/documents.js';
import { createTestClient, createTestRequirement } from '../support/factories.js';
import { PDF_BYTES } from '../support/files.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);

/** TODAY in Buenos Aires is 2026-12-09 while UTC is already 2026-12-10 (see support/documents.ts). */
async function setup() {
  const s = await setupDocuments();
  const client = await createTestClient(db, s.org);
  return { ...s, client };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const require = (s: Setup, ...documentTypeIds: string[]) =>
  Promise.all(
    documentTypeIds.map((documentTypeId) =>
      createTestRequirement(db, { ...s.org, clientId: s.client.id, documentTypeId }),
    ),
  );

async function get(
  s: DocumentsSetup,
  user: { email: string },
  employeeId: string,
  query: Record<string, string>,
) {
  const { auth } = await signIn(s.app, user);
  return request(s.app).get(`/api/employees/${employeeId}/eligibility`).query(query).set(auth);
}

describe('GET /api/employees/:id/eligibility', () => {
  it('is ELIGIBLE when the one required document is approved and in date (default date = today in the org zone)', async () => {
    const s = await setup();
    await require(s, s.types.art.id);
    await seedEmployeeDocument(s, { status: 'APPROVED' });
    const res = await get(s, s.admin, s.mine.id, { clientId: s.client.id });
    expect(res.status).toBe(200);
    expect(res.body.eligibility).toMatchObject({
      employeeId: s.mine.id,
      clientId: s.client.id,
      date: TODAY_BA,
      eligible: true,
      status: 'ELIGIBLE',
      reason: null,
      blockedByCompany: false,
      requirements: [
        {
          documentTypeId: s.types.art.id,
          documentTypeName: 'Seguro ART',
          scope: 'EMPLOYEE',
          source: 'CLIENT',
          status: 'OK',
          expiryDate: '2027-12-01',
        },
      ],
    });
  });

  it('is INELIGIBLE with MISSING when nothing was uploaded, and never leaks CUIL or DNI', async () => {
    const s = await setup();
    await require(s, s.types.art.id);
    const res = await get(s, s.admin, s.mine.id, { clientId: s.client.id });
    expect(res.body.eligibility).toMatchObject({
      eligible: false,
      status: 'INELIGIBLE',
      reason: 'MISSING',
      requirements: [{ status: 'BLOCKING', reason: 'MISSING' }],
    });
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(s.mine.cuil);
    expect(text).not.toContain(s.mine.dni);
  });

  it('an auto-approved upload (HSE, no review needed) makes the employee eligible right away', async () => {
    const s = await setup();
    await require(s, s.types.course.id);
    expect(
      (await get(s, s.hse, s.mine.id, { clientId: s.client.id })).body.eligibility.eligible,
    ).toBe(false);
    const up = await upload(s.app, s.hse, `/api/employees/${s.mine.id}/documents`, {
      file: { buffer: PDF_BYTES },
      fields: { documentTypeId: s.types.course.id, issueDate: '2026-12-01' },
    });
    expect(up.body.document.status).toBe('APPROVED');
    const res = await get(s, s.hse, s.mine.id, { clientId: s.client.id });
    expect(res.body.eligibility).toMatchObject({ eligible: true, date: TODAY_BA });
  });

  it('a pending document does not enable; after approval it does', async () => {
    const s = await setup();
    await require(s, s.types.art.id);
    const doc = await seedEmployeeDocument(s, { status: 'PENDING_REVIEW' });
    expect(
      (await get(s, s.admin, s.mine.id, { clientId: s.client.id })).body.eligibility,
    ).toMatchObject({ eligible: false, reason: 'PENDING_REVIEW' });
    const { auth } = await signIn(s.app, s.hse);
    await request(s.app).post(`/api/employee-documents/${doc.id}/approve`).set(auth);
    expect(
      (await get(s, s.admin, s.mine.id, { clientId: s.client.id })).body.eligibility.eligible,
    ).toBe(true);
  });

  it('a document approved and later expired by the job still enables a past date inside its validity', async () => {
    const s = await setup();
    await require(s, s.types.art.id);
    await seedEmployeeDocument(s, {
      status: 'EXPIRED',
      issueDate: '2026-11-01',
      expiryDate: '2026-12-03',
      approvedAt: new Date('2026-11-10T15:00:00Z'),
    });
    const inside = await get(s, s.admin, s.mine.id, { clientId: s.client.id, date: '2026-12-02' });
    expect(inside.body.eligibility).toMatchObject({ eligible: true, date: '2026-12-02' });
    const after = await get(s, s.admin, s.mine.id, { clientId: s.client.id });
    expect(after.body.eligibility).toMatchObject({ eligible: false, reason: 'EXPIRED' });
    const before = await get(s, s.admin, s.mine.id, { clientId: s.client.id, date: '2026-11-09' });
    expect(before.body.eligibility.eligible).toBe(false); // approved the next day
  });

  it('a missing COMPANY document blocks the employee (blockedByCompany); a mandatory company type applies to every client', async () => {
    const s = await setup();
    await db.documentType.update({
      where: { id: s.types.company.id },
      data: { mandatoryForAll: true },
    });
    const res = await get(s, s.admin, s.mine.id, { clientId: s.client.id });
    expect(res.body.eligibility).toMatchObject({
      eligible: false,
      blockedByCompany: true,
      reason: 'MISSING',
      requirements: [{ scope: 'COMPANY', source: 'MANDATORY', status: 'BLOCKING' }],
    });
    await seedCompanyDocument(s, { status: 'APPROVED' });
    const ok = await get(s, s.admin, s.mine.id, { clientId: s.client.id });
    expect(ok.body.eligibility).toMatchObject({ eligible: true, blockedByCompany: false });
  });

  it('a client with no requirements is eligible; an inactive employee or client is not', async () => {
    const s = await setup();
    expect(
      (await get(s, s.admin, s.mine.id, { clientId: s.client.id })).body.eligibility,
    ).toMatchObject({ eligible: true, requirements: [] });
    await db.employee.update({ where: { id: s.mine.id }, data: { active: false } });
    expect(
      (await get(s, s.admin, s.mine.id, { clientId: s.client.id })).body.eligibility,
    ).toMatchObject({ eligible: false, reason: 'EMPLOYEE_INACTIVE' });
    await db.employee.update({ where: { id: s.mine.id }, data: { active: true } });
    await db.client.update({ where: { id: s.client.id }, data: { active: false } });
    expect(
      (await get(s, s.admin, s.mine.id, { clientId: s.client.id })).body.eligibility,
    ).toMatchObject({ eligible: false, reason: 'CLIENT_INACTIVE' });
  });

  describe('date window (today is 2026-12-09 in Buenos Aires, 2026-12-10 in UTC)', () => {
    it.each([
      ['today', '2026-12-09', 200],
      ['today - 31 days', '2026-11-08', 200],
    ])('accepts %s', async (_n, date, status) => {
      const s = await setup();
      const res = await get(s, s.admin, s.mine.id, { clientId: s.client.id, date });
      expect(res.status).toBe(status);
      expect(res.body.eligibility.date).toBe(date);
    });

    it('rejects today - 32 days with 422 ELIGIBILITY_DATE_TOO_OLD', async () => {
      const s = await setup();
      const res = await get(s, s.admin, s.mine.id, { clientId: s.client.id, date: '2026-11-07' });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('ELIGIBILITY_DATE_TOO_OLD');
      expect(res.body.error.message).toMatch(/31 días/);
    });

    it('rejects tomorrow (org zone) with 422 ELIGIBILITY_DATE_IN_FUTURE, even though it is UTC today', async () => {
      const s = await setup();
      const res = await get(s, s.admin, s.mine.id, { clientId: s.client.id, date: '2026-12-10' });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('ELIGIBILITY_DATE_IN_FUTURE');
    });

    it('follows the organization time zone: in Tokyo the same instant is already 2026-12-10', async () => {
      const s = await setup();
      await db.organization.update({
        where: { id: s.org.organizationId },
        data: { timezone: 'Asia/Tokyo' },
      });
      const res = await get(s, s.admin, s.mine.id, { clientId: s.client.id });
      expect(res.body.eligibility.date).toBe('2026-12-10');
    });
  });

  describe('access', () => {
    it('lets every human role read, and a SUPERVISOR only their own crew (404 otherwise)', async () => {
      const s = await setup();
      for (const user of [s.admin, s.hse, s.viewer, s.sergio]) {
        const res = await get(s, user, s.mine.id, { clientId: s.client.id });
        expect(res.status, user.email).toBe(200);
      }
      const other = await get(s, s.sergio, s.hers.id, { clientId: s.client.id });
      expect(other.status).toBe(404);
      expect(other.body.error.code).toBe('NOT_FOUND');
    });

    it('answers 404 for an unknown employee or client, 400 for bad input, 401 without a session', async () => {
      const s = await setup();
      expect((await get(s, s.admin, randomUUID(), { clientId: s.client.id })).status).toBe(404);
      expect((await get(s, s.admin, s.mine.id, { clientId: randomUUID() })).status).toBe(404);
      expect((await get(s, s.admin, s.mine.id, {})).status).toBe(400);
      expect((await get(s, s.admin, s.mine.id, { clientId: s.client.id, date: 'x' })).status).toBe(
        400,
      );
      expect((await get(s, s.admin, s.mine.id, { clientId: s.client.id, foo: '1' })).status).toBe(
        400,
      );
      const anon = await request(s.app).get(`/api/employees/${s.mine.id}/eligibility`);
      expect(anon.status).toBe(401);
    });

    it('is isolated per organization: another organization’s employee or client is a 404', async () => {
      const a = await setup();
      const outsider = await createTestUser(db, { label: 'outsider' });
      const foreignClient = await createTestClient(db, { organizationId: outsider.organizationId });
      const res = await get(a, outsider, a.mine.id, { clientId: foreignClient.id });
      expect(res.status).toBe(404);
      const cross = await get(a, a.admin, a.mine.id, { clientId: foreignClient.id });
      expect(cross.status).toBe(404);
    });
  });
});
