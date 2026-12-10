import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DOWNLOAD_LINK_SECONDS } from '@obrador/shared';
import { signIn } from '../support/api.js';
import { PDF_BYTES, PNG_BYTES } from '../support/files.js';
import { setupDocuments, upload, type DocumentsSetup } from '../support/documents.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);

async function withDocuments() {
  const s = await setupDocuments();
  const path = `/api/employees/${s.mine.id}/documents`;
  const art = await upload(s.app, s.admin, path, {
    file: { buffer: PNG_BYTES },
    fields: { documentTypeId: s.types.art.id, issueDate: '2026-12-01' },
  });
  const course = await upload(s.app, s.admin, path, {
    file: { buffer: PDF_BYTES },
    fields: { documentTypeId: s.types.course.id, issueDate: '2026-12-02' },
  });
  const medical = await upload(s.app, s.admin, path, {
    fields: {
      documentTypeId: s.types.medical.id,
      issueDate: '2026-12-03',
      medicalResult: 'FIT',
    },
  });
  const company = await upload(s.app, s.admin, '/api/company-documents', {
    file: { buffer: PDF_BYTES },
    fields: { documentTypeId: s.types.company.id, issueDate: '2026-12-01' },
  });
  return {
    s,
    art: art.body.document as { id: string },
    course: course.body.document as { id: string },
    medical: medical.body.document as { id: string },
    company: company.body.document as { id: string },
  };
}

const get = async (s: DocumentsSetup, user: { email: string }, url: string) => {
  const { auth } = await signIn(s.app, user);
  return request(s.app).get(url).set(auth);
};

describe('GET /api/employees/:id/documents', () => {
  it('lists the history of an employee, newest first, with pagination', async () => {
    const { s, art, course, medical } = await withDocuments();
    const res = await get(s, s.admin, `/api/employees/${s.mine.id}/documents`);
    expect(res.status).toBe(200);
    expect(res.body.meta).toMatchObject({ total: 3, page: 1 });
    expect(res.body.data.map((d: { id: string }) => d.id)).toEqual([medical.id, course.id, art.id]);
    const paged = await get(s, s.admin, `/api/employees/${s.mine.id}/documents?limit=1&page=2`);
    expect(paged.body.data.map((d: { id: string }) => d.id)).toEqual([course.id]);
    expect(paged.body.meta.totalPages).toBe(3);
  });

  it('filters by status and by document type', async () => {
    const { s, art, course } = await withDocuments();
    const base = `/api/employees/${s.mine.id}/documents`;
    const approved = await get(s, s.admin, `${base}?status=APPROVED`);
    // art -> PENDING_REVIEW; course (no review) and medical type (reviewed) -> only course.
    expect(approved.body.data.map((d: { id: string }) => d.id)).toEqual([course.id]);
    const byType = await get(s, s.admin, `${base}?documentTypeId=${s.types.art.id}`);
    expect(byType.body.data.map((d: { id: string }) => d.id)).toEqual([art.id]);
  });

  it('is readable by every human role, with metadata only for VIEWER and no hash', async () => {
    const { s } = await withDocuments();
    const own = `/api/employees/${s.mine.id}/documents`;
    for (const user of [s.admin, s.hse, s.sergio, s.viewer]) {
      const res = await get(s, user, own);
      expect(res.status).toBe(200);
      expect(res.body.meta.total).toBe(3);
    }
    const viewer = await get(s, s.viewer, own);
    expect(JSON.stringify(viewer.body)).not.toContain('sha256');
    const admin = await get(s, s.admin, own);
    expect(
      admin.body.data.some((d: { sha256?: string }) => /^[0-9a-f]{64}$/.test(d.sha256 ?? '')),
    ).toBe(true);
    expect(JSON.stringify(admin.body)).not.toContain('fileKey');
  });

  it('shows the medical result and the rejection reason to ADMIN, HSE and the SUPERVISOR, never to VIEWER', async () => {
    const { s, art, medical } = await withDocuments();
    await db.employeeDocument.update({
      where: { id: art.id },
      data: { status: 'REJECTED', rejectionReason: 'Foto borrosa', reviewedById: s.hse.id },
    });
    const own = `/api/employees/${s.mine.id}/documents`;
    type Row = { id: string; medicalResult?: string | null; rejectionReason?: string | null };
    const byId = (body: { data: Row[] }) => new Map(body.data.map((d) => [d.id, d]));

    for (const user of [s.admin, s.hse, s.sergio]) {
      const rows = byId((await get(s, user, own)).body);
      expect(rows.get(medical.id)?.medicalResult).toBe('FIT');
      expect(rows.get(art.id)?.rejectionReason).toBe('Foto borrosa');
    }

    const viewer = await get(s, s.viewer, own);
    expect(viewer.body.meta.total).toBe(3);
    for (const row of viewer.body.data as Row[]) {
      expect(row).not.toHaveProperty('medicalResult');
      expect(row).not.toHaveProperty('rejectionReason');
    }
    expect(JSON.stringify(viewer.body)).not.toContain('Foto borrosa');
  });

  it('hides the rejection reason of company documents from VIEWER too', async () => {
    const { s, company } = await withDocuments();
    await db.companyDocument.update({
      where: { id: company.id },
      data: { status: 'REJECTED', rejectionReason: 'Póliza vencida', reviewedById: s.hse.id },
    });
    const admin = await get(s, s.admin, '/api/company-documents');
    expect(admin.body.data[0].rejectionReason).toBe('Póliza vencida');
    const viewer = await get(s, s.viewer, '/api/company-documents');
    expect(viewer.body.data[0].id).toBe(company.id);
    expect(viewer.body.data[0]).not.toHaveProperty('rejectionReason');
    expect(viewer.body.data[0]).not.toHaveProperty('medicalResult');
  });

  it("answers 404 to a SUPERVISOR asking for another crew's employee", async () => {
    const { s } = await withDocuments();
    const other = await get(s, s.silvia, `/api/employees/${s.mine.id}/documents`);
    expect(other.status).toBe(404);
    const unknown = await get(
      s,
      s.sergio,
      '/api/employees/3f2b6d0e-0000-4000-8000-000000000009/documents',
    );
    expect({ ...other.body.error, requestId: '' }).toEqual({
      ...unknown.body.error,
      requestId: '',
    });
  });

  it('rejects unknown filters with 400', async () => {
    const { s } = await withDocuments();
    const res = await get(s, s.admin, `/api/employees/${s.mine.id}/documents?status=DONE`);
    expect(res.status).toBe(400);
  });
});

