import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser } from '../support/auth-helpers.js';
import { signIn } from '../support/api.js';
import {
  seedCompanyDocument,
  seedEmployeeDocument,
  setupDocuments,
  type DocumentsSetup,
} from '../support/documents.js';
import { createTestDocumentType, createTestEmployee } from '../support/factories.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);

const get = async (s: DocumentsSetup, user: { email: string }, url: string) => {
  const { auth } = await signIn(s.app, user);
  return request(s.app).get(url).set(auth);
};
const ids = (res: { body: { data: { id: string }[] } }) => res.body.data.map((d) => d.id);

describe('GET /api/documents/pending-review', () => {
  const url = (kind: string, extra = '') => `/api/documents/pending-review?kind=${kind}${extra}`;

  it('lists pending employee documents oldest first, with what a reviewer needs and no DNI or CUIL', async () => {
    const s = await setupDocuments();
    const newer = await seedEmployeeDocument(s, {
      createdAt: new Date('2026-12-05T10:00:00Z'),
      uploadedById: s.sergio.id,
    });
    const older = await seedEmployeeDocument(s, {
      createdAt: new Date('2026-12-01T10:00:00Z'),
      employeeId: s.hers.id,
      documentTypeId: s.types.medical.id,
      medicalResult: 'UNFIT',
    });
    await seedEmployeeDocument(s, { status: 'APPROVED' });
    await seedEmployeeDocument(s, { status: 'REJECTED' });
    await seedEmployeeDocument(s, { status: 'EXPIRED' });
    await seedCompanyDocument(s, {});

    const res = await get(s, s.hse, url('EMPLOYEE'));

    expect(res.status).toBe(200);
    expect(ids(res)).toEqual([older.id, newer.id]);
    expect(res.body.meta).toMatchObject({ total: 2, page: 1 });
    expect(res.body.data[0]).toEqual({
      kind: 'EMPLOYEE',
      id: older.id,
      documentTypeId: s.types.medical.id,
      documentTypeName: 'Apto médico',
      employeeId: s.hers.id,
      employeeFileNumber: s.hers.fileNumber,
      employeeName: `${s.hers.firstName} ${s.hers.lastName}`,
      hasFile: false,
      medicalResult: 'UNFIT',
      issueDate: '2026-12-01',
      expiryDate: '2027-12-01',
      status: 'PENDING_REVIEW',
      daysToExpiry: 357,
      uploadedAt: '2026-12-01T10:00:00.000Z',
      uploadedById: s.admin.id,
      uploadedByName: 'admin Tester',
    });
    expect(res.body.data[1]).toMatchObject({
      uploadedById: s.sergio.id,
      uploadedByName: 'sergio Tester',
      documentTypeName: 'Seguro ART',
    });
    // No personal identifiers anywhere in the payload.
    expect(JSON.stringify(res.body)).not.toContain(s.mine.dni);
    expect(JSON.stringify(res.body)).not.toContain(s.mine.cuil);
    expect(JSON.stringify(res.body)).not.toContain('fileKey');
  });

  it('lists pending company documents (no employee fields) and paginates', async () => {
    const s = await setupDocuments();
    const first = await seedCompanyDocument(s, { createdAt: new Date('2026-12-01T00:00:00Z') });
    const second = await seedCompanyDocument(s, { createdAt: new Date('2026-12-02T00:00:00Z') });
    await seedEmployeeDocument(s, {});

    const page1 = await get(s, s.admin, url('COMPANY', '&limit=1'));
    expect(ids(page1)).toEqual([first.id]);
    expect(page1.body.meta).toMatchObject({ total: 2, totalPages: 2, limit: 1 });
    expect(page1.body.data[0]).toMatchObject({
      kind: 'COMPANY',
      employeeId: null,
      employeeFileNumber: null,
      employeeName: null,
      documentTypeName: 'Póliza de la empresa',
    });
    const page2 = await get(s, s.admin, url('COMPANY', '&limit=1&page=2'));
    expect(ids(page2)).toEqual([second.id]);
  });

  it('leaves out pending documents whose expiry already passed (they cannot be approved)', async () => {
    const s = await setupDocuments();
    // Today in Buenos Aires is 2026-12-09: expiring today is still approvable.
    const today = await seedEmployeeDocument(s, { expiryDate: '2026-12-09' });
    await seedEmployeeDocument(s, { expiryDate: '2026-12-08' }); // waiting for the expiry job
    const company = await seedCompanyDocument(s, { expiryDate: '2026-12-09' });
    await seedCompanyDocument(s, { expiryDate: '2026-12-01' });

    const employees = await get(s, s.admin, url('EMPLOYEE'));
    expect(ids(employees)).toEqual([today.id]);
    expect(employees.body.meta.total).toBe(1);
    const companies = await get(s, s.admin, url('COMPANY'));
    expect(ids(companies)).toEqual([company.id]);
  });

  it("never shows another organization's documents", async () => {
    const s = await setupDocuments();
    await seedEmployeeDocument(s, {});
    const other = await createTestUser(db, { label: 'otra' });
    const employee = await createTestEmployee(db, { organizationId: other.organizationId });
    const type = await createTestDocumentType(db, {
      organizationId: other.organizationId,
      defaultValidityDays: 30,
    });
    await db.employeeDocument.create({
      data: {
        organizationId: other.organizationId,
        employeeId: employee.id,
        documentTypeId: type.id,
        issueDate: new Date('2026-12-01T00:00:00Z'),
        expiryDate: new Date('2027-01-01T00:00:00Z'),
        uploadedById: other.id,
      },
    });
    const mine = await get(s, s.admin, url('EMPLOYEE'));
    expect(mine.body.meta.total).toBe(1);
    const theirs = await get(s, other, url('EMPLOYEE'));
    expect(theirs.body.meta.total).toBe(1);
    expect(ids(theirs)).not.toEqual(ids(mine));
  });

  it('requires ADMIN or HSE, a session and a valid strict query', async () => {
    const s = await setupDocuments();
    for (const user of [s.sergio, s.viewer]) {
      expect((await get(s, user, url('EMPLOYEE'))).status).toBe(403);
    }
    expect((await request(s.app).get(url('EMPLOYEE'))).status).toBe(401);
    for (const bad of [
      '/api/documents/pending-review',
      url('BOTH'),
      url('EMPLOYEE', '&status=APPROVED'),
      url('EMPLOYEE', '&page=0'),
    ]) {
      const res = await get(s, s.admin, bad);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    // A limit above the maximum is capped, not an error.
    expect((await get(s, s.admin, url('EMPLOYEE', '&limit=5000'))).body.meta.limit).toBe(100);
  });
});

describe('GET /api/documents/expiring', () => {
  const url = (kind: string, extra = '') => `/api/documents/expiring?kind=${kind}${extra}`;
  /** Window-only tests seed several documents of one employee and type: keep them all. */
  const windowUrl = (kind: string, extra = '') => url(kind, `&includeSuperseded=true${extra}`);

  // Today in Buenos Aires is 2026-12-09.
  it('lists APPROVED documents expiring within N days (inclusive), soonest first, with the days left', async () => {
    const s = await setupDocuments();
    const today = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-09' });
    const inTen = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-19' });
    const edge = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2027-01-08' });
    await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2027-01-09' }); // day 31
    await seedEmployeeDocument(s, { status: 'PENDING_REVIEW', expiryDate: '2026-12-15' });
    await seedEmployeeDocument(s, { status: 'REJECTED', expiryDate: '2026-12-15' });
    await seedCompanyDocument(s, { status: 'APPROVED', expiryDate: '2026-12-15' });

    const res = await get(s, s.hse, windowUrl('EMPLOYEE', '&includeExpired=false'));

    expect(res.status).toBe(200);
    expect(ids(res)).toEqual([today.id, inTen.id, edge.id]);
    expect(res.body.data.map((d: { daysToExpiry: number }) => d.daysToExpiry)).toEqual([0, 10, 30]);
    expect(res.body.data[0]).toMatchObject({
      kind: 'EMPLOYEE',
      status: 'APPROVED',
      employeeName: `${s.mine.firstName} ${s.mine.lastName}`,
      documentTypeName: 'Seguro ART',
    });
  });

  it('honors days (0 to 365) and defaults to 30', async () => {
    const s = await setupDocuments();
    const today = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-09' });
    const week = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-16' });
    const far = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2027-12-09' });
    const flag = '&includeExpired=false';
    expect(ids(await get(s, s.admin, windowUrl('EMPLOYEE', `&days=0${flag}`)))).toEqual([today.id]);
    expect(ids(await get(s, s.admin, windowUrl('EMPLOYEE', `&days=7${flag}`)))).toEqual([
      today.id,
      week.id,
    ]);
    expect(ids(await get(s, s.admin, windowUrl('EMPLOYEE', `&days=365${flag}`)))).toEqual([
      today.id,
      week.id,
      far.id,
    ]);
    expect(ids(await get(s, s.admin, windowUrl('EMPLOYEE', flag)))).toEqual([today.id, week.id]);
  });

  it('includes the already EXPIRED documents by default and drops them with includeExpired=false', async () => {
    const s = await setupDocuments();
    const expired = await seedEmployeeDocument(s, { status: 'EXPIRED', expiryDate: '2026-11-01' });
    // Not yet swept by the job (APPROVED but past its date): it is expired in practice.
    const stale = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-08' });
    const soon = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-12' });
    await seedEmployeeDocument(s, { status: 'REJECTED', expiryDate: '2026-11-01' });

    const all = await get(s, s.admin, windowUrl('EMPLOYEE'));
    expect(ids(all)).toEqual([expired.id, stale.id, soon.id]);
    expect(all.body.data.map((d: { daysToExpiry: number }) => d.daysToExpiry)).toEqual([
      -38, -1, 3,
    ]);
    const without = await get(s, s.admin, windowUrl('EMPLOYEE', '&includeExpired=false'));
    expect(ids(without)).toEqual([stale.id, soon.id]);
  });

  describe('superseded documents (replaced by a valid one that lasts longer)', () => {
    it('leaves them out by default and shows them with includeSuperseded=true', async () => {
      const s = await setupDocuments();
      // ART of `mine`: an old EXPIRED one and an APPROVED one about to expire, both replaced by a
      // valid ART that lasts longer (outside the 30-day window itself).
      const oldArt = await seedEmployeeDocument(s, { status: 'EXPIRED', expiryDate: '2026-11-01' });
      const soonArt = await seedEmployeeDocument(s, {
        status: 'APPROVED',
        expiryDate: '2026-12-15',
      });
      await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2027-11-30' });
      // Same type, another employee: not replaced by `mine`'s ART.
      const hersArt = await seedEmployeeDocument(s, {
        status: 'EXPIRED',
        expiryDate: '2026-11-02',
        employeeId: s.hers.id,
      });
      // A newer document that is NOT valid (pending, rejected) replaces nothing.
      const oldCourse = await seedEmployeeDocument(s, {
        status: 'EXPIRED',
        expiryDate: '2026-11-03',
        documentTypeId: s.types.course.id,
      });
      for (const status of ['PENDING_REVIEW', 'REJECTED'] as const) {
        await seedEmployeeDocument(s, {
          status,
          expiryDate: '2027-11-30',
          documentTypeId: s.types.course.id,
        });
      }

      const current = await get(s, s.admin, url('EMPLOYEE'));
      expect(ids(current)).toEqual([hersArt.id, oldCourse.id]);
      expect(current.body.meta.total).toBe(2);

      const all = await get(s, s.admin, url('EMPLOYEE', '&includeSuperseded=true'));
      expect(ids(all)).toEqual([oldArt.id, hersArt.id, oldCourse.id, soonArt.id]);
    });

    it('keeps the replacing document when it is inside the window itself', async () => {
      const s = await setupDocuments();
      await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-12' });
      const newer = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-30' });
      expect(ids(await get(s, s.admin, url('EMPLOYEE', '&includeExpired=false')))).toEqual([
        newer.id,
      ]);
    });

    it('does not count a valid document that expires sooner, or an expired one, as a replacement', async () => {
      const s = await setupDocuments();
      const later = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-30' });
      const sooner = await seedEmployeeDocument(s, {
        status: 'APPROVED',
        expiryDate: '2026-12-12',
      });
      // Swept-late: APPROVED but already past its date, so it is not valid and replaces nothing.
      const stale = await seedEmployeeDocument(s, {
        status: 'APPROVED',
        expiryDate: '2026-12-08',
        documentTypeId: s.types.course.id,
      });
      const expiredCourse = await seedEmployeeDocument(s, {
        status: 'EXPIRED',
        expiryDate: '2026-11-01',
        documentTypeId: s.types.course.id,
      });
      const res = await get(s, s.admin, url('EMPLOYEE'));
      // `sooner` is replaced by `later`; nothing replaces the course documents.
      expect(ids(res)).toEqual([expiredCourse.id, stale.id, later.id]);
      expect(ids(res)).not.toContain(sooner.id);
    });

    it('paginates over what is left after the filter (total and pages are exact)', async () => {
      const s = await setupDocuments();
      const kept: string[] = [];
      for (const [i, day] of ['01', '02', '03'].entries()) {
        const employee = i === 0 ? s.mine : await createTestEmployee(db, s.org);
        kept.push(
          (
            await seedEmployeeDocument(s, {
              status: 'EXPIRED',
              expiryDate: `2026-11-${day}`,
              employeeId: employee.id,
            })
          ).id,
        );
      }
      // Two replaced ones in between, for `mine` (replaced by a valid ART).
      await seedEmployeeDocument(s, { status: 'EXPIRED', expiryDate: '2026-11-01' });
      await seedEmployeeDocument(s, { status: 'EXPIRED', expiryDate: '2026-11-02' });
      await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2027-11-30' });
      // `kept[0]` is mine's 2026-11-01 ART, also replaced: only the other two employees remain.
      const page1 = await get(s, s.admin, url('EMPLOYEE', '&limit=1'));
      expect(page1.body.meta).toMatchObject({ total: 2, totalPages: 2 });
      expect(ids(page1)).toEqual([kept[1]]);
      expect(ids(await get(s, s.admin, url('EMPLOYEE', '&limit=1&page=2')))).toEqual([kept[2]]);
    });

    it('groups company documents by type', async () => {
      const s = await setupDocuments();
      await seedCompanyDocument(s, { status: 'EXPIRED', expiryDate: '2026-11-01' });
      await seedCompanyDocument(s, { status: 'APPROVED', expiryDate: '2027-11-30' });
      const res = await get(s, s.admin, url('COMPANY'));
      expect(res.body.meta.total).toBe(0);
      const all = await get(s, s.admin, url('COMPANY', '&includeSuperseded=true'));
      expect(all.body.meta.total).toBe(1);
    });
  });

  it('computes "today" in the time zone of the organization', async () => {
    const s = await setupDocuments();
    await db.organization.update({
      where: { id: s.admin.organizationId },
      data: { timezone: 'Asia/Tokyo' },
    });
    // The clock is 2026-12-10T02:30Z: Dec 10 in Tokyo, Dec 9 in Buenos Aires.
    const doc = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-10' });
    const res = await get(s, s.admin, url('EMPLOYEE', '&days=0&includeExpired=false'));
    expect(ids(res)).toEqual([doc.id]);
    expect(res.body.data[0].daysToExpiry).toBe(0);
  });

  it('works for company documents, paginates and orders by expiry then id', async () => {
    const s = await setupDocuments();
    const a = await seedCompanyDocument(s, { status: 'APPROVED', expiryDate: '2026-12-20' });
    const b = await seedCompanyDocument(s, { status: 'APPROVED', expiryDate: '2026-12-10' });
    await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-10' });
    const first = await get(s, s.admin, windowUrl('COMPANY', '&limit=1'));
    expect(ids(first)).toEqual([b.id]);
    expect(first.body.data[0]).toMatchObject({ kind: 'COMPANY', employeeId: null });
    expect(first.body.meta).toMatchObject({ total: 2, totalPages: 2 });
    expect(ids(await get(s, s.admin, windowUrl('COMPANY', '&limit=1&page=2')))).toEqual([a.id]);
  });

  it('requires ADMIN or HSE, a session and a valid strict query', async () => {
    const s = await setupDocuments();
    for (const user of [s.sergio, s.viewer]) {
      expect((await get(s, user, url('EMPLOYEE'))).status).toBe(403);
    }
    expect((await request(s.app).get(url('EMPLOYEE'))).status).toBe(401);
    for (const bad of [
      '/api/documents/expiring',
      url('EMPLOYEE', '&days=366'),
      url('EMPLOYEE', '&days=-1'),
      url('EMPLOYEE', '&days=abc'),
      url('EMPLOYEE', '&includeExpired=maybe'),
      url('EMPLOYEE', '&includeSuperseded=maybe'),
      url('EMPLOYEE', '&foo=1'),
    ]) {
      const res = await get(s, s.admin, bad);
      expect(res.status, bad).toBe(400);
    }
  });
});
