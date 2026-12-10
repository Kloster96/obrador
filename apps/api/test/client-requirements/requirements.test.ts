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
const MISSING = '3f2b6d0e-0000-4000-8000-000000000009';

async function setup(role: 'ADMIN' | 'HSE' = 'ADMIN') {
  const app = buildTestApp();
  const user = await createTestUser(db, { label: 'ana', role });
  const client = await createTestClient(db, { organizationId: user.organizationId });
  return { app, user, client, auth: (await signIn(app, user)).auth };
}

async function roleIn(app: ReturnType<typeof buildTestApp>, organizationId: string, role: string) {
  const user = await createTestUser(db, {
    label: role.toLowerCase(),
    role: role as 'HSE' | 'SUPERVISOR' | 'VIEWER',
    organizationId,
  });
  return (await signIn(app, user)).auth;
}

describe('POST /api/clients/:clientId/requirements', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('requires a document type of the client and audits it', async () => {
    const { app, user, client, auth } = await setup();
    const type = await createTestDocumentType(db, {
      organizationId: user.organizationId,
      name: 'ART',
    });

    const res = await request(app)
      .post(`/api/clients/${client.id}/requirements`)
      .set(auth)
      .send({ documentTypeId: type.id });

    expect(res.status).toBe(201);
    expect(res.body.requirement).toMatchObject({
      clientId: client.id,
      documentTypeId: type.id,
      documentType: { id: type.id, name: 'ART', scope: 'EMPLOYEE', active: true },
    });
    const row = await db.clientRequirement.findUniqueOrThrow({
      where: { id: res.body.requirement.id },
    });
    expect(row).toMatchObject({
      organizationId: user.organizationId,
      clientId: client.id,
      documentTypeId: type.id,
    });
    const audit = await db.auditLog.findFirstOrThrow({
      where: { action: 'CLIENT_REQUIREMENT_ADDED' },
    });
    expect(audit).toMatchObject({
      actorUserId: user.id,
      entityType: 'ClientRequirement',
      entityId: res.body.requirement.id,
    });
    expect(audit.after).toEqual({ clientId: client.id, documentTypeId: type.id });
  });

  it('accepts COMPANY types too, and lets HSE add requirements', async () => {
    const { app, user, client, auth } = await setup('HSE');
    const type = await createTestDocumentType(db, {
      organizationId: user.organizationId,
      scope: 'COMPANY',
    });
    const res = await request(app)
      .post(`/api/clients/${client.id}/requirements`)
      .set(auth)
      .send({ documentTypeId: type.id });
    expect(res.status).toBe(201);
    expect(res.body.requirement.documentType.scope).toBe('COMPANY');
  });

  it('answers 409 CLIENT_REQUIREMENT_ALREADY_EXISTS for a repeated type, and another client may require it', async () => {
    const { app, user, client, auth } = await setup();
    const type = await createTestDocumentType(db, { organizationId: user.organizationId });
    const other = await createTestClient(db, { organizationId: user.organizationId });
    const add = (clientId: string) =>
      request(app)
        .post(`/api/clients/${clientId}/requirements`)
        .set(auth)
        .send({ documentTypeId: type.id });

    expect((await add(client.id)).status).toBe(201);
    const dup = await add(client.id);
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('CLIENT_REQUIREMENT_ALREADY_EXISTS');
    expect((await add(other.id)).status).toBe(201);
    expect(await db.clientRequirement.count()).toBe(2);
  });

  it('rejects an inactive type with a stable 422 code', async () => {
    const { app, user, client, auth } = await setup();
    const type = await createTestDocumentType(db, {
      organizationId: user.organizationId,
      active: false,
    });
    const res = await request(app)
      .post(`/api/clients/${client.id}/requirements`)
      .set(auth)
      .send({ documentTypeId: type.id });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('DOCUMENT_TYPE_INACTIVE');
    expect(await db.clientRequirement.count()).toBe(0);
  });

  it('is 404 for an unknown client or an unknown type', async () => {
    const { app, user, client, auth } = await setup();
    const type = await createTestDocumentType(db, { organizationId: user.organizationId });

    const noClient = await request(app)
      .post(`/api/clients/${MISSING}/requirements`)
      .set(auth)
      .send({ documentTypeId: type.id });
    expect(noClient.status).toBe(404);
    const noType = await request(app)
      .post(`/api/clients/${client.id}/requirements`)
      .set(auth)
      .send({ documentTypeId: MISSING });
    expect(noType.status).toBe(404);
    expect(noType.body.error.code).toBe('NOT_FOUND');
  });

  it('rejects extra fields, a malformed id and a malformed path (strict schema)', async () => {
    const { app, user, client, auth } = await setup();
    const type = await createTestDocumentType(db, { organizationId: user.organizationId });
    for (const bad of [
      {},
      { documentTypeId: 'nope' },
      { documentTypeId: type.id, organizationId: user.organizationId },
      { documentTypeId: type.id, clientId: client.id },
    ]) {
      const res = await request(app)
        .post(`/api/clients/${client.id}/requirements`)
        .set(auth)
        .send(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    const badPath = await request(app)
      .post('/api/clients/nope/requirements')
      .set(auth)
      .send({ documentTypeId: type.id });
    expect(badPath.status).toBe(400);
    expect(await db.clientRequirement.count()).toBe(0);
  });

  it('is ADMIN and HSE only: SUPERVISOR and VIEWER get 403, no session gets 401', async () => {
    const { app, user, client } = await setup();
    const type = await createTestDocumentType(db, { organizationId: user.organizationId });
    for (const role of ['SUPERVISOR', 'VIEWER']) {
      const auth = await roleIn(app, user.organizationId, role);
      const res = await request(app)
        .post(`/api/clients/${client.id}/requirements`)
        .set(auth)
        .send({ documentTypeId: type.id });
      expect(res.status, role).toBe(403);
    }
    const anon = await request(app)
      .post(`/api/clients/${client.id}/requirements`)
      .send({ documentTypeId: type.id });
    expect(anon.status).toBe(401);
    expect(await db.clientRequirement.count()).toBe(0);
  });
});

describe('GET /api/clients/:clientId/requirements', () => {
  beforeEach(resetDatabase);

  it('lists the required types of that client only, with the type data, paginated', async () => {
    const { app, user, client, auth } = await setup();
    const org = user.organizationId;
    const other = await createTestClient(db, { organizationId: org });
    const art = await createTestDocumentType(db, { organizationId: org, name: 'ART' });
    const seguro = await createTestDocumentType(db, { organizationId: org, name: 'Seguro' });
    const altura = await createTestDocumentType(db, { organizationId: org, name: 'Altura' });
    await createTestRequirement(db, {
      organizationId: org,
      clientId: client.id,
      documentTypeId: art.id,
    });
    await createTestRequirement(db, {
      organizationId: org,
      clientId: client.id,
      documentTypeId: seguro.id,
    });
    await createTestRequirement(db, {
      organizationId: org,
      clientId: other.id,
      documentTypeId: altura.id,
    });

    const res = await request(app).get(`/api/clients/${client.id}/requirements`).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.meta).toMatchObject({ page: 1, limit: 20, total: 2 });
    expect(
      res.body.data.map((r: { documentType: { name: string } }) => r.documentType.name),
    ).toEqual(['ART', 'Seguro']);
    expect(JSON.stringify(res.body)).not.toContain('Altura');

    const page = await request(app)
      .get(`/api/clients/${client.id}/requirements?limit=1&page=2`)
      .set(auth);
    expect(page.body.data).toHaveLength(1);
    expect(page.body.data[0].documentType.name).toBe('Seguro');
    expect(page.body.meta).toMatchObject({ total: 2, totalPages: 2 });
  });

  it('is empty for a client without requirements, 404 for an unknown client', async () => {
    const { app, client, auth } = await setup();
    const empty = await request(app).get(`/api/clients/${client.id}/requirements`).set(auth);
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({ data: [], meta: { total: 0 } });
    expect((await request(app).get(`/api/clients/${MISSING}/requirements`).set(auth)).status).toBe(
      404,
    );
  });

  it('is readable by every human role', async () => {
    const { app, user, client } = await setup();
    for (const role of ['HSE', 'SUPERVISOR', 'VIEWER']) {
      const auth = await roleIn(app, user.organizationId, role);
      const res = await request(app).get(`/api/clients/${client.id}/requirements`).set(auth);
      expect(res.status, role).toBe(200);
    }
    expect((await request(app).get(`/api/clients/${client.id}/requirements`)).status).toBe(401);
  });
});

