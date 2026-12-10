import { describe, expect, it } from 'vitest';
import {
  listCompanyDocumentsQuerySchema,
  listEmployeeDocumentsQuerySchema,
  uploadDocumentBodySchema,
} from '../src/index.js';

const TYPE_ID = '3f2b6d0e-0000-4000-8000-000000000001';

describe('uploadDocumentBodySchema (the text fields of the multipart form)', () => {
  it('accepts the required fields only', () => {
    expect(
      uploadDocumentBodySchema.parse({ documentTypeId: TYPE_ID, issueDate: '2026-12-01' }),
    ).toEqual({ documentTypeId: TYPE_ID, issueDate: '2026-12-01' });
  });

  it('accepts expiry and medical result', () => {
    expect(
      uploadDocumentBodySchema.parse({
        documentTypeId: TYPE_ID,
        issueDate: '2026-12-01',
        expiryDate: '2027-12-01',
        medicalResult: 'FIT',
      }),
    ).toEqual({
      documentTypeId: TYPE_ID,
      issueDate: '2026-12-01',
      expiryDate: '2027-12-01',
      medicalResult: 'FIT',
    });
  });

  it('treats an empty optional field (a form input left blank) as absent', () => {
    expect(
      uploadDocumentBodySchema.parse({
        documentTypeId: TYPE_ID,
        issueDate: '2026-12-01',
        expiryDate: '',
        medicalResult: '',
      }),
    ).toEqual({ documentTypeId: TYPE_ID, issueDate: '2026-12-01' });
  });

  it('rejects bad ids, dates and results', () => {
    const base = { documentTypeId: TYPE_ID, issueDate: '2026-12-01' };
    expect(uploadDocumentBodySchema.safeParse({ ...base, documentTypeId: 'x' }).success).toBe(
      false,
    );
    expect(uploadDocumentBodySchema.safeParse({ ...base, issueDate: '2026-13-01' }).success).toBe(
      false,
    );
    expect(uploadDocumentBodySchema.safeParse({ ...base, expiryDate: '01/12/2027' }).success).toBe(
      false,
    );
    expect(uploadDocumentBodySchema.safeParse({ ...base, medicalResult: 'MAYBE' }).success).toBe(
      false,
    );
    expect(uploadDocumentBodySchema.safeParse({ issueDate: '2026-12-01' }).success).toBe(false);
  });

  it('is strict: status, uploadedById and organizationId cannot be sent', () => {
    for (const extra of ['status', 'uploadedById', 'organizationId', 'fileKey']) {
      const result = uploadDocumentBodySchema.safeParse({
        documentTypeId: TYPE_ID,
        issueDate: '2026-12-01',
        [extra]: 'x',
      });
      expect(result.success, extra).toBe(false);
    }
  });
});

describe('document list queries', () => {
  it('apply pagination defaults and accept the status and type filters', () => {
    expect(listEmployeeDocumentsQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
    expect(
      listEmployeeDocumentsQuerySchema.parse({ status: 'APPROVED', documentTypeId: TYPE_ID }),
    ).toMatchObject({ status: 'APPROVED', documentTypeId: TYPE_ID });
    expect(listCompanyDocumentsQuerySchema.parse({ status: 'EXPIRED' })).toMatchObject({
      status: 'EXPIRED',
    });
  });

  it('reject an unknown status or an unknown filter', () => {
    expect(listEmployeeDocumentsQuerySchema.safeParse({ status: 'DONE' }).success).toBe(false);
    expect(listCompanyDocumentsQuerySchema.safeParse({ employeeId: TYPE_ID }).success).toBe(false);
  });
});
