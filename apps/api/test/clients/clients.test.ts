import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestUser } from '../support/auth-helpers.js';
import { buildTestApp, signIn } from '../support/api.js';
import { nextTaxId } from '../support/factories.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

async function setup() {
  const app = buildTestApp();
  const admin = await createTestUser(db, { label: 'admin' });
  return { app, admin, auth: (await signIn(app, admin)).auth };
}

const body = (overrides: Record<string, unknown> = {}) => ({
  name: 'Planta Norte S.A.',
  taxId: '30-11111111-8',
  ...overrides,
});

describe('POST /api/clients', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('creates an active client with the CUIT in canonical form and audits it', async () => {
    const { app, admin, auth } = await setup();

    const res = await request(app)
      .post('/api/clients')
      .set(auth)
      .send(body({ taxId: '30111111118' }));

    expect(res.status).toBe(201);
    expect(Object.keys(res.body.client).sort()).toEqual([
      'active',
      'createdAt',
      'id',
      'name',
      'taxId',
    ]);
    expect(res.body.client).toMatchObject({
      name: 'Planta Norte S.A.',
      taxId: '30-11111111-8',
      active: true,
    });
    const row = await db.client.findUniqueOrThrow({ where: { id: res.body.client.id } });
    expect(row.organizationId).toBe(admin.organizationId);

    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'CLIENT_CREATED' } });
    expect(audit).toMatchObject({
      actorUserId: admin.id,
      entityType: 'Client',
      entityId: res.body.client.id,
    });
    expect(audit.after).toMatchObject({ name: 'Planta Norte S.A.', taxId: '30-11111111-8' });
  });

  it('answers 409 CLIENT_TAX_ID_TAKEN for the same CUIT, whatever the spelling', async () => {
    const { app, auth } = await setup();
    await request(app).post('/api/clients').set(auth).send(body()).expect(201);

    for (const taxId of ['30-11111111-8', '30111111118']) {
      const dup = await request(app)
        .post('/api/clients')
        .set(auth)
        .send(body({ name: 'Otra', taxId }));
      expect(dup.status, taxId).toBe(409);
      expect(dup.body.error.code).toBe('CLIENT_TAX_ID_TAKEN');
    }
    expect(await db.client.count()).toBe(1);
  });

  it('two simultaneous creations with the same CUIT: one 201, one 409', async () => {
    const { app, auth } = await setup();
    const [a, b] = await Promise.all(
      [body(), body({ name: 'Otra' })].map((sent) =>
        request(app).post('/api/clients').set(auth).send(sent),
      ),
    );
    expect([a!.status, b!.status].sort()).toEqual([201, 409]);
    expect([a!, b!].find((r) => r.status === 409)!.body.error.code).toBe('CLIENT_TAX_ID_TAKEN');
    expect(await db.client.count()).toBe(1);
  });

  it('lets two organizations have a client with the same CUIT', async () => {
    const { app, auth } = await setup();
    const otherAdmin = await createTestUser(db, { label: 'beto' });
    const other = await signIn(app, otherAdmin);

    await request(app).post('/api/clients').set(auth).send(body()).expect(201);
    await request(app).post('/api/clients').set(other.auth).send(body()).expect(201);
    expect(await db.client.count()).toBe(2);
  });

  it('rejects extra fields, a malformed CUIT and a missing name (strict schema)', async () => {
    const { app, auth } = await setup();
    const foreign = await createTestUser(db, { label: 'foreign' });

    for (const bad of [
      body({ organizationId: foreign.organizationId }),
      body({ active: false }),
      body({ id: '3f2b6d0e-0000-4000-8000-000000000009' }),
      body({ taxId: '30-123' }),
      body({ taxId: '30-87654321-9' }), // wrong check digit (the right one is 0)
      { taxId: '30-11111111-8' },
    ]) {
      const res = await request(app).post('/api/clients').set(auth).send(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(JSON.stringify(res.body)).not.toContain('87654321');
    }
    expect(await db.client.count()).toBe(0);
  });

  it('keeps working for an organization whose stored CUIT has a wrong check digit', async () => {
    // Organizations created before the check-digit rule are never re-validated when read.
    const app = buildTestApp();
    const org = await db.organization.create({
      data: { legalName: 'Vieja S.A.', taxId: '30-12345678-9' },
    });
    const admin = await createTestUser(db, { label: 'vieja', organizationId: org.id });
    const { auth } = await signIn(app, admin);

    expect((await request(app).get('/api/auth/me').set(auth)).status).toBe(200);
    await request(app).post('/api/clients').set(auth).send(body()).expect(201);
    expect((await request(app).get('/api/clients').set(auth)).body.meta.total).toBe(1);
  });

  it('is ADMIN only: HSE, SUPERVISOR and VIEWER get 403, no session gets 401', async () => {
    const { app, admin } = await setup();
    for (const role of ['HSE', 'SUPERVISOR', 'VIEWER'] as const) {
      const user = await createTestUser(db, {
        label: role.toLowerCase(),
        role,
        organizationId: admin.organizationId,
      });
      const { auth } = await signIn(app, user);
      const res = await request(app).post('/api/clients').set(auth).send(body());
      expect(res.status, role).toBe(403);
    }
    expect((await request(app).post('/api/clients').send(body())).status).toBe(401);
    expect(await db.client.count()).toBe(0);
  });
});

describe('GET /api/clients', () => {
  beforeEach(resetDatabase);

  it('lists only the own organization, paginated, with an active filter and a limit cap', async () => {
    const { app, admin, auth } = await setup();
    const foreign = await createTestUser(db, { label: 'foreign' });
    for (let i = 1; i <= 3; i++) {
      await db.client.create({
        data: {
          organizationId: admin.organizationId,
          name: `Cliente ${i}`,
          taxId: nextTaxId(),
          active: i !== 1,
        },
      });
    }
    await db.client.create({
      data: { organizationId: foreign.organizationId, name: 'Ajeno', taxId: '30-00000009-0' },
    });

    const all = await request(app).get('/api/clients').set(auth);
    expect(all.status).toBe(200);
    expect(all.body.meta).toMatchObject({ page: 1, limit: 20, total: 3 });
    expect(all.body.data.map((c: { name: string }) => c.name).sort()).toEqual([
      'Cliente 1',
      'Cliente 2',
      'Cliente 3',
    ]);
    expect(JSON.stringify(all.body)).not.toContain('Ajeno');

    const active = await request(app).get('/api/clients?active=true').set(auth);
    expect(active.body.meta.total).toBe(2);
    const inactive = await request(app).get('/api/clients?active=false').set(auth);
    expect(inactive.body.data.map((c: { name: string }) => c.name)).toEqual(['Cliente 1']);

    const page = await request(app).get('/api/clients?limit=2&page=2').set(auth);
    expect(page.body.data).toHaveLength(1);
    expect(page.body.meta).toMatchObject({ page: 2, limit: 2, total: 3, totalPages: 2 });
    expect((await request(app).get('/api/clients?limit=5000').set(auth)).body.meta.limit).toBe(100);
    expect((await request(app).get('/api/clients?organizationId=x').set(auth)).status).toBe(400);
  });

  it('is readable by every human role', async () => {
    const { app, admin } = await setup();
    for (const role of ['HSE', 'SUPERVISOR', 'VIEWER'] as const) {
      const user = await createTestUser(db, {
        label: role.toLowerCase(),
        role,
        organizationId: admin.organizationId,
      });
      const { auth } = await signIn(app, user);
      expect((await request(app).get('/api/clients').set(auth)).status, role).toBe(200);
    }
    expect((await request(app).get('/api/clients')).status).toBe(401);
  });
});
