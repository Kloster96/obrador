import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser } from '../support/auth-helpers.js';
import { buildTestApp, signIn } from '../support/api.js';
import { createTestDocumentType } from '../support/factories.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

async function setup(role: 'ADMIN' | 'HSE' = 'ADMIN') {
  const app = buildTestApp();
  const user = await createTestUser(db, { label: 'ana', role });
  return { app, user, auth: (await signIn(app, user)).auth };
}

/** A signed-in user of another role in the same organization as `admin`. */
async function roleIn(app: ReturnType<typeof buildTestApp>, organizationId: string, role: string) {
  const user = await createTestUser(db, {
    label: role.toLowerCase(),
    role: role as 'HSE' | 'SUPERVISOR' | 'VIEWER',
    organizationId,
  });
  return (await signIn(app, user)).auth;
}

const body = (overrides: Record<string, unknown> = {}) => ({
  name: 'ART vigente',
  scope: 'EMPLOYEE',
  ...overrides,
});

describe('POST /api/document-types', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('creates an active type with the documented defaults and audits it', async () => {
    const { app, user, auth } = await setup();

    const res = await request(app).post('/api/document-types').set(auth).send(body());

    expect(res.status).toBe(201);
    expect(Object.keys(res.body.documentType).sort()).toEqual([
      'active',
      'createdAt',
      'defaultValidityDays',
      'id',
      'isMedical',
      'mandatoryForAll',
      'name',
      'requiresReview',
      'scope',
    ]);
    expect(res.body.documentType).toMatchObject({
      name: 'ART vigente',
      scope: 'EMPLOYEE',
      defaultValidityDays: null,
      requiresReview: true,
      mandatoryForAll: false,
      isMedical: false,
      active: true,
    });
    const row = await db.documentType.findUniqueOrThrow({
      where: { id: res.body.documentType.id },
    });
    expect(row.organizationId).toBe(user.organizationId);

    const audit = await db.auditLog.findFirstOrThrow({
      where: { action: 'DOCUMENT_TYPE_CREATED' },
    });
    expect(audit).toMatchObject({
      actorUserId: user.id,
      entityType: 'DocumentType',
      entityId: res.body.documentType.id,
    });
    expect(audit.after).toMatchObject({ name: 'ART vigente', scope: 'EMPLOYEE', active: true });
  });

  it('stores every optional field, and lets HSE create too', async () => {
    const { app, auth } = await setup('HSE');

    const res = await request(app)
      .post('/api/document-types')
      .set(auth)
      .send(
        body({
          name: 'Apto médico',
          defaultValidityDays: 365,
          requiresReview: false,
          mandatoryForAll: true,
          isMedical: true,
        }),
      );

    expect(res.status).toBe(201);
    expect(res.body.documentType).toMatchObject({
      defaultValidityDays: 365,
      requiresReview: false,
      mandatoryForAll: true,
      isMedical: true,
    });
  });

  it('accepts mandatoryForAll on a COMPANY type (author decision, rule 21)', async () => {
    const { app, auth } = await setup();

    const res = await request(app)
      .post('/api/document-types')
      .set(auth)
      .send(body({ name: 'Póliza de la empresa', scope: 'COMPANY', mandatoryForAll: true }));

    expect(res.status).toBe(201);
    expect(res.body.documentType).toMatchObject({ scope: 'COMPANY', mandatoryForAll: true });
  });

  it('rejects isMedical on a COMPANY type with a stable 422 code', async () => {
    const { app, auth } = await setup();

    const res = await request(app)
      .post('/api/document-types')
      .set(auth)
      .send(body({ scope: 'COMPANY', isMedical: true }));

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('DOCUMENT_TYPE_MEDICAL_REQUIRES_EMPLOYEE_SCOPE');
    expect(await db.documentType.count()).toBe(0);

    const ok = await request(app)
      .post('/api/document-types')
      .set(auth)
      .send(body({ scope: 'COMPANY', name: 'Seguro de la empresa' }));
    expect(ok.status).toBe(201);
  });

  it('answers 409 DOCUMENT_TYPE_NAME_TAKEN for the same name, ignoring case and spaces', async () => {
    const { app, auth } = await setup();
    await request(app).post('/api/document-types').set(auth).send(body()).expect(201);

    for (const name of ['ART vigente', 'art VIGENTE', '  Art Vigente ']) {
      const dup = await request(app)
        .post('/api/document-types')
        .set(auth)
        .send(body({ name, scope: 'COMPANY' }));
      expect(dup.status, name).toBe(409);
      expect(dup.body.error.code).toBe('DOCUMENT_TYPE_NAME_TAKEN');
    }
    expect(await db.documentType.count()).toBe(1);
  });

  it('treats %, _ and \\ in a name as literal characters in the case-insensitive check', async () => {
    const { app, auth } = await setup();
    for (const name of ['Curso altura', 'ART']) {
      await request(app).post('/api/document-types').set(auth).send(body({ name })).expect(201);
    }

    for (const name of ['Curso_altura', 'A%', 'AR_', 'Curso\\altura']) {
      const res = await request(app).post('/api/document-types').set(auth).send(body({ name }));
      expect(res.status, name).toBe(201);
    }
    // A real case-insensitive duplicate of a name with wildcards is still a conflict.
    const dup = await request(app)
      .post('/api/document-types')
      .set(auth)
      .send(body({ name: 'curso_ALTURA' }));
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('DOCUMENT_TYPE_NAME_TAKEN');
  });

  it('the database rejects two names of one organization that differ only in case', async () => {
    const { user } = await setup();
    const org = { organizationId: user.organizationId };
    await createTestDocumentType(db, { ...org, name: 'Curso altura' });
    // P2002 is what the service maps to 409 DOCUMENT_TYPE_NAME_TAKEN.
    await expect(
      createTestDocumentType(db, { ...org, name: 'CURSO ALTURA' }),
    ).rejects.toMatchObject({ code: 'P2002' });
    // Another organization is not affected.
    const other = await createTestUser(db, { label: 'beto' });
    await createTestDocumentType(db, {
      organizationId: other.organizationId,
      name: 'CURSO ALTURA',
    });
  });

  it('two simultaneous creations that differ only in case: one 201, one 409', async () => {
    const { app, auth } = await setup();
    const [a, b] = await Promise.all(
      ['Curso altura', 'CURSO altura'].map((name) =>
        request(app).post('/api/document-types').set(auth).send(body({ name })),
      ),
    );
    expect([a!.status, b!.status].sort()).toEqual([201, 409]);
    expect([a!, b!].find((r) => r.status === 409)!.body.error.code).toBe(
      'DOCUMENT_TYPE_NAME_TAKEN',
    );
    expect(await db.documentType.count()).toBe(1);
  });

  it('two simultaneous creations with the same name: one 201, one 409', async () => {
    const { app, auth } = await setup();
    const [a, b] = await Promise.all(
      [1, 2].map(() => request(app).post('/api/document-types').set(auth).send(body())),
    );
    expect([a!.status, b!.status].sort()).toEqual([201, 409]);
    expect([a!, b!].find((r) => r.status === 409)!.body.error.code).toBe(
      'DOCUMENT_TYPE_NAME_TAKEN',
    );
    expect(await db.documentType.count()).toBe(1);
  });

  it('lets two organizations have a type with the same name', async () => {
    const { app, auth } = await setup();
    const other = await signIn(app, await createTestUser(db, { label: 'beto' }));

    await request(app).post('/api/document-types').set(auth).send(body()).expect(201);
    await request(app).post('/api/document-types').set(other.auth).send(body()).expect(201);
    expect(await db.documentType.count()).toBe(2);
  });

  it('rejects extra fields, a bad scope and bad validity (strict schema)', async () => {
    const { app, auth } = await setup();
    const foreign = await createTestUser(db, { label: 'foreign' });

    for (const bad of [
      body({ organizationId: foreign.organizationId }),
      body({ active: false }),
      body({ id: '3f2b6d0e-0000-4000-8000-000000000009' }),
      body({ scope: 'ORGANIZATION' }),
      body({ defaultValidityDays: 0 }),
      body({ defaultValidityDays: 30.5 }),
      { scope: 'EMPLOYEE' },
    ]) {
      const res = await request(app).post('/api/document-types').set(auth).send(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(await db.documentType.count()).toBe(0);
  });

  it('is ADMIN and HSE only: SUPERVISOR and VIEWER get 403, no session gets 401', async () => {
    const { app, user } = await setup();
    for (const role of ['SUPERVISOR', 'VIEWER']) {
      const auth = await roleIn(app, user.organizationId, role);
      expect((await request(app).post('/api/document-types').set(auth).send(body())).status).toBe(
        403,
      );
    }
    expect((await request(app).post('/api/document-types').send(body())).status).toBe(401);
    expect(await db.documentType.count()).toBe(0);
  });
});

describe('GET /api/document-types', () => {
  beforeEach(resetDatabase);

  it('lists only the own organization, filtered by scope and active, paginated', async () => {
    const { app, user, auth } = await setup();
    const foreign = await createTestUser(db, { label: 'foreign' });
    const org = user.organizationId;
    await createTestDocumentType(db, { organizationId: org, name: 'ART' });
    await createTestDocumentType(db, { organizationId: org, name: 'Curso altura', active: false });
    await createTestDocumentType(db, { organizationId: org, name: 'Seguro', scope: 'COMPANY' });
    await createTestDocumentType(db, { organizationId: foreign.organizationId, name: 'Ajeno' });

    const all = await request(app).get('/api/document-types').set(auth);
    expect(all.status).toBe(200);
    expect(all.body.meta).toMatchObject({ page: 1, limit: 20, total: 3 });
    expect(all.body.data.map((t: { name: string }) => t.name)).toEqual([
      'ART',
      'Curso altura',
      'Seguro',
    ]);
    expect(JSON.stringify(all.body)).not.toContain('Ajeno');

    const company = await request(app).get('/api/document-types?scope=COMPANY').set(auth);
    expect(company.body.data.map((t: { name: string }) => t.name)).toEqual(['Seguro']);
    const inactive = await request(app).get('/api/document-types?active=false').set(auth);
    expect(inactive.body.data.map((t: { name: string }) => t.name)).toEqual(['Curso altura']);
    const both = await request(app).get('/api/document-types?scope=EMPLOYEE&active=true').set(auth);
    expect(both.body.data.map((t: { name: string }) => t.name)).toEqual(['ART']);

    const page = await request(app).get('/api/document-types?limit=2&page=2').set(auth);
    expect(page.body.data).toHaveLength(1);
    expect(page.body.meta).toMatchObject({ page: 2, limit: 2, total: 3, totalPages: 2 });
    expect((await request(app).get('/api/document-types?scope=NOPE').set(auth)).status).toBe(400);
    expect((await request(app).get('/api/document-types?organizationId=x').set(auth)).status).toBe(
      400,
    );
  });

  it('is readable by every human role', async () => {
    const { app, user } = await setup();
    for (const role of ['HSE', 'SUPERVISOR', 'VIEWER']) {
      const auth = await roleIn(app, user.organizationId, role);
      expect((await request(app).get('/api/document-types').set(auth)).status, role).toBe(200);
    }
    expect((await request(app).get('/api/document-types')).status).toBe(401);
  });
});

describe('GET /api/document-types/:id', () => {
  beforeEach(resetDatabase);

  it('returns the type, 404 for an unknown id and 400 for a malformed one', async () => {
    const { app, user, auth } = await setup();
    const type = await createTestDocumentType(db, { organizationId: user.organizationId });

    const res = await request(app).get(`/api/document-types/${type.id}`).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.documentType).toMatchObject({ id: type.id, name: type.name });

    const missing = await request(app)
      .get('/api/document-types/3f2b6d0e-0000-4000-8000-000000000009')
      .set(auth);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('NOT_FOUND');
    expect((await request(app).get('/api/document-types/nope').set(auth)).status).toBe(400);
  });
});

