import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createOrgWithUser } from './support/factories.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from './support/test-db.js';

/**
 * The database itself (not only the code) guarantees that a child row belongs to the same
 * organization as its parent user: composite FKs (userId, organizationId) -> User(id, organizationId).
 * These tests use the UNSCOPED client on purpose: they simulate a bug that bypasses the scoped one.
 */

const db = getTestPrisma();

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);

const future = () => new Date(Date.now() + 60_000);

async function twoOrganizations() {
  const a = await createOrgWithUser(db, 'Ana');
  const b = await createOrgWithUser(db, 'Beto');
  return { a, b };
}

const foreignKeyViolation = { code: 'P2003' };

describe('RefreshToken.userId', () => {
  const refreshToken = (organizationId: string, userId: string) =>
    db.refreshToken.create({
      data: {
        organizationId,
        userId,
        familyId: randomUUID(),
        tokenHash: `hash-${randomUUID()}`,
        expiresAt: future(),
      },
    });

  it('accepts a user of the same organization', async () => {
    const { a } = await twoOrganizations();
    await expect(refreshToken(a.organizationId, a.userId)).resolves.toMatchObject({
      organizationId: a.organizationId,
      userId: a.userId,
    });
  });

  it('rejects a token of organization A pointing to a user of organization B', async () => {
    const { a, b } = await twoOrganizations();
    await expect(refreshToken(a.organizationId, b.userId)).rejects.toMatchObject(
      foreignKeyViolation,
    );
    expect(await db.refreshToken.count()).toBe(0);
  });
});

describe('UserToken.userId and UserToken.createdById', () => {
  const userToken = (data: { organizationId: string; userId: string; createdById?: string }) =>
    db.userToken.create({
      data: { type: 'INVITE', tokenHash: `hash-${randomUUID()}`, expiresAt: future(), ...data },
    });

  it('accepts same-organization owner and creator, and no creator at all', async () => {
    const { a } = await twoOrganizations();
    const other = await db.user.create({
      data: {
        organizationId: a.organizationId,
        email: 'second@example.test',
        firstName: 'Second',
        lastName: 'Tester',
        role: 'HSE',
      },
    });
    await expect(
      userToken({ organizationId: a.organizationId, userId: other.id, createdById: a.userId }),
    ).resolves.toMatchObject({ createdById: a.userId });
    // MATCH SIMPLE: a NULL createdById skips the check on purpose (system-created tokens).
    await expect(
      userToken({ organizationId: a.organizationId, userId: a.userId }),
    ).resolves.toMatchObject({ createdById: null });
  });

  it('rejects a token of organization A whose owner belongs to organization B', async () => {
    const { a, b } = await twoOrganizations();
    await expect(
      userToken({ organizationId: a.organizationId, userId: b.userId }),
    ).rejects.toMatchObject(foreignKeyViolation);
    expect(await db.userToken.count()).toBe(0);
  });

  it('rejects a token of organization A created by a user of organization B', async () => {
    const { a, b } = await twoOrganizations();
    await expect(
      userToken({ organizationId: a.organizationId, userId: a.userId, createdById: b.userId }),
    ).rejects.toMatchObject(foreignKeyViolation);
    expect(await db.userToken.count()).toBe(0);
  });
});

