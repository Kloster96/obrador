import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createFakeStorage } from '../../src/storage/fake-storage.js';
import { createTestUser } from '../support/auth-helpers.js';
import { signIn } from '../support/api.js';
import { PDF_BYTES } from '../support/files.js';
import { NOW, setupDocuments, type DocumentsSetup } from '../support/documents.js';
import { createTestDocumentType, createTestEmployee } from '../support/factories.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);

interface Send {
  user: { email: string };
  path: string;
  fields: Record<string, string>;
  key?: string;
  file?: boolean;
}

/** One upload as `user`, with an optional Idempotency-Key header. */
async function send(
  s: Pick<DocumentsSetup, 'app'>,
  { user, path, fields, key, file = true }: Send,
) {
  const { auth } = await signIn(s.app, user);
  let req = request(s.app).post(path).set(auth);
  if (key !== undefined) req = req.set('Idempotency-Key', key);
  for (const [name, value] of Object.entries(fields)) req = req.field(name, value);
  if (file)
    req = req.attach('file', PDF_BYTES, { filename: 'a.pdf', contentType: 'application/pdf' });
  return req;
}

const employeeUpload = (s: DocumentsSetup, key?: string, overrides: Partial<Send> = {}): Send => ({
  user: s.admin,
  path: `/api/employees/${s.mine.id}/documents`,
  fields: { documentTypeId: s.types.art.id, issueDate: '2026-12-01' },
  ...(key === undefined ? {} : { key }),
  ...overrides,
});
const companyUpload = (s: DocumentsSetup, key?: string): Send => ({
  user: s.admin,
  path: '/api/company-documents',
  fields: { documentTypeId: s.types.company.id, issueDate: '2026-12-01' },
  ...(key === undefined ? {} : { key }),
});

