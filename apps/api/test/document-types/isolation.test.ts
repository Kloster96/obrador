import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser } from '../support/auth-helpers.js';
import { buildTestApp, signIn } from '../support/api.js';
import { createTestDocumentType } from '../support/factories.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

describe('document types are isolated by organization', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('org B cannot read, update, deactivate or activate a type of org A (guessed ids are 404)', async () => {
    const app = buildTestApp();
    const adminA = await createTestUser(db, { label: 'ana' });
    const b = (await signIn(app, await createTestUser(db, { label: 'beto' }))).auth;
    const type = await createTestDocumentType(db, { organizationId: adminA.organizationId });
    const before = await db.documentType.findUniqueOrThrow({ where: { id: type.id } });

    const attempts = [
      request(app).get(`/api/document-types/${type.id}`).set(b),
      request(app).patch(`/api/document-types/${type.id}`).set(b).send({ name: 'Hackeado' }),
      request(app).post(`/api/document-types/${type.id}/deactivate`).set(b),
      request(app).post(`/api/document-types/${type.id}/activate`).set(b),
    ];
    for (const res of await Promise.all(attempts)) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    expect(await db.documentType.findUniqueOrThrow({ where: { id: type.id } })).toEqual(before);
  });

  it('org B lists none of the types of org A', async () => {
    const app = buildTestApp();
    const adminA = await createTestUser(db, { label: 'ana' });
    const b = (await signIn(app, await createTestUser(db, { label: 'beto' }))).auth;
    const type = await createTestDocumentType(db, {
      organizationId: adminA.organizationId,
      name: 'Tipo de A',
    });

    const res = await request(app).get('/api/document-types').set(b);
    expect(res.body.meta.total).toBe(0);
    expect(JSON.stringify(res.body)).not.toContain(type.id);
    expect(JSON.stringify(res.body)).not.toContain('Tipo de A');
  });
});