describe('simultaneous requests on one requirement', () => {
  beforeEach(resetDatabase);

  it('two simultaneous additions of the same type: one 201, one 409', async () => {
    const { app, user, client, auth } = await setup();
    const type = await createTestDocumentType(db, { organizationId: user.organizationId });
    const [a, b] = await Promise.all(
      [1, 2].map(() =>
        request(app)
          .post(`/api/clients/${client.id}/requirements`)
          .set(auth)
          .send({ documentTypeId: type.id }),
      ),
    );
    expect([a!.status, b!.status].sort()).toEqual([201, 409]);
    expect([a!, b!].find((r) => r.status === 409)!.body.error.code).toBe(
      'CLIENT_REQUIREMENT_ALREADY_EXISTS',
    );
    expect(await db.clientRequirement.count()).toBe(1);
  });

  it('two simultaneous removals: one 204, one 404, and a single audit row', async () => {
    const { app, user, client, auth } = await setup();
    const type = await createTestDocumentType(db, { organizationId: user.organizationId });
    await createTestRequirement(db, {
      organizationId: user.organizationId,
      clientId: client.id,
      documentTypeId: type.id,
    });
    const [a, b] = await Promise.all(
      [1, 2].map(() =>
        request(app).delete(`/api/clients/${client.id}/requirements/${type.id}`).set(auth),
      ),
    );
    expect([a!.status, b!.status].sort()).toEqual([204, 404]);
    expect(await db.clientRequirement.count()).toBe(0);
    expect(await db.auditLog.count({ where: { action: 'CLIENT_REQUIREMENT_REMOVED' } })).toBe(1);
  });
});

