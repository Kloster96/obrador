import { describe, expect, it } from 'vitest';
import {
  expiringDocumentsQuerySchema,
  pendingReviewQuerySchema,
  rejectDocumentBodySchema,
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

describe('rejectDocumentBodySchema', () => {
  it('trims the reason and keeps it', () => {
    expect(rejectDocumentBodySchema.parse({ reason: '  Foto borrosa  ' })).toEqual({
      reason: 'Foto borrosa',
    });
  });

  it('refuses a reason shorter than 3 or longer than 500 characters, and spaces only', () => {
    expect(rejectDocumentBodySchema.safeParse({ reason: 'ab' }).success).toBe(false);
    expect(rejectDocumentBodySchema.safeParse({ reason: '   ' }).success).toBe(false);
    expect(rejectDocumentBodySchema.safeParse({ reason: 'x'.repeat(501) }).success).toBe(false);
    expect(rejectDocumentBodySchema.safeParse({ reason: 'x'.repeat(500) }).success).toBe(true);
  });

  it('is strict: no reason or extra fields are errors', () => {
    expect(rejectDocumentBodySchema.safeParse({}).success).toBe(false);
    expect(rejectDocumentBodySchema.safeParse({ reason: 'abc', status: 'APPROVED' }).success).toBe(
      false,
    );
  });
});

describe('pendingReviewQuerySchema', () => {
  it('requires the kind and paginates', () => {
    expect(pendingReviewQuerySchema.parse({ kind: 'EMPLOYEE' })).toEqual({
      kind: 'EMPLOYEE',
      page: 1,
      limit: 20,
    });
    expect(pendingReviewQuerySchema.safeParse({}).success).toBe(false);
    expect(pendingReviewQuerySchema.safeParse({ kind: 'BOTH' }).success).toBe(false);
    expect(pendingReviewQuerySchema.parse({ kind: 'COMPANY', limit: '5000' }).limit).toBe(100);
  });
});

describe('expiringDocumentsQuerySchema', () => {
  it('defaults to 30 days and including the expired ones', () => {
    expect(expiringDocumentsQuerySchema.parse({ kind: 'COMPANY' })).toEqual({
      kind: 'COMPANY',
      days: 30,
      includeExpired: true,
      includeSuperseded: false,
      page: 1,
      limit: 20,
    });
  });

  it('accepts 0 to 365 days and the includeExpired flag', () => {
    const parsed = expiringDocumentsQuerySchema.parse({
      kind: 'EMPLOYEE',
      days: '0',
      includeExpired: 'false',
    });
    expect(parsed.days).toBe(0);
    expect(parsed.includeExpired).toBe(false);
    expect(expiringDocumentsQuerySchema.parse({ kind: 'EMPLOYEE', days: '365' }).days).toBe(365);
    for (const days of ['-1', '366', '1.5', 'abc']) {
      expect(expiringDocumentsQuerySchema.safeParse({ kind: 'EMPLOYEE', days }).success).toBe(
        false,
      );
    }
  });

  it('accepts includeSuperseded=true|false and nothing else', () => {
    const parse = (includeSuperseded: string) =>
      expiringDocumentsQuerySchema.safeParse({ kind: 'EMPLOYEE', includeSuperseded });
    expect(parse('true').data?.includeSuperseded).toBe(true);
    expect(parse('false').data?.includeSuperseded).toBe(false);
    expect(parse('yes').success).toBe(false);
  });
});
