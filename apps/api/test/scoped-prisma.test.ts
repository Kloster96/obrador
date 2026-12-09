import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { scopedPrisma } from '../src/db/scoped-prisma.js';
import { createOrgWithUser } from './support/factories.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from './support/test-db.js';

const db = getTestPrisma();

let a: Awaited<ReturnType<typeof createOrgWithUser>>;
let b: Awaited<ReturnType<typeof createOrgWithUser>>;

beforeEach(async () => {
  await resetDatabase();
  a = await createOrgWithUser(db, 'a');
  b = await createOrgWithUser(db, 'b');
});
afterAll(disconnectTestPrisma);

describe('scopedPrisma: reads', () => {
  it('findMany and count only see the own organization', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    const users = await scoped.user.findMany();
    expect(users.map((u) => u.id)).toEqual([a.userId]);
    expect(await scoped.user.count()).toBe(1);
  });

  it('cannot read another organization row by guessing its id', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    expect(await scoped.user.findUnique({ where: { id: b.userId } })).toBeNull();
    expect(await scoped.user.findFirst({ where: { id: b.userId } })).toBeNull();
    expect(await scoped.user.findUnique({ where: { email: b.email } })).toBeNull();
    await expect(scoped.user.findUniqueOrThrow({ where: { id: b.userId } })).rejects.toThrow();
    await expect(scoped.user.findFirstOrThrow({ where: { id: b.userId } })).rejects.toThrow();
  });

  it('cannot widen the scope by passing another organizationId in where', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    expect(await scoped.user.findMany({ where: { organizationId: b.organizationId } })).toEqual([]);
    expect(
      await scoped.user.findMany({
        where: {
          OR: [{ organizationId: b.organizationId }, { id: a.userId }, { id: b.userId }],
        },
      }),
    ).toHaveLength(1);
    expect(await scoped.user.count({ where: { organizationId: b.organizationId } })).toBe(0);
  });

  it('aggregate and groupBy are scoped', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    const agg = await scoped.user.aggregate({ _count: { _all: true } });
    expect(agg._count._all).toBe(1);
    const groups = await scoped.user.groupBy({ by: ['role'], _count: { _all: true } });
    expect(groups).toEqual([{ role: 'ADMIN', _count: { _all: 1 } }]);
  });

  it('the Organization model only exposes the own organization', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    const orgs = await scoped.organization.findMany();
    expect(orgs.map((o) => o.id)).toEqual([a.organizationId]);
    expect(await scoped.organization.findUnique({ where: { id: b.organizationId } })).toBeNull();
  });
});

describe('scopedPrisma: writes', () => {
  it('update by a guessed id of another organization fails and changes nothing', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    await expect(
      scoped.user.update({ where: { id: b.userId }, data: { firstName: 'Hacked' } }),
    ).rejects.toThrow();
    expect((await db.user.findUniqueOrThrow({ where: { id: b.userId } })).firstName).toBe('b');
  });

  it('updateMany only touches the own organization', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    const result = await scoped.user.updateMany({ data: { firstName: 'Changed' } });
    expect(result.count).toBe(1);
    expect((await db.user.findUniqueOrThrow({ where: { id: a.userId } })).firstName).toBe(
      'Changed',
    );
    expect((await db.user.findUniqueOrThrow({ where: { id: b.userId } })).firstName).toBe('b');
  });

  it('update cannot move a row to another organization', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    await scoped.user.update({
      where: { id: a.userId },
      data: { organizationId: b.organizationId, lastName: 'X' },
    });
    const user = await db.user.findUniqueOrThrow({ where: { id: a.userId } });
    expect(user.organizationId).toBe(a.organizationId);
    expect(user.lastName).toBe('X');

    await scoped.user.updateMany({ data: { organizationId: b.organizationId } });
    expect((await db.user.findUniqueOrThrow({ where: { id: a.userId } })).organizationId).toBe(
      a.organizationId,
    );
  });

  it('delete by a guessed id of another organization fails and deletes nothing', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    await expect(scoped.user.delete({ where: { id: b.userId } })).rejects.toThrow();
    expect(await db.user.count({ where: { id: b.userId } })).toBe(1);
  });

  it('deleteMany only deletes rows of the own organization', async () => {
    const scoped = scopedPrisma(db, a.organizationId);
    await db.auditLog.create({
      data: {
        organizationId: a.organizationId,
        action: 'X',
        entityType: 'User',
        entityId: a.userId,
      },
    });
    await db.auditLog.create({
      data: {
        organizationId: b.organizationId,
        action: 'X',
        entityType: 'User',
        entityId: b.userId,
      },
    });

    const result = await scoped.auditLog.deleteMany();
    expect(result.count).toBe(1);
    expect(await db.auditLog.count({ where: { organizationId: b.organizationId } })).toBe(1);
  });

  it('create injects organizationId and ignores an attempt to override it', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    const created = await scoped.auditLog.create({
      data: { action: 'X', entityType: 'User', entityId: 'e1', organizationId: b.organizationId },
    });
    expect(created.organizationId).toBe(a.organizationId);

    const withoutIt = await scoped.auditLog.create({
      data: { action: 'Y', entityType: 'User', entityId: 'e2' },
    });
    expect(withoutIt.organizationId).toBe(a.organizationId);
  });

  it('createMany and createManyAndReturn inject organizationId into every row', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    await scoped.auditLog.createMany({
      data: [
        { action: 'X', entityType: 'User', entityId: '1', organizationId: b.organizationId },
        { action: 'X', entityType: 'User', entityId: '2' },
      ],
    });
    const returned = await scoped.auditLog.createManyAndReturn({
      data: [{ action: 'Y', entityType: 'User', entityId: '3', organizationId: b.organizationId }],
    });
    expect(returned.every((row) => row.organizationId === a.organizationId)).toBe(true);
    expect(await db.auditLog.count({ where: { organizationId: b.organizationId } })).toBe(0);
    expect(await db.auditLog.count({ where: { organizationId: a.organizationId } })).toBe(3);
  });

  it('upsert never updates a row of another organization', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    await scoped.user.upsert({
      where: { id: b.userId },
      update: { firstName: 'Hacked' },
      create: {
        organizationId: b.organizationId,
        email: 'new@example.test',
        firstName: 'New',
        lastName: 'User',
        role: 'VIEWER',
      },
    });
    expect((await db.user.findUniqueOrThrow({ where: { id: b.userId } })).firstName).toBe('b');
    const created = await db.user.findUniqueOrThrow({ where: { email: 'new@example.test' } });
    expect(created.organizationId).toBe(a.organizationId);
  });

  it('the Organization model cannot be created through the scoped client', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    await expect(
      scoped.organization.create({ data: { legalName: 'Evil', taxId: '1' } }),
    ).rejects.toThrow(/organization/i);
  });
});

