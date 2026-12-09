import { createHash, createHmac } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { LOCKOUT_MINUTES } from '../../src/auth/lockout.js';
import type { PasswordHasher } from '../../src/auth/password-hasher.js';
import { TEST_PASSWORD, createTestUser, testHasher } from '../support/auth-helpers.js';
import {
  LOGIN_THROTTLE_SECRET,
  buildTestApp,
  buildTestEnv,
  cookieValue,
  loginAs,
  signIn,
  tokenSentTo,
  bearer,
  CSRF,
} from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();
const WRONG = 'wrong password here';
const GHOST = 'ghost@example.test';

type App = ReturnType<typeof buildTestApp>;

const attempt = (app: App, email: string, password: string) =>
  request(app).post('/api/auth/login').send({ email, password });

/** What a client can observe, minus the per-request id. */
const observable = (res: request.Response) => ({
  status: res.status,
  body: { ...res.body, error: res.body.error && { ...res.body.error, requestId: '<id>' } },
  cookie: cookieValue(res, 'refresh_token'),
});

describe('login throttle (does not reveal whether an account exists)', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('answers a known and an unknown email with identical statuses and bodies, before and after the lock', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });

    const sequence = async (email: string, correctPassword: string) => {
      const out = [];
      for (let i = 0; i < 6; i++) out.push(observable(await attempt(app, email, WRONG)));
      out.push(observable(await attempt(app, email, correctPassword)));
      out.push(observable(await attempt(app, email, WRONG)));
      return out;
    };

    const known = await sequence(user.email, user.password);
    const unknown = await sequence(GHOST, 'whatever password');

    expect(known.map((r) => r.status)).toEqual([401, 401, 401, 401, 401, 423, 423, 423]);
    expect(unknown).toEqual(known); // deep equality: statuses, error bodies, cookies
    expect(known[5]?.body.error.code).toBe('ACCOUNT_LOCKED');
    expect(known[0]?.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(known[5]?.body.error.message).toBe(
      'Demasiados intentos fallidos. Probá de nuevo en 15 minutos o recuperá tu contraseña.',
    );
  });

  it('keeps answering 423 for the correct password while locked', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    for (let i = 0; i < 5; i++) await loginAs(app, user, WRONG);

    const res = await loginAs(app, user);
    expect(res.status).toBe(423);
    expect(res.body.error.code).toBe('ACCOUNT_LOCKED');
    expect(cookieValue(res, 'refresh_token')).toBeUndefined();
  });

  it('is temporary: login works after the lock expires and the counter restarted', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    for (let i = 0; i < 5; i++) await loginAs(app, user, WRONG);

    const row = await db.loginThrottle.findFirstOrThrow();
    const minutes = ((row.lockedUntil?.getTime() ?? 0) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(LOCKOUT_MINUTES - 1);
    expect(minutes).toBeLessThanOrEqual(LOCKOUT_MINUTES);

    await db.loginThrottle.updateMany({ data: { lockedUntil: new Date(Date.now() - 1000) } });
    // Counter restarted: 4 failures do not lock again, then the right password works.
    for (let i = 0; i < 4; i++) expect((await loginAs(app, user, WRONG)).status).toBe(401);
    expect((await loginAs(app, user)).status).toBe(200);
    expect(await db.loginThrottle.count()).toBe(0); // success resets the row
  });

  it('expires the lock for unknown emails too', async () => {
    const app = buildTestApp();
    for (let i = 0; i < 5; i++) await attempt(app, GHOST, WRONG);
    expect((await attempt(app, GHOST, WRONG)).status).toBe(423);

    await db.loginThrottle.updateMany({ data: { lockedUntil: new Date(Date.now() - 1000) } });
    expect((await attempt(app, GHOST, WRONG)).status).toBe(401);
  });

  it('counts deactivated and not-yet-activated users like any other failure', async () => {
    const app = buildTestApp();
    const inactive = await createTestUser(db, { label: 'off', isActive: false });
    for (let i = 0; i < 5; i++) await loginAs(app, inactive);
    expect((await loginAs(app, inactive)).status).toBe(423);
  });

  it('stores only HMAC-SHA256(secret, normalized email), never the email or a plain SHA-256', async () => {
    const app = buildTestApp();
    await attempt(app, `  ${GHOST.toUpperCase()} `, WRONG);

    const rows = await db.loginThrottle.findMany();
    expect(rows).toHaveLength(1);
    const expected = createHmac('sha256', LOGIN_THROTTLE_SECRET).update(GHOST).digest('hex');
    expect(rows[0]?.keyHash).toBe(expected);
    expect(rows[0]?.keyHash).not.toBe(createHash('sha256').update(GHOST).digest('hex'));
    expect(JSON.stringify(rows)).not.toContain('ghost');
    expect(rows[0]).toMatchObject({ failedAttempts: 1, lockedUntil: null });
  });

  it('audits the lock without secrets', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    for (let i = 0; i < 5; i++) await loginAs(app, user, WRONG);
    await loginAs(app, user); // locked attempt

    const logs = await db.auditLog.findMany({ orderBy: { createdAt: 'asc' } });
    const locks = logs.filter((r) => r.action === 'AUTH_ACCOUNT_LOCKED');
    expect(locks).toHaveLength(1);
    expect(locks[0]).toMatchObject({ organizationId: user.organizationId, entityId: user.id });
    expect(locks[0]?.after).toHaveProperty('lockedUntil');
    expect(logs.filter((r) => r.action === 'AUTH_LOGIN_FAILURE').pop()?.after).toMatchObject({
      reason: 'locked',
    });

    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(WRONG);
    expect(serialized).not.toContain(LOGIN_THROTTLE_SECRET);
    expect(serialized).not.toContain(
      createHmac('sha256', LOGIN_THROTTLE_SECRET).update(user.email).digest('hex'),
    );
  });

  it('audits the lock of an unknown email without an organization', async () => {
    const app = buildTestApp();
    for (let i = 0; i < 5; i++) await attempt(app, GHOST, WRONG);
    const lock = await db.auditLog.findFirstOrThrow({ where: { action: 'AUTH_ACCOUNT_LOCKED' } });
    expect(lock).toMatchObject({ organizationId: null, entityId: 'unknown' });
  });

  it('removes stale unlocked rows opportunistically', async () => {
    const app = buildTestApp();
    const stale = await db.loginThrottle.create({ data: { keyHash: 'a'.repeat(64) } });
    const lockedStill = await db.loginThrottle.create({
      data: { keyHash: 'b'.repeat(64), lockedUntil: new Date(Date.now() + 60_000) },
    });
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await db.$executeRaw`UPDATE "LoginThrottle" SET "updatedAt" = ${old}`;

    await attempt(app, GHOST, WRONG); // any failure triggers the cleanup

    const ids = (await db.loginThrottle.findMany()).map((r) => r.id);
    expect(ids).not.toContain(stale.id);
    expect(ids).toContain(lockedStill.id);
    expect(ids).toHaveLength(2); // the locked one + the fresh row for GHOST
  });
});

