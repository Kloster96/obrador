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