describe('PATCH /api/document-types/:id', () => {
  beforeEach(resetDatabase);

  it('updates the editable fields, audits only what changed and can clear the validity', async () => {
    const { app, user, auth } = await setup();
    const type = await createTestDocumentType(db, {
      organizationId: user.organizationId,
      name: 'ART',
    });

    const res = await request(app)
      .patch(`/api/document-types/${type.id}`)
      .set(auth)
      .send({ name: 'ART vigente', defaultValidityDays: 180, mandatoryForAll: true });
    expect(res.status).toBe(200);
    expect(res.body.documentType).toMatchObject({
      name: 'ART vigente',
      defaultValidityDays: 180,
      mandatoryForAll: true,
      scope: 'EMPLOYEE',
    });
    const audit = await db.auditLog.findFirstOrThrow({
      where: { action: 'DOCUMENT_TYPE_UPDATED' },
    });
    expect(audit.before).toEqual({
      name: 'ART',
      defaultValidityDays: null,
      mandatoryForAll: false,
    });
    expect(audit.after).toEqual({
      name: 'ART vigente',
      defaultValidityDays: 180,
      mandatoryForAll: true,
    });

    const cleared = await request(app)
      .patch(`/api/document-types/${type.id}`)
      .set(auth)
      .send({ defaultValidityDays: null });
    expect(cleared.body.documentType.defaultValidityDays).toBeNull();
  });

  it('does not audit a patch that changes nothing', async () => {
    const { app, user, auth } = await setup();
    const type = await createTestDocumentType(db, {
      organizationId: user.organizationId,
      name: 'ART',
    });
    await request(app)
      .patch(`/api/document-types/${type.id}`)
      .set(auth)
      .send({ name: 'ART' })
      .expect(200);
    expect(await db.auditLog.count({ where: { action: 'DOCUMENT_TYPE_UPDATED' } })).toBe(0);
  });

  it('rejects scope, isMedical, active, organizationId and an empty body', async () => {
    const { app, user, auth } = await setup();
    const type = await createTestDocumentType(db, { organizationId: user.organizationId });
    const before = await db.documentType.findUniqueOrThrow({ where: { id: type.id } });

    for (const bad of [
      {},
      { scope: 'COMPANY' },
      { isMedical: true },
      { active: false },
      { organizationId: user.organizationId },
      { defaultValidityDays: -1 },
    ]) {
      const res = await request(app).patch(`/api/document-types/${type.id}`).set(auth).send(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(await db.documentType.findUniqueOrThrow({ where: { id: type.id } })).toEqual(before);
  });

  it('answers 409 when the new name belongs to another type, but allows a recase of its own', async () => {
    const { app, user, auth } = await setup();
    await createTestDocumentType(db, { organizationId: user.organizationId, name: 'ART' });
    const other = await createTestDocumentType(db, {
      organizationId: user.organizationId,
      name: 'Seguro',
    });

    const dup = await request(app)
      .patch(`/api/document-types/${other.id}`)
      .set(auth)
      .send({ name: 'art' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('DOCUMENT_TYPE_NAME_TAKEN');

    const recase = await request(app)
      .patch(`/api/document-types/${other.id}`)
      .set(auth)
      .send({ name: 'SEGURO' });
    expect(recase.status).toBe(200);
    expect(recase.body.documentType.name).toBe('SEGURO');
  });

  it('is ADMIN and HSE only, and 404 for an unknown id', async () => {
    const { app, user, auth } = await setup();
    const type = await createTestDocumentType(db, { organizationId: user.organizationId });
    for (const role of ['SUPERVISOR', 'VIEWER']) {
      const other = await roleIn(app, user.organizationId, role);
      const res = await request(app)
        .patch(`/api/document-types/${type.id}`)
        .set(other)
        .send({ name: 'Nuevo nombre' });
      expect(res.status, role).toBe(403);
    }
    const missing = await request(app)
      .patch('/api/document-types/3f2b6d0e-0000-4000-8000-000000000009')
      .set(auth)
      .send({ name: 'Nuevo nombre' });
    expect(missing.status).toBe(404);
  });
});

describe('POST /api/document-types/:id/deactivate and /activate', () => {
  beforeEach(resetDatabase);

  it('deactivates and reactivates (never deletes), idempotently, with one audit row per change', async () => {
    const { app, user, auth } = await setup();
    const type = await createTestDocumentType(db, { organizationId: user.organizationId });

    const off = await request(app).post(`/api/document-types/${type.id}/deactivate`).set(auth);
    expect(off.status).toBe(200);
    expect(off.body.documentType.active).toBe(false);
    await request(app).post(`/api/document-types/${type.id}/deactivate`).set(auth).expect(200);
    expect(await db.auditLog.count({ where: { action: 'DOCUMENT_TYPE_DEACTIVATED' } })).toBe(1);

    const on = await request(app).post(`/api/document-types/${type.id}/activate`).set(auth);
    expect(on.status).toBe(200);
    expect(on.body.documentType.active).toBe(true);
    expect(await db.auditLog.count({ where: { action: 'DOCUMENT_TYPE_ACTIVATED' } })).toBe(1);
    expect(await db.documentType.count()).toBe(1);
  });

  it('is ADMIN and HSE only, and 404 for an unknown id', async () => {
    const { app, user, auth } = await setup();
    const type = await createTestDocumentType(db, { organizationId: user.organizationId });
    for (const role of ['SUPERVISOR', 'VIEWER']) {
      const other = await roleIn(app, user.organizationId, role);
      for (const action of ['deactivate', 'activate']) {
        const res = await request(app).post(`/api/document-types/${type.id}/${action}`).set(other);
        expect(res.status, `${role} ${action}`).toBe(403);
      }
    }
    const missing = await request(app)
      .post('/api/document-types/3f2b6d0e-0000-4000-8000-000000000009/deactivate')
      .set(auth);
    expect(missing.status).toBe(404);
  });
});
