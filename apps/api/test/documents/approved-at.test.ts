import { readFileSync } from 'node:fs';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { scopedPrisma } from '../../src/db/scoped-prisma.js';
import { createExpiryJob } from '../../src/documents/expiry-job.js';
import { createAuditService } from '../../src/audit/audit-service.js';
import { createLogger } from '../../src/config/logger.js';
import { signIn } from '../support/api.js';
import {
  NOW,
  seedCompanyDocument,
  seedEmployeeDocument,
  setupDocuments,
  upload,
} from '../support/documents.js';
import { PDF_BYTES } from '../support/files.js';
import {
  assertTestDatabaseUrl,
  disconnectTestPrisma,
  getTestPrisma,
  resetDatabase,
} from '../support/test-db.js';

/**
 * `approvedAt` is the fact "when did this document become approved". Every path that can leave a
 * document APPROVED must set it, and the database itself refuses the rest (CHECK constraint).
 */
const db = getTestPrisma();
const pdf = { buffer: PDF_BYTES };

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);

const post = async (s: Awaited<ReturnType<typeof setupDocuments>>, url: string) => {
  const { auth } = await signIn(s.app, s.hse);
  return request(s.app).post(url).set(auth);
};

describe('approvedAt: the database CHECK is the last guard', () => {
  it('refuses status APPROVED with a NULL approvedAt on both tables', async () => {
    const s = await setupDocuments();
    await expect(seedEmployeeDocument(s, { status: 'APPROVED', approvedAt: null })).rejects.toThrow(
      /approved_has_approvedAt_check/,
    );
    await expect(seedCompanyDocument(s, { status: 'APPROVED', approvedAt: null })).rejects.toThrow(
      /approved_has_approvedAt_check/,
    );
  });

  it('refuses an update that approves a row without recording when', async () => {
    const s = await setupDocuments();
    const doc = await seedEmployeeDocument(s, { status: 'PENDING_REVIEW' });
    await expect(
      db.employeeDocument.update({ where: { id: doc.id }, data: { status: 'APPROVED' } }),
    ).rejects.toThrow(/approved_has_approvedAt_check/);
  });

  it('allows the other statuses with or without approvedAt', async () => {
    const s = await setupDocuments();
    await seedEmployeeDocument(s, { status: 'PENDING_REVIEW' });
    await seedEmployeeDocument(s, { status: 'REJECTED' });
    await seedEmployeeDocument(s, { status: 'EXPIRED', approvedAt: null });
    await seedEmployeeDocument(s, { status: 'EXPIRED', approvedAt: new Date('2026-12-01Z') });
  });
});

describe('approvedAt: set on every path to APPROVED', () => {
  it.each([
    ['employee', 'employee-documents'],
    ['company', 'company-documents'],
  ] as const)('review approve sets approvedAt = reviewedAt (%s)', async (kind, path) => {
    const s = await setupDocuments();
    const doc = kind === 'employee' ? await seedEmployeeDocument(s) : await seedCompanyDocument(s);
    const res = await post(s, `/api/${path}/${doc.id}/approve`);
    expect(res.status).toBe(200);
    const row =
      kind === 'employee'
        ? await db.employeeDocument.findUniqueOrThrow({ where: { id: doc.id } })
        : await db.companyDocument.findUniqueOrThrow({ where: { id: doc.id } });
    expect(row.approvedAt).toEqual(NOW);
    expect(row.reviewedAt).toEqual(NOW);
  });

  it('rejecting never sets approvedAt', async () => {
    const s = await setupDocuments();
    const doc = await seedEmployeeDocument(s);
    const { auth } = await signIn(s.app, s.hse);
    const res = await request(s.app)
      .post(`/api/employee-documents/${doc.id}/reject`)
      .set(auth)
      .send({ reason: 'ilegible' });
    expect(res.status).toBe(200);
    expect(
      (await db.employeeDocument.findUniqueOrThrow({ where: { id: doc.id } })).approvedAt,
    ).toBe(null);
  });

  it('an auto-approved employee upload (HSE, requiresReview=false) sets approvedAt = now', async () => {
    const s = await setupDocuments();
    const res = await upload(s.app, s.hse, `/api/employees/${s.mine.id}/documents`, {
      file: pdf,
      fields: { documentTypeId: s.types.course.id, issueDate: '2026-12-01' },
    });
    expect(res.status).toBe(201);
    expect(res.body.document.status).toBe('APPROVED');
    const row = await db.employeeDocument.findUniqueOrThrow({
      where: { id: res.body.document.id },
    });
    expect(row.approvedAt).toEqual(NOW);
  });

  it('an auto-approved company upload sets approvedAt = now', async () => {
    const s = await setupDocuments();
    const res = await upload(s.app, s.hse, '/api/company-documents', {
      file: pdf,
      fields: { documentTypeId: s.types.company.id, issueDate: '2026-12-01' },
    });
    expect(res.status).toBe(201);
    expect(res.body.document.status).toBe('APPROVED');
    const row = await db.companyDocument.findUniqueOrThrow({ where: { id: res.body.document.id } });
    expect(row.approvedAt).toEqual(NOW);
  });

  it('an upload that waits for review, or is born expired, has no approvedAt', async () => {
    const s = await setupDocuments();
    const pending = await upload(s.app, s.hse, `/api/employees/${s.mine.id}/documents`, {
      file: pdf,
      fields: { documentTypeId: s.types.art.id, issueDate: '2026-12-01' },
    });
    const born = await upload(s.app, s.hse, `/api/employees/${s.mine.id}/documents`, {
      file: pdf,
      fields: {
        documentTypeId: s.types.course.id,
        issueDate: '2026-01-01',
        expiryDate: '2026-02-01',
      },
    });
    expect(pending.body.document.status).toBe('PENDING_REVIEW');
    expect(born.body.document.status).toBe('EXPIRED');
    for (const res of [pending, born]) {
      const row = await db.employeeDocument.findUniqueOrThrow({
        where: { id: res.body.document.id },
      });
      expect(row.approvedAt).toBe(null);
    }
  });

  it('the expiry job turns APPROVED into EXPIRED and keeps approvedAt', async () => {
    const s = await setupDocuments();
    const approvedAt = new Date('2026-11-01T15:00:00Z');
    const emp = await seedEmployeeDocument(s, {
      status: 'APPROVED',
      issueDate: '2026-11-01',
      expiryDate: '2026-11-30',
      approvedAt,
    });
    const comp = await seedCompanyDocument(s, {
      status: 'APPROVED',
      issueDate: '2026-11-01',
      expiryDate: '2026-11-30',
      approvedAt,
    });
    const job = createExpiryJob({
      listOrganizations: () => db.organization.findMany({ select: { id: true, timezone: true } }),
      scopeFor: (id) => scopedPrisma(db, id),
      audit: createAuditService(db),
      logger: createLogger('silent'),
    });
    await job.markExpiredDocuments(NOW);
    const e = await db.employeeDocument.findUniqueOrThrow({ where: { id: emp.id } });
    const c = await db.companyDocument.findUniqueOrThrow({ where: { id: comp.id } });
    expect([e.status, c.status]).toEqual(['EXPIRED', 'EXPIRED']);
    expect([e.approvedAt, c.approvedAt]).toEqual([approvedAt, approvedAt]);
  });
});

