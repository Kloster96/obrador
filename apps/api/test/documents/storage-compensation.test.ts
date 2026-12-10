import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PDF_BYTES } from '../support/files.js';
import { setupDocuments, upload } from '../support/documents.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);

describe('storage first, then the database', () => {
  const fields = (typeId: string) => ({ documentTypeId: typeId, issueDate: '2026-12-01' });

  it('answers 500 and stores nothing when the storage is down (no row without a file)', async () => {
    const s = await setupDocuments();
    s.storage.failNextPut();
    const res = await upload(s.app, s.admin, `/api/employees/${s.mine.id}/documents`, {
      file: { buffer: PDF_BYTES },
      fields: fields(s.types.art.id),
    });
    expect(res.status).toBe(500);
    expect(await db.employeeDocument.count()).toBe(0);
  });

  it('deletes the stored object when the database write fails, and still answers 500', async () => {
    const s = await setupDocuments();
    // The row cannot be written: the table is gone for the duration of the request.
    await db.$executeRawUnsafe('ALTER TABLE "EmployeeDocument" RENAME TO "EmployeeDocument_off"');
    try {
      const res = await upload(s.app, s.admin, `/api/employees/${s.mine.id}/documents`, {
        file: { buffer: PDF_BYTES },
        fields: fields(s.types.art.id),
      });
      expect(res.status).toBe(500);
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE "EmployeeDocument_off" RENAME TO "EmployeeDocument"');
    }
    // The object was written, then removed by the compensation.
    expect(s.storage.deleted).toHaveLength(1);
    expect(s.storage.objects.size).toBe(0);
    expect(await db.employeeDocument.count()).toBe(0);
  });

  it('keeps the original failure when the compensating delete also fails (orphan only)', async () => {
    const s = await setupDocuments();
    s.storage.failDeletes();
    await db.$executeRawUnsafe('ALTER TABLE "CompanyDocument" RENAME TO "CompanyDocument_off"');
    try {
      const res = await upload(s.app, s.admin, '/api/company-documents', {
        file: { buffer: PDF_BYTES },
        fields: fields(s.types.company.id),
      });
      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE "CompanyDocument_off" RENAME TO "CompanyDocument"');
    }
    // The delete failed: the object stays as a known orphan (documented in docs/seguridad.md).
    expect(s.storage.objects.size).toBe(1);
  });
});