describe('Idempotency-Key on uploads', () => {
  it('replays a retried upload: same document and status, no second row, no second put', async () => {
    const s = await setupDocuments();
    const key = randomUUID();
    const first = await send(s, employeeUpload(s, key));
    expect(first.status).toBe(201);

    const retry = await send(s, employeeUpload(s, key));

    expect(retry.status).toBe(201);
    expect(retry.body.document).toEqual(first.body.document);
    expect(await db.employeeDocument.count()).toBe(1);
    expect(s.storage.objects.size).toBe(1);
    expect(await db.auditLog.count({ where: { action: 'EMPLOYEE_DOCUMENT_UPLOADED' } })).toBe(1);
  });

  it('returns the CURRENT status of the original document on a late retry', async () => {
    const s = await setupDocuments();
    const key = randomUUID();
    const first = await send(s, employeeUpload(s, key));
    await db.employeeDocument.update({
      where: { id: first.body.document.id },
      data: { status: 'APPROVED', reviewedById: s.hse.id, approvedAt: NOW },
    });
    const retry = await send(s, employeeUpload(s, key));
    expect(retry.status).toBe(201);
    expect(retry.body.document).toMatchObject({ id: first.body.document.id, status: 'APPROVED' });
  });

  it('replays company and medical (no file) uploads too', async () => {
    const s = await setupDocuments();
    const key = randomUUID();
    const company = await send(s, companyUpload(s, key));
    const again = await send(s, companyUpload(s, key));
    expect(again.body.document.id).toBe(company.body.document.id);
    expect(await db.companyDocument.count()).toBe(1);

    const medical = employeeUpload(s, randomUUID(), {
      fields: { documentTypeId: s.types.medical.id, issueDate: '2026-12-01', medicalResult: 'FIT' },
      file: false,
    });
    const m1 = await send(s, medical);
    const m2 = await send(s, medical);
    expect(m1.status).toBe(201);
    expect(m2.body.document.id).toBe(m1.body.document.id);
    expect(await db.employeeDocument.count()).toBe(1);
  });

  it('keeps keys per user: the same key from another user is a different upload', async () => {
    const s = await setupDocuments();
    const key = randomUUID();
    const admin = await send(s, employeeUpload(s, key));
    const hse = await send(s, employeeUpload(s, key, { user: s.hse }));
    expect(hse.status).toBe(201);
    expect(hse.body.document.id).not.toBe(admin.body.document.id);
    expect(await db.employeeDocument.count()).toBe(2);
  });

  it('keeps keys per organization: the same key in another organization is a different upload', async () => {
    const s = await setupDocuments();
    const key = randomUUID();
    await send(s, employeeUpload(s, key));
    const other = await createTestUser(db, { label: 'otra' });
    const employee = await createTestEmployee(db, { organizationId: other.organizationId });
    const type = await createTestDocumentType(db, {
      organizationId: other.organizationId,
      defaultValidityDays: 30,
    });
    const res = await send(s, {
      user: other,
      path: `/api/employees/${employee.id}/documents`,
      fields: { documentTypeId: type.id, issueDate: '2026-12-01' },
      key,
    });
    expect(res.status).toBe(201);
    expect(await db.employeeDocument.count()).toBe(2);
  });

  it('refuses the same key for another target with 422 IDEMPOTENCY_KEY_REUSED, never another resource', async () => {
    const s = await setupDocuments();
    const key = randomUUID();
    const first = await send(s, employeeUpload(s, key));
    const attempts = [
      employeeUpload(s, key, { path: `/api/employees/${s.hers.id}/documents` }),
      employeeUpload(s, key, {
        fields: { documentTypeId: s.types.course.id, issueDate: '2026-12-01' },
      }),
      companyUpload(s, key),
    ];
    for (const attempt of attempts) {
      const res = await send(s, attempt);
      expect(res.status, attempt.path).toBe(422);
      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(JSON.stringify(res.body)).not.toContain(first.body.document.id);
    }
    expect(await db.employeeDocument.count()).toBe(1);
    expect(await db.companyDocument.count()).toBe(0);
    expect(s.storage.objects.size).toBe(1);

    // And the other way round: a company key reused on an employee upload.
    const companyKey = randomUUID();
    await send(s, companyUpload(s, companyKey));
    const reused = await send(s, employeeUpload(s, companyKey));
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('rejects a key that is not a UUID with 400 INVALID_IDEMPOTENCY_KEY, before anything is stored', async () => {
    const s = await setupDocuments();
    for (const key of ['abc', '12345', `${randomUUID()}, ${randomUUID()}`]) {
      const res = await send(s, employeeUpload(s, key));
      expect(res.status, key).toBe(400);
      expect(res.body.error.code).toBe('INVALID_IDEMPOTENCY_KEY');
    }
    expect(s.storage.objects.size).toBe(0);
    expect(await db.employeeDocument.count()).toBe(0);
  });

  it('works as before without a key: two uploads are two documents', async () => {
    const s = await setupDocuments();
    await send(s, employeeUpload(s));
    await send(s, employeeUpload(s));
    expect(await db.employeeDocument.count()).toBe(2);
    const rows = await db.employeeDocument.findMany();
    expect(rows.map((r) => r.idempotencyKey)).toEqual([null, null]);
  });

  it('lets exactly one of two simultaneous same-key uploads create; the other gets it and its object is removed', async () => {
    // Both requests pass the "key already used?" check before either writes the row: each put
    // waits until the other one has arrived.
    const storage = createFakeStorage();
    const realPut = storage.put.bind(storage);
    let arrivals = 0;
    let bothArrived!: () => void;
    const both = new Promise<void>((resolve) => (bothArrived = resolve));
    storage.put = async (...args) => {
      arrivals += 1;
      if (arrivals === 2) bothArrived();
      await both;
      return realPut(...args);
    };
    const s = await setupDocuments({ storage });
    const key = randomUUID();

    const [a, b] = await Promise.all([
      send(s, employeeUpload(s, key)),
      send(s, employeeUpload(s, key)),
    ]);

    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body.document.id).toBe(b.body.document.id);
    expect(await db.employeeDocument.count()).toBe(1);
    expect(storage.deleted).toHaveLength(1);
    expect(storage.objects.size).toBe(1);
    const row = await db.employeeDocument.findFirstOrThrow();
    expect(storage.objects.has(row.fileKey as string)).toBe(true);
  });
});