describe('GET /api/employee-documents/:id/download', () => {
  it('issues a 5-minute presigned link with a generated, ASCII-safe download name', async () => {
    const { s, art } = await withDocuments();
    const res = await get(s, s.admin, `/api/employee-documents/${art.id}/download`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ url: expect.any(String), expiresIn: DOWNLOAD_LINK_SECONDS });
    expect(DOWNLOAD_LINK_SECONDS).toBe(300);

    const row = await db.employeeDocument.findUniqueOrThrow({ where: { id: art.id } });
    expect(s.storage.presigned).toEqual([
      {
        key: row.fileKey,
        expiresInSeconds: 300,
        downloadFileName: `seguro-art-${s.mine.fileNumber.toLowerCase()}.png`,
        contentType: 'image/png',
      },
    ]);
    expect(s.storage.presigned[0]?.downloadFileName).toMatch(/^[a-z0-9.-]+$/);
  });

  it('audits every issued link (the personal-data access trail)', async () => {
    const { s, art } = await withDocuments();
    await get(s, s.hse, `/api/employee-documents/${art.id}/download`);
    const log = await db.auditLog.findFirstOrThrow({
      where: { action: 'EMPLOYEE_DOCUMENT_DOWNLOAD_LINK_ISSUED' },
    });
    expect(log).toMatchObject({ actorUserId: s.hse.id, entityId: art.id });
    expect(JSON.stringify(log)).not.toContain('fileKey');
    expect(JSON.stringify(log)).not.toContain('https://');
  });

  it('lets ADMIN, HSE and the supervisor of the crew download; VIEWER gets 403', async () => {
    const { s, art } = await withDocuments();
    const url = `/api/employee-documents/${art.id}/download`;
    for (const user of [s.admin, s.hse, s.sergio]) {
      expect((await get(s, user, url)).status).toBe(200);
    }
    const viewer = await get(s, s.viewer, url);
    expect(viewer.status).toBe(403);
    expect(viewer.body.error.code).toBe('FORBIDDEN');
    // Another supervisor: 404, the document is not theirs to know about.
    const other = await get(s, s.silvia, url);
    expect(other.status).toBe(404);
    expect(s.storage.presigned).toHaveLength(3);
  });

  it('answers 404 DOCUMENT_HAS_NO_FILE for a medical document', async () => {
    const { s, medical } = await withDocuments();
    const res = await get(s, s.admin, `/api/employee-documents/${medical.id}/download`);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('DOCUMENT_HAS_NO_FILE');
    expect(s.storage.presigned).toHaveLength(0);
  });

  it('answers 404 for an unknown id and 400 for a malformed one', async () => {
    const { s } = await withDocuments();
    const unknown = await get(
      s,
      s.admin,
      '/api/employee-documents/3f2b6d0e-0000-4000-8000-000000000009/download',
    );
    expect(unknown.status).toBe(404);
    const bad = await get(s, s.admin, '/api/employee-documents/not-a-uuid/download');
    expect(bad.status).toBe(400);
  });

  it('does not issue a link when the audit write fails (no unaudited access)', async () => {
    const { s, art } = await withDocuments();
    // Sign in first: the login itself writes to the audit table.
    const { auth } = await signIn(s.app, s.admin);
    await db.$executeRawUnsafe('ALTER TABLE "AuditLog" RENAME TO "AuditLog_off"');
    try {
      const res = await request(s.app).get(`/api/employee-documents/${art.id}/download`).set(auth);
      expect(res.status).toBe(500);
      expect(s.storage.presigned).toHaveLength(0);
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE "AuditLog_off" RENAME TO "AuditLog"');
    }
  });
});

describe('GET /api/company-documents/:id/download', () => {
  it('issues a link for ADMIN and HSE; SUPERVISOR and VIEWER get 403', async () => {
    const { s, company } = await withDocuments();
    const url = `/api/company-documents/${company.id}/download`;
    for (const user of [s.admin, s.hse]) {
      const res = await get(s, user, url);
      expect(res.status).toBe(200);
      expect(res.body.expiresIn).toBe(300);
    }
    for (const user of [s.sergio, s.viewer]) {
      expect((await get(s, user, url)).status).toBe(403);
    }
    expect(s.storage.presigned[0]).toMatchObject({
      contentType: 'application/pdf',
      downloadFileName: 'poliza-de-la-empresa-2026-12-01.pdf',
    });
    const log = await db.auditLog.findFirst({
      where: { action: 'COMPANY_DOCUMENT_DOWNLOAD_LINK_ISSUED' },
    });
    expect(log?.entityId).toBe(company.id);
  });

  it('does not mix the two kinds of document: an employee document id is 404 here', async () => {
    const { s, art } = await withDocuments();
    const res = await get(s, s.admin, `/api/company-documents/${art.id}/download`);
    expect(res.status).toBe(404);
  });
});
