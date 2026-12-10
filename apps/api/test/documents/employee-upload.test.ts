import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MAX_UPLOAD_BYTES } from '@obrador/shared';
import { createUploadSlots, MAX_UPLOAD_REQUEST_BYTES } from '../../src/files/upload-gate.js';
import { signIn } from '../support/api.js';
import { HEIC_BYTES, JPEG_BYTES, PDF_BYTES, PNG_BYTES } from '../support/files.js';
import { setupDocuments, TODAY_BA, upload, type DocumentsSetup } from '../support/documents.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);

const pdf = { buffer: PDF_BYTES };

describe('POST /api/employees/:id/documents', () => {
  it('stores the file first, then the row: detected type, size, SHA-256 and a UUID key', async () => {
    const s = await setupDocuments();
    const res = await upload(s.app, s.admin, `/api/employees/${s.mine.id}/documents`, {
      file: { buffer: PNG_BYTES, filename: 'mi-dni-real.pdf', contentType: 'application/pdf' },
      fields: { documentTypeId: s.types.art.id, issueDate: '2026-12-01' },
    });

    expect(res.status).toBe(201);
    const { document } = res.body;
    // The declared name and mimetype lied: the stored type comes from the bytes.
    expect(document).toMatchObject({
      employeeId: s.mine.id,
      documentTypeId: s.types.art.id,
      scope: 'EMPLOYEE',
      hasFile: true,
      mimeType: 'image/png',
      sizeBytes: PNG_BYTES.length,
      issueDate: '2026-12-01',
      expiryDate: '2027-11-30', // 365 days, the issue day included
      medicalResult: null,
      status: 'PENDING_REVIEW',
      uploadedById: s.admin.id,
      reviewedById: null,
    });
    expect(document.sha256).toMatch(/^[0-9a-f]{64}$/);
    // The storage key and the original filename never reach the client.
    expect(JSON.stringify(res.body)).not.toContain('fileKey');
    expect(JSON.stringify(res.body)).not.toContain('mi-dni-real');

    const row = await db.employeeDocument.findUniqueOrThrow({ where: { id: document.id } });
    expect(row.fileKey).toMatch(new RegExp(`^${s.admin.organizationId}/[0-9a-f-]{36}$`));
    expect(row.fileKey).not.toContain('mi-dni-real');
    const stored = s.storage.objects.get(row.fileKey as string);
    expect(stored?.contentType).toBe('image/png');
    expect(stored?.body.equals(PNG_BYTES)).toBe(true);
  });

  it('accepts PDF and JPEG', async () => {
    const s = await setupDocuments();
    for (const [buffer, mimeType] of [
      [PDF_BYTES, 'application/pdf'],
      [JPEG_BYTES, 'image/jpeg'],
    ] as const) {
      const res = await upload(s.app, s.admin, `/api/employees/${s.mine.id}/documents`, {
        file: { buffer },
        fields: { documentTypeId: s.types.art.id, issueDate: '2026-12-01' },
      });
      expect(res.status).toBe(201);
      expect(res.body.document.mimeType).toBe(mimeType);
    }
  });

  it('exposes the SHA-256 only to ADMIN and HSE', async () => {
    const s = await setupDocuments();
    const path = `/api/employees/${s.mine.id}/documents`;
    const fields = { documentTypeId: s.types.art.id, issueDate: '2026-12-01' };
    const byHse = await upload(s.app, s.hse, path, { file: pdf, fields });
    const bySergio = await upload(s.app, s.sergio, path, { file: pdf, fields });
    expect(byHse.body.document.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(bySergio.status).toBe(201);
    expect(bySergio.body.document).not.toHaveProperty('sha256');
  });

  describe('file validation', () => {
    const attempt = async (file: { buffer: Buffer } | null, existing?: DocumentsSetup) => {
      const s = existing ?? (await setupDocuments());
      const res = await upload(s.app, s.admin, `/api/employees/${s.mine.id}/documents`, {
        file,
        fields: { documentTypeId: s.types.art.id, issueDate: '2026-12-01' },
      });
      return { s, res };
    };

    it('rejects an unknown format with 415 and stores nothing', async () => {
      const { s, res } = await attempt({ buffer: Buffer.from('MZ\x90\x00 pretend exe') });
      expect(res.status).toBe(415);
      expect(res.body.error.code).toBe('UNSUPPORTED_FILE_TYPE');
      expect(s.storage.objects.size).toBe(0);
      expect(await db.employeeDocument.count()).toBe(0);
    });

    it('rejects a HEIC photo with 415 and the iPhone hint', async () => {
      const { res } = await attempt({ buffer: HEIC_BYTES });
      expect(res.status).toBe(415);
      expect(res.body.error.code).toBe('UNSUPPORTED_FILE_TYPE');
      expect(res.body.error.message).toContain('iPhone');
    });

    it('rejects a file over 10 MB with 413 FILE_TOO_LARGE', async () => {
      const big = Buffer.concat([PDF_BYTES, Buffer.alloc(MAX_UPLOAD_BYTES)]);
      const { s, res } = await attempt({ buffer: big });
      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('FILE_TOO_LARGE');
      expect(s.storage.objects.size).toBe(0);
    });

    it('accepts a file of exactly 10 MB', async () => {
      const exact = Buffer.concat([PDF_BYTES, Buffer.alloc(MAX_UPLOAD_BYTES - PDF_BYTES.length)]);
      const { res } = await attempt({ buffer: exact });
      expect(res.status).toBe(201);
      expect(res.body.document.sizeBytes).toBe(MAX_UPLOAD_BYTES);
    });

    it('requires a file for a non-medical type (400 FILE_REQUIRED) and rejects an empty one', async () => {
      const missing = await attempt(null);
      expect(missing.res.status).toBe(400);
      expect(missing.res.body.error.code).toBe('FILE_REQUIRED');
      const empty = await attempt({ buffer: Buffer.alloc(0) }, missing.s);
      expect(empty.res.status).toBe(400);
      expect(empty.res.body.error.code).toBe('FILE_EMPTY');
    });

    it('rejects a second file and a file under another field name with 400', async () => {
      const s = await setupDocuments();
      const { auth } = await signIn(s.app, s.admin);
      const two = await request(s.app)
        .post(`/api/employees/${s.mine.id}/documents`)
        .set(auth)
        .field('documentTypeId', s.types.art.id)
        .field('issueDate', '2026-12-01')
        .attach('file', PDF_BYTES, 'a.pdf')
        .attach('file', PDF_BYTES, 'b.pdf');
      expect(two.status).toBe(400);
      const wrongName = await request(s.app)
        .post(`/api/employees/${s.mine.id}/documents`)
        .set(auth)
        .field('documentTypeId', s.types.art.id)
        .field('issueDate', '2026-12-01')
        .attach('document', PDF_BYTES, 'a.pdf');
      expect(wrongName.status).toBe(400);
      expect(s.storage.objects.size).toBe(0);
    });
  });

  describe('form fields', () => {
    it('rejects unknown fields (no mass assignment) and invalid values with 400', async () => {
      const s = await setupDocuments();
      const path = `/api/employees/${s.mine.id}/documents`;
      const base = { documentTypeId: s.types.art.id, issueDate: '2026-12-01' };
      for (const bad of [
        { ...base, status: 'APPROVED' },
        { ...base, uploadedById: s.hse.id },
        { ...base, organizationId: s.hse.organizationId },
        { ...base, issueDate: 'yesterday' },
        { documentTypeId: 'nope', issueDate: '2026-12-01' },
      ]) {
        const res = await upload(s.app, s.admin, path, { file: pdf, fields: bad });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      }
      expect(s.storage.objects.size).toBe(0);
    });
  });

  describe('document type rules', () => {
    it('answers 404 for a type that does not exist', async () => {
      const s = await setupDocuments();
      const res = await upload(s.app, s.admin, `/api/employees/${s.mine.id}/documents`, {
        file: pdf,
        fields: {
          documentTypeId: '3f2b6d0e-0000-4000-8000-000000000009',
          issueDate: '2026-12-01',
        },
      });
      expect(res.status).toBe(404);
    });

    it('rejects an inactive type (422 DOCUMENT_TYPE_INACTIVE)', async () => {
      const s = await setupDocuments();
      await db.documentType.update({ where: { id: s.types.art.id }, data: { active: false } });
      const res = await upload(s.app, s.admin, `/api/employees/${s.mine.id}/documents`, {
        file: pdf,
        fields: { documentTypeId: s.types.art.id, issueDate: '2026-12-01' },
      });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('DOCUMENT_TYPE_INACTIVE');
    });

    it('rejects a company type for an employee (422 DOCUMENT_TYPE_SCOPE_MISMATCH)', async () => {
      const s = await setupDocuments();
      const res = await upload(s.app, s.admin, `/api/employees/${s.mine.id}/documents`, {
        file: pdf,
        fields: { documentTypeId: s.types.company.id, issueDate: '2026-12-01' },
      });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('DOCUMENT_TYPE_SCOPE_MISMATCH');
    });

    it('rejects an inactive employee (409 EMPLOYEE_INACTIVE)', async () => {
      const s = await setupDocuments();
      await db.employee.update({ where: { id: s.mine.id }, data: { active: false } });
      const res = await upload(s.app, s.admin, `/api/employees/${s.mine.id}/documents`, {
        file: pdf,
        fields: { documentTypeId: s.types.art.id, issueDate: '2026-12-01' },
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('EMPLOYEE_INACTIVE');
      expect(s.storage.objects.size).toBe(0);
    });
  });

  describe('medical documents (no file, only the result)', () => {
    const fields = (s: { types: { medical: { id: string } } }, extra = {}) => ({
      documentTypeId: s.types.medical.id,
      issueDate: '2026-12-01',
      ...extra,
    });

    it('stores the result and the dates, with no file at all', async () => {
      const s = await setupDocuments();
      const res = await upload(s.app, s.hse, `/api/employees/${s.mine.id}/documents`, {
        fields: fields(s, { medicalResult: 'UNFIT' }),
      });
      expect(res.status).toBe(201);
      expect(res.body.document).toMatchObject({
        hasFile: false,
        mimeType: null,
        sizeBytes: null,
        sha256: null,
        medicalResult: 'UNFIT',
        expiryDate: '2027-11-30', // 365 days, the issue day included
      });
      expect(s.storage.objects.size).toBe(0);
      const row = await db.employeeDocument.findFirstOrThrow();
      expect(row).toMatchObject({ fileKey: null, mimeType: null, sizeBytes: null, sha256: null });
    });

    it('requires the result (422 MEDICAL_RESULT_REQUIRED)', async () => {
      const s = await setupDocuments();
      const res = await upload(s.app, s.hse, `/api/employees/${s.mine.id}/documents`, {
        fields: fields(s),
      });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('MEDICAL_RESULT_REQUIRED');
    });

    it('refuses a file even with a valid PDF (422 FILE_NOT_ALLOWED_FOR_MEDICAL_TYPE)', async () => {
      const s = await setupDocuments();
      const res = await upload(s.app, s.hse, `/api/employees/${s.mine.id}/documents`, {
        file: pdf,
        fields: fields(s, { medicalResult: 'FIT' }),
      });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('FILE_NOT_ALLOWED_FOR_MEDICAL_TYPE');
      expect(s.storage.objects.size).toBe(0);
      expect(await db.employeeDocument.count()).toBe(0);
    });

    it('treats an empty file part as no file (a form that always sends the field)', async () => {
      const s = await setupDocuments();
      const res = await upload(s.app, s.hse, `/api/employees/${s.mine.id}/documents`, {
        file: { buffer: Buffer.alloc(0) },
        fields: fields(s, { medicalResult: 'FIT' }),
      });
      expect(res.status).toBe(201);
      expect(res.body.document).toMatchObject({ hasFile: false, medicalResult: 'FIT' });
      expect(s.storage.objects.size).toBe(0);
    });

    it('forbids a medical result on a non-medical type (422 MEDICAL_RESULT_NOT_ALLOWED)', async () => {
      const s = await setupDocuments();
      const res = await upload(s.app, s.hse, `/api/employees/${s.mine.id}/documents`, {
        file: pdf,
        fields: { documentTypeId: s.types.art.id, issueDate: '2026-12-01', medicalResult: 'FIT' },
      });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('MEDICAL_RESULT_NOT_ALLOWED');
    });
  });

  describe('dates', () => {
    const send = async (
      s: DocumentsSetup,
      fields: Record<string, string>,
      typeKey: 'art' | 'license' | 'course' = 'art',
    ) => {
      const res = await upload(s.app, s.admin, `/api/employees/${s.mine.id}/documents`, {
        file: pdf,
        fields: { documentTypeId: s.types[typeKey].id, ...fields },
      });
      return res;
    };

    it('uses the organization time zone for "today": 23:30 in Buenos Aires is still the 9th', async () => {
      const s = await setupDocuments();
      // The clock says 2026-12-10T02:30Z: UTC already is the 10th, Buenos Aires is not.
      const tenth = await send(s, { issueDate: '2026-12-10' });
      expect(tenth.status).toBe(422);
      expect(tenth.body.error.code).toBe('ISSUE_DATE_IN_FUTURE');
      const ninth = await send(s, { issueDate: TODAY_BA });
      expect(ninth.status).toBe(201);
    });

    it('follows a different organization time zone', async () => {
      const s = await setupDocuments();
      await db.organization.update({
        where: { id: s.admin.organizationId },
        data: { timezone: 'Asia/Tokyo' },
      });
      // Tokyo is UTC+9: at 02:30Z it is already 11:30 of the 10th.
      const res = await upload(s.app, s.admin, `/api/employees/${s.mine.id}/documents`, {
        file: pdf,
        fields: { documentTypeId: s.types.art.id, issueDate: '2026-12-10' },
      });
      expect(res.status).toBe(201);
    });

    it('computes the expiry from the default validity, and an explicit one wins', async () => {
      const s = await setupDocuments();
      const computed = await send(s, { issueDate: '2026-12-01' });
      // 365 days of validity, the issue day included.
      expect(computed.body.document.expiryDate).toBe('2027-11-30');
      const explicit = await send(s, { issueDate: '2026-12-01', expiryDate: '2026-12-31' });
      expect(explicit.body.document.expiryDate).toBe('2026-12-31');
    });

    it('requires an expiry when the type has no default validity', async () => {
      const s = await setupDocuments();
      const missing = await send(s, { issueDate: '2026-12-01' }, 'license');
      expect(missing.status).toBe(422);
      expect(missing.body.error.code).toBe('EXPIRY_DATE_REQUIRED');
      const given = await send(s, { issueDate: '2026-12-01', expiryDate: '2030-01-01' }, 'license');
      expect(given.status).toBe(201);
    });

    it('creates a document that is already past its expiry directly as EXPIRED', async () => {
      const s = await setupDocuments();
      // Today (Buenos Aires) is 2026-12-09: an expiry of the 8th is in the past.
      const past = await send(s, { issueDate: '2026-11-01', expiryDate: '2026-12-08' });
      expect(past.status).toBe(201);
      expect(past.body.document).toMatchObject({
        status: 'EXPIRED',
        reviewedById: null,
        reviewedAt: null,
      });
      // The expiry date is valid THROUGH that day: expiring today is still alive.
      const today = await send(s, { issueDate: '2026-11-01', expiryDate: TODAY_BA });
      expect(today.body.document.status).toBe('PENDING_REVIEW');
      const noReview = await send(s, { issueDate: '2026-11-01', expiryDate: TODAY_BA }, 'course');
      expect(noReview.body.document.status).toBe('APPROVED');
      const pastNoReview = await send(
        s,
        { issueDate: '2026-11-01', expiryDate: '2026-12-08' },
        'course',
      );
      expect(pastNoReview.body.document.status).toBe('EXPIRED');
    });

    it('rejects an expiry before the issue date', async () => {
      const s = await setupDocuments();
      const res = await send(s, { issueDate: '2026-12-05', expiryDate: '2026-12-04' });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('EXPIRY_BEFORE_ISSUE');
    });
  });

  describe('initial status', () => {
    const statusFor = async (
      s: DocumentsSetup,
      who: 'admin' | 'hse' | 'sergio',
      typeKey: 'art' | 'course',
    ): Promise<string> => {
      const res = await upload(s.app, s[who], `/api/employees/${s.mine.id}/documents`, {
        file: pdf,
        fields: { documentTypeId: s.types[typeKey].id, issueDate: '2026-12-01' },
      });
      expect(res.status).toBe(201);
      return res.body.document.status;
    };

    it('follows requiresReview for ADMIN and HSE (APPROVED has no reviewer)', async () => {
      const s = await setupDocuments();
      expect(await statusFor(s, 'admin', 'art')).toBe('PENDING_REVIEW');
      expect(await statusFor(s, 'hse', 'course')).toBe('APPROVED');
      const row = await db.employeeDocument.findFirstOrThrow();
      expect(row.reviewedById).toBeNull();
      expect(row.reviewedAt).toBeNull();
    });

    it('is always PENDING_REVIEW for a SUPERVISOR, even for a type that needs no review', async () => {
      const s = await setupDocuments();
      expect(await statusFor(s, 'sergio', 'course')).toBe('PENDING_REVIEW');
    });
  });

  describe('permissions and crew scope', () => {
    const fieldsFor = (s: { types: { art: { id: string } } }) => ({
      documentTypeId: s.types.art.id,
      issueDate: '2026-12-01',
    });

    it('lets a SUPERVISOR upload for their own crew only (404 for others, nothing stored)', async () => {
      const s = await setupDocuments();
      const own = await upload(s.app, s.sergio, `/api/employees/${s.mine.id}/documents`, {
        file: pdf,
        fields: fieldsFor(s),
      });
      expect(own.status).toBe(201);
      const other = await upload(s.app, s.sergio, `/api/employees/${s.hers.id}/documents`, {
        file: pdf,
        fields: fieldsFor(s),
      });
      expect(other.status).toBe(404);
      expect(other.body.error.code).toBe('NOT_FOUND');
      expect(s.storage.objects.size).toBe(1);
      expect(await db.employeeDocument.count()).toBe(1);
    });

    it('forbids VIEWER (403) before reading the file', async () => {
      const s = await setupDocuments();
      const res = await upload(s.app, s.viewer, `/api/employees/${s.mine.id}/documents`, {
        file: pdf,
        fields: fieldsFor(s),
      });
      expect(res.status).toBe(403);
      expect(s.storage.objects.size).toBe(0);
    });

    it('requires a session (401)', async () => {
      const s = await setupDocuments();
      const res = await request(s.app)
        .post(`/api/employees/${s.mine.id}/documents`)
        .field('documentTypeId', s.types.art.id)
        .attach('file', PDF_BYTES, 'a.pdf');
      expect(res.status).toBe(401);
    });
  });

  it('audits the upload without file contents or personal data', async () => {
    const s = await setupDocuments();
    const res = await upload(s.app, s.admin, `/api/employees/${s.mine.id}/documents`, {
      file: pdf,
      fields: { documentTypeId: s.types.art.id, issueDate: '2026-12-01' },
    });
    const log = await db.auditLog.findFirstOrThrow({
      where: { action: 'EMPLOYEE_DOCUMENT_UPLOADED' },
    });
    expect(log).toMatchObject({
      organizationId: s.admin.organizationId,
      actorUserId: s.admin.id,
      entityType: 'EmployeeDocument',
      entityId: res.body.document.id,
    });
    expect(log.after).toMatchObject({
      employeeId: s.mine.id,
      documentTypeId: s.types.art.id,
      status: 'PENDING_REVIEW',
      sizeBytes: PDF_BYTES.length,
      mimeType: 'application/pdf',
    });
    const dump = JSON.stringify(log);
    expect(dump).not.toContain(s.mine.cuil);
    expect(dump).not.toContain(s.mine.dni);
    expect(dump).not.toContain('fileKey');
    expect(dump).not.toContain('sha256');
  });
});

describe('upload concurrency and declared size', () => {
  const path = (s: DocumentsSetup) => `/api/employees/${s.mine.id}/documents`;
  const fields = (s: DocumentsSetup) => ({
    documentTypeId: s.types.art.id,
    issueDate: '2026-12-01',
  });

  it('answers 503 UPLOADS_BUSY while every upload slot is taken, and works once one frees up', async () => {
    const uploadSlots = createUploadSlots(2);
    const s = await setupDocuments({ uploadSlots });
    const held = [uploadSlots.tryAcquire(), uploadSlots.tryAcquire()];

    const busy = await upload(s.app, s.admin, path(s), { file: pdf, fields: fields(s) });
    expect(busy.status).toBe(503);
    expect(busy.body.error.code).toBe('UPLOADS_BUSY');
    expect(busy.headers['retry-after']).toBe('5');
    expect(s.storage.objects.size).toBe(0);
    expect(await db.employeeDocument.count()).toBe(0);

    held[0]?.();
    const ok = await upload(s.app, s.admin, path(s), { file: pdf, fields: fields(s) });
    expect(ok.status).toBe(201);
    held[1]?.();
    expect(uploadSlots.inFlight()).toBe(0);
  });

  it('answers 429 to a user who already holds their share of slots, while others still upload', async () => {
    const uploadSlots = createUploadSlots(4, 1);
    const s = await setupDocuments({ uploadSlots });
    const held = uploadSlots.tryAcquire(s.admin.id);

    const mine = await upload(s.app, s.admin, path(s), { file: pdf, fields: fields(s) });
    expect(mine.status).toBe(429);
    expect(mine.body.error.code).toBe('UPLOADS_IN_PROGRESS');
    expect(mine.headers['retry-after']).toBe('5');
    expect(s.storage.objects.size).toBe(0);

    const other = await upload(s.app, s.hse, path(s), { file: pdf, fields: fields(s) });
    expect(other.status).toBe(201);
    held?.();
    expect(uploadSlots.inFlight()).toBe(0);
  });

  it('frees the slot after a failed upload too', async () => {
    const uploadSlots = createUploadSlots(1);
    const s = await setupDocuments({ uploadSlots });
    const bad = await upload(s.app, s.admin, path(s), {
      file: { buffer: Buffer.from('not a pdf') },
      fields: fields(s),
    });
    expect(bad.status).toBe(415);
    expect(uploadSlots.inFlight()).toBe(0);
    const ok = await upload(s.app, s.admin, path(s), { file: pdf, fields: fields(s) });
    expect(ok.status).toBe(201);
  });

  it('refuses a declared Content-Length above the limit before reading the body (413)', async () => {
    const s = await setupDocuments();
    const { accessToken } = await signIn(s.app, s.admin);
    const server = s.app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      // Only the headers are sent: the answer must come without waiting for 10 MB of body.
      const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest({
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: path(s),
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'multipart/form-data; boundary=x',
            'Content-Length': String(MAX_UPLOAD_REQUEST_BYTES + 1),
          },
        });
        req.on('response', (res) => {
          let body = '';
          res.on('data', (chunk: Buffer) => (body += chunk.toString()));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on('error', reject);
        req.flushHeaders();
      });
      expect(answer.status).toBe(413);
      expect(JSON.parse(answer.body).error.code).toBe('FILE_TOO_LARGE');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