describe('DELETE /api/clients/:clientId/requirements/:documentTypeId', () => {
  beforeEach(resetDatabase);

  it('removes the requirement (hard delete), keeps client and type, and audits it', async () => {
    const { app, user, client, auth } = await setup();
    const org = user.organizationId;
    const art = await createTestDocumentType(db, { organizationId: org });
    const seguro = await createTestDocumentType(db, { organizationId: org });
    const req = await createTestRequirement(db, {
      organizationId: org,
      clientId: client.id,
      documentTypeId: art.id,
    });
    await createTestRequirement(db, {
      organizationId: org,
      clientId: client.id,
      documentTypeId: seguro.id,
    });

    const res = await request(app)
      .delete(`/api/clients/${client.id}/requirements/${art.id}`)
      .set(auth);
    expect(res.status).toBe(204);
    expect(await db.clientRequirement.findUnique({ where: { id: req.id } })).toBeNull();
    expect(await db.clientRequirement.count()).toBe(1);
    expect(await db.client.count()).toBe(1);
    expect(await db.documentType.count()).toBe(2);
    const audit = await db.auditLog.findFirstOrThrow({
      where: { action: 'CLIENT_REQUIREMENT_REMOVED' },
    });
    expect(audit).toMatchObject({ entityType: 'ClientRequirement', entityId: req.id });
    expect(audit.before).toEqual({ clientId: client.id, documentTypeId: art.id });
  });

  it('can remove the requirement of a type that was deactivated meanwhile', async () => {
    const { app, user, client, auth } = await setup();
    const type = await createTestDocumentType(db, {
      organizationId: user.organizationId,
      active: false,
    });
    await createTestRequirement(db, {
      organizationId: user.organizationId,
      clientId: client.id,
      documentTypeId: type.id,
    });
    const res = await request(app)
      .delete(`/api/clients/${client.id}/requirements/${type.id}`)
      .set(auth);
    expect(res.status).toBe(204);
  });

  it('is 404 when the type is not required by that client, or the client does not exist', async () => {
    const { app, user, client, auth } = await setup();
    const type = await createTestDocumentType(db, { organizationId: user.organizationId });
    const notRequired = await request(app)
      .delete(`/api/clients/${client.id}/requirements/${type.id}`)
      .set(auth);
    expect(notRequired.status).toBe(404);
    expect(notRequired.body.error.code).toBe('NOT_FOUND');
    const noClient = await request(app)
      .delete(`/api/clients/${MISSING}/requirements/${type.id}`)
      .set(auth);
    expect(noClient.status).toBe(404);
    expect(await db.auditLog.count({ where: { action: 'CLIENT_REQUIREMENT_REMOVED' } })).toBe(0);
  });

  it('is ADMIN and HSE only', async () => {
    const { app, user, client } = await setup();
    const type = await createTestDocumentType(db, { organizationId: user.organizationId });
    await createTestRequirement(db, {
      organizationId: user.organizationId,
      clientId: client.id,
      documentTypeId: type.id,
    });
    for (const role of ['SUPERVISOR', 'VIEWER']) {
      const auth = await roleIn(app, user.organizationId, role);
      const res = await request(app)
        .delete(`/api/clients/${client.id}/requirements/${type.id}`)
        .set(auth);
      expect(res.status, role).toBe(403);
    }
    expect(await db.clientRequirement.count()).toBe(1);
  });
});