describe('approvedAt: migration backfill', () => {
  const SQL = readFileSync(
    new URL(
      '../../prisma/migrations/20261210060000_document_approved_at/migration.sql',
      import.meta.url,
    ),
    'utf8',
  );

  /**
   * The migration runs verbatim against TEMP tables with the pre-migration columns (the session's
   * temporary schema is searched first, so the real tables are never touched).
   */
  async function runOn(table: 'EmployeeDocument' | 'CompanyDocument') {
    const conn = new pg.Client({
      connectionString: assertTestDatabaseUrl(process.env.DATABASE_URL),
    });
    await conn.connect();
    try {
      for (const name of ['EmployeeDocument', 'CompanyDocument']) {
        await conn.query(`CREATE TEMP TABLE "${name}" (
          id serial PRIMARY KEY,
          label text NOT NULL,
          status "DocumentStatus" NOT NULL,
          "reviewedAt" timestamp(3),
          "createdAt" timestamp(3) NOT NULL
        )`);
        const rows: [string, string, string | null][] = [
          ['approved-reviewed', 'APPROVED', '2026-11-02 10:00:00'],
          ['approved-auto', 'APPROVED', null],
          ['expired-reviewed', 'EXPIRED', '2026-11-03 10:00:00'],
          ['expired-unreviewed', 'EXPIRED', null],
          ['rejected', 'REJECTED', '2026-11-04 10:00:00'],
          ['pending', 'PENDING_REVIEW', null],
        ];
        for (const [label, status, reviewedAt] of rows) {
          await conn.query(
            `INSERT INTO "${name}" (label, status, "reviewedAt", "createdAt")
             VALUES ($1, $2::"DocumentStatus", $3, '2026-11-01 09:00:00')`,
            [label, status, reviewedAt],
          );
        }
      }
      await conn.query(SQL);
      const { rows } = await conn.query<{ label: string; approvedAt: string | null }>(
        `SELECT label, to_char("approvedAt", 'YYYY-MM-DD"T"HH24:MI:SS') AS "approvedAt" FROM "${table}" ORDER BY id`,
      );
      // The constraint is in place on the temp table too.
      const check = await conn
        .query(
          `INSERT INTO "${table}" (label, status, "createdAt") VALUES ('x', 'APPROVED', now())`,
        )
        .then(
          () => null,
          (error: Error) => error.message,
        );
      return { byLabel: new Map(rows.map((r) => [r.label, r.approvedAt])), check };
    } finally {
      await conn.end();
    }
  }

  it.each(['EmployeeDocument', 'CompanyDocument'] as const)(
    'backfills %s: APPROVED and reviewed+EXPIRED get a date, the rest stays NULL',
    async (table) => {
      const { byLabel, check } = await runOn(table);
      expect(Object.fromEntries(byLabel)).toEqual({
        'approved-reviewed': '2026-11-02T10:00:00',
        'approved-auto': '2026-11-01T09:00:00', // falls back to createdAt
        'expired-reviewed': '2026-11-03T10:00:00',
        'expired-unreviewed': null,
        rejected: null,
        pending: null,
      });
      expect(check).toMatch(/approved_has_approvedAt_check/);
    },
  );
});
