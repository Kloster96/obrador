import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser } from '../support/auth-helpers.js';
import { signIn } from '../support/api.js';
import { PDF_BYTES } from '../support/files.js';
import { createTestEmployee } from '../support/factories.js';
import { setupDocuments, upload } from '../support/documents.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);

/** Organization A has documents; organization B has its own admin, employee and types. */
async function twoOrganizations() {
  const a = await setupDocuments();
  const fields = { documentTypeId: a.types.art.id, issueDate: '2026-12-01' };
  const employeeDoc = await upload(a.app, a.admin, `/api/employees/${a.mine.id}/documents`, {
    file: { buffer: PDF_BYTES },
    fields,
  });
  const companyDoc = await upload(a.app, a.admin, '/api/company-documents', {
    file: { buffer: PDF_BYTES },
    fields: { documentTypeId: a.types.company.id, issueDate: '2026-12-01' },
  });
  const bAdmin = await createTestUser(db, { label: 'bruno' });
  const employeeB = await createTestEmployee(db, { organizationId: bAdmin.organizationId });
  return {
    a,
    bAdmin,
    employeeB,
    employeeDocId: employeeDoc.body.document.id as string,
    companyDocId: companyDoc.body.document.id as string,
  };
}

describe('organization isolation of documents', () => {
  it("org B cannot upload to, list or download org A's employee documents (404)", async () => {
    const { a, bAdmin, employeeDocId } = await twoOrganizations();
    const { auth } = await signIn(a.app, bAdmin);
    const list = await request(a.app).get(`/api/employees/${a.mine.id}/documents`).set(auth);
    expect(list.status).toBe(404);
    const download = await request(a.app)
      .get(`/api/employee-documents/${employeeDocId}/download`)
      .set(auth);
    expect(download.status).toBe(404);
    const uploadRes = await upload(a.app, bAdmin, `/api/employees/${a.mine.id}/documents`, {
      file: { buffer: PDF_BYTES },
      fields: { documentTypeId: a.types.art.id, issueDate: '2026-12-01' },
    });
    expect(uploadRes.status).toBe(404);
    expect(a.storage.presigned).toHaveLength(0);
    expect(a.storage.objects.size).toBe(2);
  });

  it("org B cannot read or download org A's company documents (404)", async () => {
    const { a, bAdmin, companyDocId } = await twoOrganizations();
    const { auth } = await signIn(a.app, bAdmin);
    const list = await request(a.app).get('/api/company-documents').set(auth);
    expect(list.status).toBe(200);
    expect(list.body.meta.total).toBe(0);
    const download = await request(a.app)
      .get(`/api/company-documents/${companyDocId}/download`)
      .set(auth);
    expect(download.status).toBe(404);
  });

  it('org B cannot use a document type of org A, nor org A an employee of org B (404)', async () => {
    const { a, bAdmin, employeeB } = await twoOrganizations();
    const bType = await upload(a.app, bAdmin, `/api/employees/${employeeB.id}/documents`, {
      file: { buffer: PDF_BYTES },
      fields: { documentTypeId: a.types.art.id, issueDate: '2026-12-01' },
    });
    expect(bType.status).toBe(404);
    const aEmployee = await upload(a.app, a.admin, `/api/employees/${employeeB.id}/documents`, {
      file: { buffer: PDF_BYTES },
      fields: { documentTypeId: a.types.art.id, issueDate: '2026-12-01' },
    });
    expect(aEmployee.status).toBe(404);
    const companyCross = await upload(a.app, bAdmin, '/api/company-documents', {
      file: { buffer: PDF_BYTES },
      fields: { documentTypeId: a.types.company.id, issueDate: '2026-12-01' },
    });
    expect(companyCross.status).toBe(404);
    expect(await db.employeeDocument.count()).toBe(1);
    expect(await db.companyDocument.count()).toBe(1);
  });
});