describe('login throttle under parallel guesses', () => {
  beforeEach(resetDatabase);

  /** The test hasher, counting real verifications and holding `held` ones until `release()`. */
  function gatedHasher(held: string = WRONG) {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let fifth!: () => void;
    const fiveStarted = new Promise<void>((resolve) => (fifth = resolve));
    const counts = { verify: 0 };
    const hasher: PasswordHasher = {
      hash: (pw) => testHasher.hash(pw),
      verifyDummy: (pw) => testHasher.verifyDummy(pw),
      async verify(hash, pw) {
        counts.verify++;
        if (counts.verify === 5) fifth();
        if (pw === held) await gate; // other passwords are never held back
        return testHasher.verify(hash, pw);
      },
    };
    return { hasher, counts, fiveStarted, release: () => open() };
  }

  it('evaluates at most 5 passwords in a burst and rejects a correct guess sent after them with 423', async () => {
    const { hasher, counts, fiveStarted, release } = gatedHasher();
    const app = buildTestApp({ hasher });
    const user = await createTestUser(db, { label: 'ana' });

    // 19 wrong guesses in flight at once. With check-then-act all of them would reach verify().
    const wrong = Array.from({ length: 19 }, () => loginAs(app, user, WRONG).then((r) => r));
    await fiveStarted; // five password checks are running (and held)
    const correct = await loginAs(app, user); // the right password, after the 5th wrong guess
    release();
    const results = await Promise.all(wrong);

    expect(correct.status).toBe(423);
    expect(correct.body.error.code).toBe('ACCOUNT_LOCKED');
    expect(cookieValue(correct, 'refresh_token')).toBeUndefined();
    expect(counts.verify).toBe(5);
    expect(results.filter((r) => r.status === 401)).toHaveLength(5);
    expect(results.filter((r) => r.status === 423)).toHaveLength(14);
    expect(await db.refreshToken.count()).toBe(0);
    // The burst left the key locked.
    expect((await loginAs(app, user)).status).toBe(423);
  });

  it('does not log in a correct guess whose check finished after a concurrent failure locked the key', async () => {
    const { hasher, counts, release } = gatedHasher(TEST_PASSWORD);
    const app = buildTestApp({ hasher });
    const user = await createTestUser(db, { label: 'ana' });

    const correct = loginAs(app, user).then((r) => r); // takes slot 1, its check is held
    while (counts.verify < 1) await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 4; i++) expect((await loginAs(app, user, WRONG)).status).toBe(401);
    expect(await db.loginThrottle.findFirstOrThrow()).toMatchObject({
      lockedUntil: expect.any(Date),
    });
    release();

    const res = await correct;
    expect(res.status).toBe(423);
    expect(cookieValue(res, 'refresh_token')).toBeUndefined();
    expect(await db.refreshToken.count()).toBe(0);
  });

  it('frees slots left taken by attempts that never finished (no lock was set)', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    const keyHash = createHmac('sha256', LOGIN_THROTTLE_SECRET).update(user.email).digest('hex');
    await db.loginThrottle.create({ data: { keyHash, failedAttempts: 5 } });
    expect((await loginAs(app, user, WRONG)).status).toBe(423); // 5 attempts could be in flight

    const old = new Date(Date.now() - 2 * 60 * 1000);
    await db.$executeRaw`UPDATE "LoginThrottle" SET "updatedAt" = ${old}`;
    expect((await loginAs(app, user, WRONG)).status).toBe(401);
    expect((await db.loginThrottle.findFirstOrThrow()).failedAttempts).toBe(1);
  });

  it('answers a burst for an unknown email exactly like one for an existing email', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'ana' });
    const burst = async (email: string) => {
      const out = await Promise.all(Array.from({ length: 20 }, () => attempt(app, email, WRONG)));
      return out
        .map(observable)
        .map((o) => JSON.stringify(o))
        .sort();
    };
    const known = await burst(user.email);
    const unknown = await burst(GHOST);
    expect(unknown).toEqual(known);
    expect(known.filter((o) => o.includes('"status":401'))).toHaveLength(5);
    expect(known.filter((o) => o.includes('"status":423'))).toHaveLength(15);
  });
});

