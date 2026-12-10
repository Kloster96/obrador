import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createLastAdminGuard } from '../../src/accounts/last-admin-guard.js';
import { AppError } from '../../src/http/errors.js';
import { createTestUser } from '../support/auth-helpers.js';
import { createTestEmployee } from '../support/factories.js';
import { buildTestApp, signIn } from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();
const srcDir = fileURLToPath(new URL('../../src', import.meta.url));

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'generated' ? [] : sources(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });

/** Source without comments, so prose that mentions a forbidden call cannot hide or fake one. */
const code = (file: string) =>
  readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

/** A raw-query CALL (member access + call/template), not a string that merely names the method. */
const RAW_CALL = /\.\$(queryRaw|executeRaw)(Unsafe)?\s*[(`<]/;
const UNSAFE_CALL = /\.\$(queryRaw|executeRaw)Unsafe\b/;

const activeAdmins = (organizationId: string) =>
  db.user.count({ where: { organizationId, role: 'ADMIN', isActive: true } });

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

/** Tries to lock the active ADMIN rows of an organization without waiting (autocommit). */
const tryLock = (organizationId: string) =>
  db.$queryRaw`SELECT "id" FROM "User" WHERE "organizationId" = ${organizationId} AND "role" = 'ADMIN' AND "isActive" = true FOR UPDATE NOWAIT`;

describe('last-admin guard: race conditions', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('two concurrent cross-deactivations: exactly one wins, the org keeps an active ADMIN', async () => {
    for (let round = 0; round < 6; round++) {
      const app = buildTestApp();
      const a = await createTestUser(db, { label: `a${round}` });
      const b = await createTestUser(db, { label: `b${round}`, organizationId: a.organizationId });
      const sessionA = await signIn(app, a);
      const sessionB = await signIn(app, b);

      const [resA, resB] = await Promise.all([
        request(app).post(`/api/users/${b.id}/deactivate`).set(sessionA.auth),
        request(app).post(`/api/users/${a.id}/deactivate`).set(sessionB.auth),
      ]);

      // The loser either reaches the guard (409 CONFLICT) or, when the winner committed before its
      // requireAuth reload, is already deactivated (401). Never two successes.
      const statuses = [resA.status, resB.status].sort();
      expect(statuses[0]).toBe(200);
      expect([401, 409]).toContain(statuses[1]);
      expect(await activeAdmins(a.organizationId)).toBe(1);
    }
  });

  it('two truly concurrent guarded deactivations (service level): one succeeds, one gets CONFLICT', async () => {
    const guard = createLastAdminGuard(db);
    for (let round = 0; round < 6; round++) {
      const a = await createTestUser(db, { label: `e${round}` });
      const b = await createTestUser(db, { label: `f${round}`, organizationId: a.organizationId });

      const results = await Promise.allSettled([
        guard.run(a.organizationId, b.id, (tx) => tx.updateTarget({ isActive: false })),
        guard.run(a.organizationId, a.id, (tx) => tx.updateTarget({ isActive: false })),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toMatchObject({ status: 409, code: 'CONFLICT' });
      expect(await activeAdmins(a.organizationId)).toBe(1);
    }
  });

  it('two concurrent cross-demotions: exactly one wins, the org keeps an active ADMIN', async () => {
    for (let round = 0; round < 6; round++) {
      const app = buildTestApp();
      const a = await createTestUser(db, { label: `c${round}` });
      const b = await createTestUser(db, { label: `d${round}`, organizationId: a.organizationId });
      const sessionA = await signIn(app, a);
      const sessionB = await signIn(app, b);

      const [resA, resB] = await Promise.all([
        request(app).patch(`/api/users/${b.id}`).set(sessionA.auth).send({ role: 'VIEWER' }),
        request(app).patch(`/api/users/${a.id}`).set(sessionB.auth).send({ role: 'VIEWER' }),
      ]);

      expect([resA.status, resB.status].sort()).toEqual([200, 409]);
      expect(await activeAdmins(a.organizationId)).toBe(1);
    }
  });
});

describe('last-admin guard: organization isolation (condition 3)', () => {
  beforeEach(resetDatabase);

  async function twoOrgs() {
    const a1 = await createTestUser(db, { label: 'a1' });
    const a2 = await createTestUser(db, { label: 'a2', organizationId: a1.organizationId });
    const b1 = await createTestUser(db, { label: 'b1' });
    const b2 = await createTestUser(db, { label: 'b2', organizationId: b1.organizationId });
    return { a1, a2, b1, b2 };
  }

  it("org A's guard locks org A's ADMIN rows and never org B's (and vice versa)", async () => {
    const { a1, a2, b1, b2 } = await twoOrgs();
    const guard = createLastAdminGuard(db);

    for (const [held, other] of [
      [a1, b1],
      [b1, a1],
    ] as const) {
      const entered = deferred();
      const release = deferred();
      const running = guard.run(held.organizationId, held.id, async (tx) => {
        entered.resolve();
        await release.promise;
        return tx.updateTarget({ firstName: 'Locked' });
      });
      await entered.promise;

      // The held organization is locked...
      await expect(tryLock(held.organizationId)).rejects.toThrow();
      // ...the other one is untouched: lockable and updatable while the first lock is held.
      await expect(tryLock(other.organizationId)).resolves.toHaveLength(2);
      await db.user.update({ where: { id: other.id }, data: { lastName: 'Free' } });

      release.resolve();
      await running;
    }
    const fresh = async (id: string) => db.user.findUniqueOrThrow({ where: { id } });
    // What each operation really changed, in BOTH organizations: the guarded write (firstName)
    // on the held user and the concurrent plain update (lastName) on the other organization's.
    for (const admin of [a1, b1]) {
      expect(await fresh(admin.id)).toMatchObject({ firstName: 'Locked', lastName: 'Free' });
    }
    // The non-target ADMINs of each organization were never written.
    expect(await fresh(a2.id)).toMatchObject({ firstName: 'a2', lastName: 'Tester' });
    expect(await fresh(b2.id)).toMatchObject({ firstName: 'b2', lastName: 'Tester' });
  });

  it("another organization's guard is never blocked by a held lock", async () => {
    const { a1, b1 } = await twoOrgs();
    const guard = createLastAdminGuard(db);
    const entered = deferred();
    const release = deferred();
    const holding = guard.run(a1.organizationId, a1.id, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;

    const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 3000));
    const outcome = await Promise.race([
      guard.run(b1.organizationId, b1.id, (tx) => tx.updateTarget({ isActive: false })),
      timeout,
    ]);
    expect(outcome).not.toBe('timeout');

    release.resolve();
    await holding;
  });

  it("org B's admins never satisfy org A's last-admin check", async () => {
    const a = await createTestUser(db, { label: 'solo' });
    const b1 = await createTestUser(db, { label: 'b1' });
    await createTestUser(db, { label: 'b2', organizationId: b1.organizationId });
    await createTestUser(db, { label: 'b3', organizationId: b1.organizationId });
    const guard = createLastAdminGuard(db);

    const attempt = guard.run(a.organizationId, a.id, (tx) => tx.updateTarget({ isActive: false }));
    await expect(attempt).rejects.toBeInstanceOf(AppError);
    await expect(attempt).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
    expect((await db.user.findUniqueOrThrow({ where: { id: a.id } })).isActive).toBe(true);
  });

  it('cannot write to a user of another organization even if the id is known', async () => {
    const a = await createTestUser(db, { label: 'a1' });
    await createTestUser(db, { label: 'a2', organizationId: a.organizationId });
    const foreign = await createTestUser(db, { label: 'foreign' });
    const guard = createLastAdminGuard(db);

    await expect(
      guard.run(a.organizationId, foreign.id, (tx) => tx.updateTarget({ role: 'VIEWER' })),
    ).rejects.toThrow();
    expect((await db.user.findUniqueOrThrow({ where: { id: foreign.id } })).role).toBe('ADMIN');
  });
});

describe('last-admin guard: unassignSupervisedEmployees isolation', () => {
  beforeEach(resetDatabase);

  it("org A's guard never unassigns the employees supervised by a user of org B", async () => {
    const adminA = await createTestUser(db, { label: 'a' });
    const adminB = await createTestUser(db, { label: 'b' });
    const supervisorB = await createTestUser(db, {
      label: 'sup-b',
      role: 'SUPERVISOR',
      organizationId: adminB.organizationId,
    });
    const employeeB = await createTestEmployee(db, {
      organizationId: adminB.organizationId,
      supervisorId: supervisorB.id,
    });

    // Called directly (no service load(), which would 404 first): only the guard's own explicit
    // organization condition stands between org A and org B's rows.
    const unassigned = await createLastAdminGuard(db).run(
      adminA.organizationId,
      supervisorB.id,
      (tx) => tx.unassignSupervisedEmployees(),
    );

    expect(unassigned).toEqual([]);
    expect(
      (await db.employee.findUniqueOrThrow({ where: { id: employeeB.id } })).supervisorId,
    ).toBe(supervisorB.id);
  });
});

describe('last-admin guard: raw query hygiene (conditions 1 and 2)', () => {
  it('no $queryRawUnsafe / $executeRawUnsafe anywhere in apps/api/src (condition 1)', () => {
    const offenders = sources(srcDir)
      .filter((file) => UNSAFE_CALL.test(code(file)))
      .map((file) => relative(srcDir, file));
    expect(offenders).toEqual([]);
  });

  it('raw queries only exist in the guard module, via the Prisma.sql tagged template', () => {
    const rawUsers = sources(srcDir)
      .filter((file) => RAW_CALL.test(code(file)))
      .map((file) => relative(srcDir, file));
    expect(rawUsers).toEqual(['accounts/last-admin-guard.ts']);
    const source = readFileSync(join(srcDir, 'accounts/last-admin-guard.ts'), 'utf8');
    expect(source).toContain('Prisma.sql`');
    expect(source).toMatch(/\.\$queryRaw<[^>]*>\(\s*Prisma\.sql`/);
  });

  it('the locking query has the explicit organizationId condition (condition 2)', () => {
    const source = readFileSync(join(srcDir, 'accounts/last-admin-guard.ts'), 'utf8');
    expect(source).toContain('"organizationId" = ${organizationId}');
    expect(source).toContain('FOR UPDATE');
  });
});