describe('moving a user to another organization (ON UPDATE RESTRICT)', () => {
  // CASCADE would silently carry the user's tokens into the other organization; RESTRICT makes
  // the database refuse the move while any token still points at the user.
  const moveUser = (userId: string, organizationId: string) =>
    db.user.update({ where: { id: userId }, data: { organizationId } });

  const expectMoveRejected = async (a: { userId: string; organizationId: string }, to: string) => {
    await expect(moveUser(a.userId, to)).rejects.toMatchObject(foreignKeyViolation);
    expect(await db.user.findUniqueOrThrow({ where: { id: a.userId } })).toMatchObject({
      organizationId: a.organizationId,
    });
  };

  it('is rejected while the user owns a refresh token', async () => {
    const { a, b } = await twoOrganizations();
    await db.refreshToken.create({
      data: {
        organizationId: a.organizationId,
        userId: a.userId,
        familyId: randomUUID(),
        tokenHash: `hash-${randomUUID()}`,
        expiresAt: future(),
      },
    });
    await expectMoveRejected(a, b.organizationId);
    expect(await db.refreshToken.count({ where: { organizationId: a.organizationId } })).toBe(1);
  });

  it('is rejected while the user owns a user token', async () => {
    const { a, b } = await twoOrganizations();
    await db.userToken.create({
      data: {
        organizationId: a.organizationId,
        userId: a.userId,
        type: 'INVITE',
        tokenHash: `hash-${randomUUID()}`,
        expiresAt: future(),
      },
    });
    await expectMoveRejected(a, b.organizationId);
  });

  it('is rejected while the user created a user token for someone else', async () => {
    const { a, b } = await twoOrganizations();
    const invited = await db.user.create({
      data: {
        organizationId: a.organizationId,
        email: 'invited@example.test',
        firstName: 'Invited',
        lastName: 'Tester',
        role: 'HSE',
      },
    });
    await db.userToken.create({
      data: {
        organizationId: a.organizationId,
        userId: invited.id,
        createdById: a.userId,
        type: 'INVITE',
        tokenHash: `hash-${randomUUID()}`,
        expiresAt: future(),
      },
    });
    await expectMoveRejected(a, b.organizationId);
  });
});

describe('composite foreign keys in the catalog', () => {
  it('all three refuse both delete and update of the referenced user (RESTRICT)', async () => {
    // A behavioral test cannot isolate the creator FK (moving its user also breaks the owner FK),
    // so the actions are read from pg_constraint: 'r' = RESTRICT.
    const rows = await db.$queryRaw<{ name: string; onUpdate: string; onDelete: string }[]>`
      SELECT conname AS name, confupdtype::text AS "onUpdate", confdeltype::text AS "onDelete"
      FROM pg_constraint
      WHERE contype = 'f' AND conname IN (
        'RefreshToken_userId_organizationId_fkey',
        'UserToken_userId_organizationId_fkey',
        'UserToken_createdById_organizationId_fkey'
      )
      ORDER BY conname`;
    expect(rows).toEqual([
      { name: 'RefreshToken_userId_organizationId_fkey', onUpdate: 'r', onDelete: 'r' },
      { name: 'UserToken_createdById_organizationId_fkey', onUpdate: 'r', onDelete: 'r' },
      { name: 'UserToken_userId_organizationId_fkey', onUpdate: 'r', onDelete: 'r' },
    ]);
  });
});

describe('Employee.supervisorId', () => {
  const employee = (data: { organizationId: string; supervisorId?: string; label: string }) =>
    db.employee.create({
      data: {
        fileNumber: `L-${data.label}`,
        firstName: 'Emp',
        lastName: 'Tester',
        dni: '12345678',
        cuil: `20-12345678-${data.label}`,
        category: 'Oficial',
        position: 'Soldador',
        hireDate: new Date('2026-03-15'),
        organizationId: data.organizationId,
        ...(data.supervisorId ? { supervisorId: data.supervisorId } : {}),
      },
    });

  it('accepts a same-organization supervisor, and no supervisor at all', async () => {
    const { a } = await twoOrganizations();
    await expect(
      employee({ organizationId: a.organizationId, supervisorId: a.userId, label: '1' }),
    ).resolves.toMatchObject({ supervisorId: a.userId });
    // MATCH SIMPLE: a NULL supervisorId skips the check on purpose (employee without supervisor).
    await expect(employee({ organizationId: a.organizationId, label: '2' })).resolves.toMatchObject(
      {
        supervisorId: null,
      },
    );
  });

  it('rejects an employee of organization A whose supervisor belongs to organization B', async () => {
    const { a, b } = await twoOrganizations();
    await expect(
      employee({ organizationId: a.organizationId, supervisorId: b.userId, label: '3' }),
    ).rejects.toMatchObject(foreignKeyViolation);
    expect(await db.employee.count()).toBe(0);
  });

  it('refuses both delete and update of the referenced user (RESTRICT)', async () => {
    const rows = await db.$queryRaw<{ onUpdate: string; onDelete: string }[]>`
      SELECT confupdtype::text AS "onUpdate", confdeltype::text AS "onDelete"
      FROM pg_constraint WHERE conname = 'Employee_supervisorId_organizationId_fkey'`;
    expect(rows).toEqual([{ onUpdate: 'r', onDelete: 'r' }]);
  });
});

