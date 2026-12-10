import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { signIn } from '../support/api.js';
import { PDF_BYTES } from '../support/files.js';
import { setupDocuments, upload } from '../support/documents.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);

const pdf = { buffer: PDF_BYTES };

describe('POST /api/company-documents', () => {
  it('creates an already expired company document directly as EXPIRED', async () => {
    const s = await setupDocuments();
    const res = await upload(s.app, s.hse, '/api/company-documents', {
      file: pdf,
      fields: {
        documentTypeId: s.types.company.id,
        issueDate: '2025-12-01',
        expiryDate: '2026-12-08',
      },
    });
    expect(res.status).toBe(201);
    expect(res.body.document.status).toBe('EXPIRED');
    const today = await upload(s.app, s.hse, '/api/company-documents', {
      file: pdf,
      fields: {
        documentTypeId: s.types.company.id,
        issueDate: '2025-12-01',
        expiryDate: '2026-12-09',
      },
    });
    expect(today.body.document.status).toBe('APPROVED');
  });

  it('stores a company document: key under the organization, auto-approved when no review is needed', async () => {
    const s = await setupDocuments();
    const res = await upload(s.app, s.hse, '/api/company-documents', {
      file: pdf,
      fields: { documentTypeId: s.types.company.id, issueDate: '2026-12-01' },
    });
    expect(res.status).toBe(201);
    expect(res.body.document).toMatchObject({
      employeeId: null,
      scope: 'COMPANY',
      hasFile: true,
      mimeType: 'application/pdf',
      status: 'APPROVED',
      expiryDate: '2027-11-30', // 365 days, the issue day included
      uploadedById: s.hse.id,
    });
    const row = await db.companyDocument.findFirstOrThrow();
    expect(row.fileKey).toMatch(new RegExp(`^${s.admin.organizationId}/[0-9a-f-]{36}$`));
    expect(JSON.stringify(res.body)).not.toContain('fileKey');
    const log = await db.auditLog.findFirstOrThrow({
      where: { action: 'COMPANY_DOCUMENT_UPLOADED' },
    });
    expect(log.entityId).toBe(res.body.document.id);
  });

  it('rejects an employee type (422 DOCUMENT_TYPE_SCOPE_MISMATCH)', async () => {
    const s = await setupDocuments();
    const res = await upload(s.app, s.hse, '/api/company-documents', {
      file: pdf,
      fields: { documentTypeId: s.types.art.id, issueDate: '2026-12-01' },
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('DOCUMENT_TYPE_SCOPE_MISMATCH');
  });

  it('rejects a missing file, a bad file and a medical result', async () => {
    const s = await setupDocuments();
    const fields = { documentTypeId: s.types.company.id, issueDate: '2026-12-01' };
    const none = await upload(s.app, s.hse, '/api/company-documents', { fields });
    expect(none.body.error.code).toBe('FILE_REQUIRED');
    const bad = await upload(s.app, s.hse, '/api/company-documents', {
      file: { buffer: Buffer.from('plain text') },
      fields,
    });
    expect(bad.status).toBe(415);
    const medical = await upload(s.app, s.hse, '/api/company-documents', {
      file: pdf,
      fields: { ...fields, medicalResult: 'FIT' },
    });
    expect(medical.body.error.code).toBe('MEDICAL_RESULT_NOT_ALLOWED');
    expect(s.storage.objects.size).toBe(0);
  });

  it('is limited to ADMIN and HSE: SUPERVISOR and VIEWER get 403', async () => {
    const s = await setupDocuments();
    for (const user of [s.sergio, s.viewer]) {
      const res = await upload(s.app, user, '/api/company-documents', {
        file: pdf,
        fields: { documentTypeId: s.types.company.id, issueDate: '2026-12-01' },
      });
      expect(res.status).toBe(403);
    }
    expect(await db.companyDocument.count()).toBe(0);
  });

  it('rate-limits uploads per user', async () => {
    const s = await setupDocuments({
      rateLimits: { uploadDocument: { windowMs: 60_000, limit: 2 } },
    });
    const send = (user: typeof s.admin) =>
      upload(s.app, user, '/api/company-documents', {
        file: pdf,
        fields: { documentTypeId: s.types.company.id, issueDate: '2026-12-01' },
      });
    expect((await send(s.admin)).status).toBe(201);
    expect((await send(s.admin)).status).toBe(201);
    const limited = await send(s.admin);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    // Keyed by user, not by IP: another user still gets through.
    expect((await send(s.hse)).status).toBe(201);
  });
});

describe('GET /api/company-documents', () => {
  it('lists with pagination and filters; every human role may read', async () => {
    const s = await setupDocuments();
    const fields = { documentTypeId: s.types.company.id, issueDate: '2026-12-01' };
    for (let i = 0; i < 3; i++)
      await upload(s.app, s.admin, '/api/company-documents', { file: pdf, fields });
    await db.companyDocument.updateMany({ data: {} });
    const first = await db.companyDocument.findFirstOrThrow();
    await db.companyDocument.update({ where: { id: first.id }, data: { status: 'REJECTED' } });

    for (const user of [s.admin, s.hse, s.sergio, s.viewer]) {
      const { auth } = await signIn(s.app, user);
      const res = await request(s.app).get('/api/company-documents?limit=2').set(auth);
      expect(res.status).toBe(200);
      expect(res.body.meta).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2 });
      expect(res.body.data).toHaveLength(2);
    }
    const { auth } = await signIn(s.app, s.viewer);
    const rejected = await request(s.app).get('/api/company-documents?status=REJECTED').set(auth);
    expect(rejected.body.data.map((d: { id: string }) => d.id)).toEqual([first.id]);
    const byType = await request(s.app)
      .get(`/api/company-documents?documentTypeId=${s.types.company.id}`)
      .set(auth);
    expect(byType.body.meta.total).toBe(3);
    const none = await request(s.app)
      .get(`/api/company-documents?documentTypeId=${s.types.art.id}`)
      .set(auth);
    expect(none.body.meta.total).toBe(0);
    // VIEWER sees metadata only, never the hash.
    expect(JSON.stringify(byType.body)).not.toContain('sha256');
  });
});
