import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createOrgWithUser,
  createTestDocumentType,
  createTestEmployee,
} from '../support/factories.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

/**
 * The database itself guarantees that a document, its employee, its type and the users who
 * uploaded or reviewed it share one organization (composite FKs, ADR-005). The UNSCOPED client
 * is used on purpose: it simulates a bug that bypasses the scoped one.
 */

const db = getTestPrisma();

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);

const foreignKeyViolation = { code: 'P2003' };

async function twoOrganizations() {
  const a = await createOrgWithUser(db, 'Ana');
  const b = await createOrgWithUser(db, 'Beto');
  const employeeA = await createTestEmployee(db, { organizationId: a.organizationId });
  const employeeB = await createTestEmployee(db, { organizationId: b.organizationId });
  const typeA = await createTestDocumentType(db, { organizationId: a.organizationId });
  const typeB = await createTestDocumentType(db, { organizationId: b.organizationId });
  const companyTypeA = await createTestDocumentType(db, {
    organizationId: a.organizationId,
    scope: 'COMPANY',
  });
  const companyTypeB = await createTestDocumentType(db, {
    organizationId: b.organizationId,
    scope: 'COMPANY',
  });
  return { a, b, employeeA, employeeB, typeA, typeB, companyTypeA, companyTypeB };
}

const common = {
  issueDate: new Date('2026-12-01'),
  expiryDate: new Date('2027-12-01'),
};

describe('EmployeeDocument', () => {
  const employeeDocument = (data: {
    organizationId: string;
    employeeId: string;
    documentTypeId: string;
    uploadedById: string;
    reviewedById?: string;
  }) => db.employeeDocument.create({ data: { ...common, ...data } });

  it('accepts a document whose employee, type and uploader share its organization', async () => {
    const { a, employeeA, typeA } = await twoOrganizations();
    await expect(
      employeeDocument({
        organizationId: a.organizationId,
        employeeId: employeeA.id,
        documentTypeId: typeA.id,
        uploadedById: a.userId,
        reviewedById: a.userId,
      }),
    ).resolves.toMatchObject({ status: 'PENDING_REVIEW', fileKey: null, sha256: null });
  });

  it('rejects an employee of another organization', async () => {
    const { a, employeeB, typeA } = await twoOrganizations();
    await expect(
      employeeDocument({
        organizationId: a.organizationId,
        employeeId: employeeB.id,
        documentTypeId: typeA.id,
        uploadedById: a.userId,
      }),
    ).rejects.toMatchObject(foreignKeyViolation);
    expect(await db.employeeDocument.count()).toBe(0);
  });

  it('rejects a document type of another organization', async () => {
    const { a, employeeA, typeB } = await twoOrganizations();
    await expect(
      employeeDocument({
        organizationId: a.organizationId,
        employeeId: employeeA.id,
        documentTypeId: typeB.id,
        uploadedById: a.userId,
      }),
    ).rejects.toMatchObject(foreignKeyViolation);
  });

  it('rejects an uploader and a reviewer of another organization', async () => {
    const { a, b, employeeA, typeA } = await twoOrganizations();
    const base = {
      organizationId: a.organizationId,
      employeeId: employeeA.id,
      documentTypeId: typeA.id,
    };
    await expect(employeeDocument({ ...base, uploadedById: b.userId })).rejects.toMatchObject(
      foreignKeyViolation,
    );
    await expect(
      employeeDocument({ ...base, uploadedById: a.userId, reviewedById: b.userId }),
    ).rejects.toMatchObject(foreignKeyViolation);
    expect(await db.employeeDocument.count()).toBe(0);
  });

  it('keeps fileKey unique but lets many documents have none (medical)', async () => {
    const { a, employeeA, typeA } = await twoOrganizations();
    const base = {
      organizationId: a.organizationId,
      employeeId: employeeA.id,
      documentTypeId: typeA.id,
      uploadedById: a.userId,
    };
    const fileKey = `${a.organizationId}/${randomUUID()}`;
    await db.employeeDocument.create({ data: { ...common, ...base, fileKey } });
    await expect(
      db.employeeDocument.create({ data: { ...common, ...base, fileKey } }),
    ).rejects.toMatchObject({ code: 'P2002' });
    await employeeDocument(base);
    await employeeDocument(base);
    expect(await db.employeeDocument.count()).toBe(3);
  });
});

describe('CompanyDocument', () => {
  const companyDocument = (data: {
    organizationId: string;
    documentTypeId: string;
    uploadedById: string;
  }) => db.companyDocument.create({ data: { ...common, ...data } });

  it('accepts a document of the same organization', async () => {
    const { a, companyTypeA } = await twoOrganizations();
    await expect(
      companyDocument({
        organizationId: a.organizationId,
        documentTypeId: companyTypeA.id,
        uploadedById: a.userId,
      }),
    ).resolves.toMatchObject({ organizationId: a.organizationId, status: 'PENDING_REVIEW' });
  });

  it('rejects a type or an uploader of another organization', async () => {
    const { a, b, companyTypeA, companyTypeB } = await twoOrganizations();
    await expect(
      companyDocument({
        organizationId: a.organizationId,
        documentTypeId: companyTypeB.id,
        uploadedById: a.userId,
      }),
    ).rejects.toMatchObject(foreignKeyViolation);
    await expect(
      companyDocument({
        organizationId: a.organizationId,
        documentTypeId: companyTypeA.id,
        uploadedById: b.userId,
      }),
    ).rejects.toMatchObject(foreignKeyViolation);
    expect(await db.companyDocument.count()).toBe(0);
  });
});

describe('documents are never silently removed with their parents (Restrict)', () => {
  it('refuses to delete an employee, a type or a user that a document points at', async () => {
    const { a, employeeA, typeA } = await twoOrganizations();
    await db.employeeDocument.create({
      data: {
        ...common,
        organizationId: a.organizationId,
        employeeId: employeeA.id,
        documentTypeId: typeA.id,
        uploadedById: a.userId,
      },
    });
    await expect(db.employee.delete({ where: { id: employeeA.id } })).rejects.toMatchObject(
      foreignKeyViolation,
    );
    await expect(db.documentType.delete({ where: { id: typeA.id } })).rejects.toMatchObject(
      foreignKeyViolation,
    );
    await expect(db.user.delete({ where: { id: a.userId } })).rejects.toMatchObject(
      foreignKeyViolation,
    );
  });
});