describe('ClientRequirement', () => {
  async function fixtures() {
    const { a, b } = await twoOrganizations();
    const clientA = await db.client.create({
      data: { organizationId: a.organizationId, name: 'Cliente A', taxId: '30-00000101-1' },
    });
    const clientB = await db.client.create({
      data: { organizationId: b.organizationId, name: 'Cliente B', taxId: '30-00000103-8' },
    });
    const typeA = await db.documentType.create({
      data: { organizationId: a.organizationId, name: 'ART', scope: 'EMPLOYEE' },
    });
    const typeB = await db.documentType.create({
      data: { organizationId: b.organizationId, name: 'ART', scope: 'EMPLOYEE' },
    });
    return { a, b, clientA, clientB, typeA, typeB };
  }

  it('accepts a client and a document type of the same organization', async () => {
    const { a, clientA, typeA } = await fixtures();
    await expect(
      db.clientRequirement.create({
        data: { organizationId: a.organizationId, clientId: clientA.id, documentTypeId: typeA.id },
      }),
    ).resolves.toMatchObject({ clientId: clientA.id, documentTypeId: typeA.id });
  });

  it('rejects a requirement of organization A on a client of organization B', async () => {
    const { a, clientB, typeA } = await fixtures();
    await expect(
      db.clientRequirement.create({
        data: { organizationId: a.organizationId, clientId: clientB.id, documentTypeId: typeA.id },
      }),
    ).rejects.toMatchObject(foreignKeyViolation);
    expect(await db.clientRequirement.count()).toBe(0);
  });

  it('rejects a requirement of organization A on a document type of organization B', async () => {
    const { a, clientA, typeB } = await fixtures();
    await expect(
      db.clientRequirement.create({
        data: { organizationId: a.organizationId, clientId: clientA.id, documentTypeId: typeB.id },
      }),
    ).rejects.toMatchObject(foreignKeyViolation);
    expect(await db.clientRequirement.count()).toBe(0);
  });

  it('refuses to delete the referenced client or type while a requirement exists (RESTRICT)', async () => {
    const rows = await db.$queryRaw<{ name: string; onUpdate: string; onDelete: string }[]>`
      SELECT conname AS name, confupdtype::text AS "onUpdate", confdeltype::text AS "onDelete"
      FROM pg_constraint
      WHERE conname IN (
        'ClientRequirement_clientId_organizationId_fkey',
        'ClientRequirement_documentTypeId_organizationId_fkey')
      ORDER BY conname`;
    expect(rows).toEqual([
      { name: 'ClientRequirement_clientId_organizationId_fkey', onUpdate: 'r', onDelete: 'r' },
      {
        name: 'ClientRequirement_documentTypeId_organizationId_fkey',
        onUpdate: 'r',
        onDelete: 'r',
      },
    ]);
  });

  it('allows a type only once per client (unique)', async () => {
    const { a, clientA, typeA } = await fixtures();
    const data = {
      organizationId: a.organizationId,
      clientId: clientA.id,
      documentTypeId: typeA.id,
    };
    await db.clientRequirement.create({ data });
    await expect(db.clientRequirement.create({ data })).rejects.toMatchObject({ code: 'P2002' });
  });
});