describe('scopedPrisma: forbidden escape hatches', () => {
  it('rejects raw queries, which cannot be scoped', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    await expect(scoped.$queryRaw`SELECT 1`).rejects.toThrow(/raw/i);
    await expect(scoped.$executeRaw`SELECT 1`).rejects.toThrow(/raw/i);
    await expect(scoped.$queryRawUnsafe('SELECT 1')).rejects.toThrow(/raw/i);
    await expect(scoped.$executeRawUnsafe('SELECT 1')).rejects.toThrow(/raw/i);
  });

  it('rejects nested relation writes, which would bypass the injection', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    await expect(
      scoped.user.update({
        where: { id: a.userId },
        data: { refreshTokens: { deleteMany: {} } },
      }),
    ).rejects.toThrow(/nested/i);
    expect(
      await scoped.user.update({ where: { id: a.userId }, data: { firstName: 'Fine' } }),
    ).toMatchObject({ firstName: 'Fine' });
  });

  it('rejects an invalid organizationId at construction time', () => {
    expect(() => scopedPrisma(db, '')).toThrow(/organizationId/);
  });
});

describe('scopedPrisma: relations fail closed', () => {
  // Relation traversal (include, relation select, relation filters) would reach other models
  // without the organization filter, so the scoped client rejects it instead of letting it through.
  const bad = <T>(args: T) => args as never;

  it('rejects include on every operation that accepts it', async () => {
    const scoped = scopedPrisma(db, a.organizationId);
    const include = { organization: true };

    await expect(scoped.user.findMany(bad({ include }))).rejects.toThrow(/include/i);
    await expect(scoped.user.findFirst(bad({ include }))).rejects.toThrow(/include/i);
    await expect(scoped.user.findFirstOrThrow(bad({ include }))).rejects.toThrow(/include/i);
    await expect(scoped.user.findUnique(bad({ where: { id: a.userId }, include }))).rejects.toThrow(
      /include/i,
    );
    await expect(
      scoped.user.findUniqueOrThrow(bad({ where: { id: a.userId }, include })),
    ).rejects.toThrow(/include/i);
    await expect(
      scoped.user.update(bad({ where: { id: a.userId }, data: { firstName: 'X' }, include })),
    ).rejects.toThrow(/include/i);
    await expect(
      scoped.user.create(
        bad({
          data: { email: 'n@example.test', firstName: 'N', lastName: 'N', role: 'VIEWER' },
          include,
        }),
      ),
    ).rejects.toThrow(/include/i);
    await expect(scoped.user.delete(bad({ where: { id: a.userId }, include }))).rejects.toThrow(
      /include/i,
    );
    // Nothing was written by the rejected update/create/delete.
    expect(await scoped.user.count()).toBe(1);
    expect((await scoped.user.findFirstOrThrow()).firstName).toBe('a');
  });

  it('rejects a select that selects a relation, nested or as a count', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    await expect(scoped.user.findMany(bad({ select: { organization: true } }))).rejects.toThrow(
      /relation/i,
    );
    await expect(
      scoped.user.findFirst(bad({ select: { id: true, refreshTokens: { select: { id: true } } } })),
    ).rejects.toThrow(/relation/i);
    await expect(
      scoped.user.findMany(bad({ select: { _count: { select: { refreshTokens: true } } } })),
    ).rejects.toThrow(/relation/i);
    await expect(scoped.organization.findFirst(bad({ select: { users: true } }))).rejects.toThrow(
      /relation/i,
    );
    await expect(
      scoped.user.update(
        bad({ where: { id: a.userId }, data: { firstName: 'X' }, select: { organization: true } }),
      ),
    ).rejects.toThrow(/relation/i);
  });

  it('rejects a where that filters through a relation, at any depth and operation', async () => {
    const scoped = scopedPrisma(db, a.organizationId);
    const viaOrg = { organization: { legalName: { contains: 'Org' } } };
    const viaMany = { refreshTokens: { some: {} } };

    await expect(scoped.user.findMany(bad({ where: viaOrg }))).rejects.toThrow(/relation/i);
    await expect(scoped.user.findFirst(bad({ where: viaMany }))).rejects.toThrow(/relation/i);
    await expect(scoped.user.count(bad({ where: viaOrg }))).rejects.toThrow(/relation/i);
    await expect(scoped.user.aggregate(bad({ where: viaOrg, _count: true }))).rejects.toThrow(
      /relation/i,
    );
    await expect(
      scoped.user.groupBy(bad({ by: ['role'], where: viaMany, _count: true })),
    ).rejects.toThrow(/relation/i);
    await expect(scoped.user.deleteMany(bad({ where: viaOrg }))).rejects.toThrow(/relation/i);
    await expect(
      scoped.user.updateMany(bad({ where: viaOrg, data: { firstName: 'X' } })),
    ).rejects.toThrow(/relation/i);
    await expect(
      scoped.user.findUnique(bad({ where: { id: a.userId, ...viaOrg } })),
    ).rejects.toThrow(/relation/i);
    // Nested in AND / OR / NOT (object or array form).
    await expect(
      scoped.user.findMany(bad({ where: { OR: [{ id: a.userId }, viaOrg] } })),
    ).rejects.toThrow(/relation/i);
    await expect(
      scoped.user.findMany(bad({ where: { AND: { NOT: [{ AND: [viaMany] }] } } })),
    ).rejects.toThrow(/relation/i);
    await expect(scoped.user.findMany(bad({ where: { NOT: viaOrg } }))).rejects.toThrow(
      /relation/i,
    );
    // Other-tenant data was neither deleted nor changed.
    expect(await db.user.count()).toBe(2);
  });

  it('rejects ordering through a relation', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    await expect(
      scoped.user.findMany(bad({ orderBy: { organization: { legalName: 'asc' } } })),
    ).rejects.toThrow(/relation/i);
    await expect(
      scoped.user.findMany(
        bad({ orderBy: [{ firstName: 'asc' }, { refreshTokens: { _count: 'asc' } }] }),
      ),
    ).rejects.toThrow(/relation/i);
  });

  it('still allows scalar selects, scalar filters and scalar ordering', async () => {
    const scoped = scopedPrisma(db, a.organizationId);

    const rows = await scoped.user.findMany({
      select: { id: true, email: true, organizationId: true },
      where: { OR: [{ role: 'ADMIN' }, { isActive: true }], NOT: { email: b.email } },
      orderBy: [{ firstName: 'asc' }, { createdAt: 'desc' }],
    });
    expect(rows).toEqual([{ id: a.userId, email: a.email, organizationId: a.organizationId }]);

    expect(await scoped.user.findUnique({ where: { id: a.userId }, select: { id: true } })).toEqual(
      { id: a.userId },
    );
    expect(
      await scoped.user.update({
        where: { id: a.userId },
        data: { firstName: 'Ana' },
        select: { firstName: true },
      }),
    ).toEqual({ firstName: 'Ana' });
    expect(
      await scoped.user.groupBy({
        by: ['role'],
        where: { isActive: true },
        _count: { _all: true },
      }),
    ).toEqual([{ role: 'ADMIN', _count: { _all: 1 } }]);
    // `include: undefined` (e.g. an optional spread) is not an include.
    expect(await scoped.user.findMany({ include: undefined })).toHaveLength(1);
  });
});