describe('ADMIN unlock', () => {
  beforeEach(resetDatabase);

  async function lockedVictim() {
    const ctx = buildTestEnv();
    const admin = await createTestUser(db, { label: 'boss', role: 'ADMIN' });
    const victim = await createTestUser(db, {
      label: 'victim',
      role: 'SUPERVISOR',
      organizationId: admin.organizationId,
    });
    for (let i = 0; i < 5; i++) await loginAs(ctx.app, victim, WRONG);
    expect((await loginAs(ctx.app, victim)).status).toBe(423);
    return { ...ctx, admin, victim };
  }

  it('clears the lock so the user can log in right away, and audits the actor', async () => {
    const { app, admin, victim } = await lockedVictim();
    const { auth } = await signIn(app, admin);

    const res = await request(app).post(`/api/users/${victim.id}/unlock`).set(auth);
    expect(res.status).toBe(204);
    expect((await loginAs(app, victim)).status).toBe(200);

    const log = await db.auditLog.findFirstOrThrow({ where: { action: 'AUTH_ACCOUNT_UNLOCKED' } });
    expect(log).toMatchObject({
      actorUserId: admin.id,
      entityId: victim.id,
      organizationId: admin.organizationId,
    });
    expect(JSON.stringify(log)).not.toContain(LOGIN_THROTTLE_SECRET);
  });

  it('is org-scoped: an ADMIN of another organization gets 404 and the lock stays', async () => {
    const { app, victim } = await lockedVictim();
    const outsider = await createTestUser(db, { label: 'outsider', role: 'ADMIN' });
    const { auth } = await signIn(app, outsider);

    const res = await request(app).post(`/api/users/${victim.id}/unlock`).set(auth);
    expect(res.status).toBe(404);
    expect((await loginAs(app, victim)).status).toBe(423);
  });

  it.each(['HSE', 'SUPERVISOR', 'VIEWER'] as const)(
    'refuses the %s role with 403',
    async (role) => {
      const { app, admin, victim } = await lockedVictim();
      const other = await createTestUser(db, {
        label: `other${role}`,
        role,
        organizationId: admin.organizationId,
      });
      const { auth } = await signIn(app, other);

      const res = await request(app).post(`/api/users/${victim.id}/unlock`).set(auth);
      expect(res.status).toBe(403);
      expect((await loginAs(app, victim)).status).toBe(423);
    },
  );

  it('requires authentication and a valid id', async () => {
    const { app, admin } = await lockedVictim();
    expect((await request(app).post(`/api/users/${admin.id}/unlock`)).status).toBe(401);
    const { auth } = await signIn(app, admin);
    expect((await request(app).post('/api/users/not-a-uuid/unlock').set(auth)).status).toBe(400);
  });
});

