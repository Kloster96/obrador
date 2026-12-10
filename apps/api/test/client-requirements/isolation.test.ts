import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser } from '../support/auth-helpers.js';
import { buildTestApp, signIn } from '../support/api.js';
import {
  createTestClient,
  createTestDocumentType,
  createTestRequirement,
} from '../support/factories.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

async function twoOrganizations() {
  const app = buildTestApp();
  const adminA = await createTestUser(db, { label: 'ana' });
  const adminB = await createTestUser(db, { label: 'beto' });
  return {
    app,
    adminA,
    adminB,
    a: (await signIn(app, adminA)).auth,
    b: (await signIn(app, adminB)).auth,
  };
}

describe('client requirements are isolated by organization', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('org B cannot list, add or remove the requirements of a client of org A (guessed ids are 404)', async () => {
    const { app, adminA, adminB, b } = await twoOrganizations();
    const clientA = await createTestClient(db, { organizationId: adminA.organizationId });
    const typeA = await createTestDocumentType(db, { organizationId: adminA.organizationId });
    const typeB = await createTestDocumentType(db, { organizationId: adminB.organizationId });
    await createTestRequirement(db, {
      organizationId: adminA.organizationId,
      clientId: clientA.id,
      documentTypeId: typeA.id,
    });

    const attempts = [
      request(app).get(`/api/clients/${clientA.id}/requirements`).set(b),
      request(app)
        .post(`/api/clients/${clientA.id}/requirements`)
        .set(b)
        .send({ documentTypeId: typeB.id }),
      request(app).delete(`/api/clients/${clientA.id}/requirements/${typeA.id}`).set(b),
    ];
    for (const res of await Promise.all(attempts)) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    expect(await db.clientRequirement.count()).toBe(1);
  });

  it('org A cannot attach a document type of org B to its own client (404, nothing written)', async () => {
    const { app, adminA, adminB, a } = await twoOrganizations();
    const clientA = await createTestClient(db, { organizationId: adminA.organizationId });
    const typeB = await createTestDocumentType(db, { organizationId: adminB.organizationId });

    const res = await request(app)
      .post(`/api/clients/${clientA.id}/requirements`)
      .set(a)
      .send({ documentTypeId: typeB.id });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(await db.clientRequirement.count()).toBe(0);
  });

  it('org A cannot remove a requirement of org B by guessing the ids', async () => {
    const { app, adminA, adminB, a } = await twoOrganizations();
    const clientB = await createTestClient(db, { organizationId: adminB.organizationId });
    const typeB = await createTestDocumentType(db, { organizationId: adminB.organizationId });
    await createTestRequirement(db, {
      organizationId: adminB.organizationId,
      clientId: clientB.id,
      documentTypeId: typeB.id,
    });

    const res = await request(app)
      .delete(`/api/clients/${clientB.id}/requirements/${typeB.id}`)
      .set(a);
    expect(res.status).toBe(404);
    expect(await db.clientRequirement.count()).toBe(1);
    expect(adminA.organizationId).not.toBe(adminB.organizationId);
  });
});