describe('password recovery for a locked account', () => {
  beforeEach(resetDatabase);

  it('forgot-password and reset-password work while locked, and the reset clears the lock', async () => {
    const { app, mailer } = buildTestEnv();
    const user = await createTestUser(db, { label: 'carla', role: 'SUPERVISOR' });
    for (let i = 0; i < 5; i++) await loginAs(app, user, WRONG);
    expect((await loginAs(app, user)).status).toBe(423);

    const forgot = await request(app).post('/api/auth/forgot-password').send({ email: user.email });
    expect(forgot.status).toBe(200);
    const token = tokenSentTo(mailer, user.email);

    const newPassword = 'a brand new phrase 2026';
    const reset = await request(app)
      .post('/api/auth/reset-password')
      .send({ token, password: newPassword });
    expect(reset.status).toBe(204);

    expect(await db.loginThrottle.count()).toBe(0);
    expect((await loginAs(app, user, newPassword)).status).toBe(200);
  });

  it('a password change also clears the throttle of the email', async () => {
    const app = buildTestApp();
    const user = await createTestUser(db, { label: 'dani' });
    const { accessToken } = await signIn(app, user);
    for (let i = 0; i < 3; i++) await loginAs(app, user, WRONG);
    expect(await db.loginThrottle.count()).toBe(1);

    const res = await request(app)
      .post('/api/auth/change-password')
      .set(bearer(accessToken))
      .set(CSRF)
      .send({ currentPassword: user.password, newPassword: 'another long passphrase 99' });
    expect(res.status).toBe(204);
    expect(await db.loginThrottle.count()).toBe(0);
  });
});
