import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createAuditService } from '../../src/audit/audit-service.js';
import { createAuthService } from '../../src/auth/auth-service.js';
import { createLoginThrottle } from '../../src/auth/login-throttle.js';
import { hashToken } from '../../src/auth/tokens.js';
import { scopedPrisma } from '../../src/db/scoped-prisma.js';
import { createTestUser, testHasher } from '../support/auth-helpers.js';
import {
  JWT_SECRET,
  LOGIN_THROTTLE_SECRET,
  buildTestEnv,
  signIn,
  tokenSentTo,
} from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

/**
 * Login issues its refresh-token family under the user's session lock and re-checks, under that
 * lock, that the user is still active and its password hash did not change since the (slow,
 * unlocked) argon2 verify. These tests pause a login right after the verify, let a password
 * reset / change / deactivation commit in that window, then release it. No sleeps: the
 * revocation is simply awaited while the login is paused (the paused login holds no lock).
 */

const db = getTestPrisma();
const client = { ip: '127.0.0.1', userAgent: 'vitest' };
const NEW_PASSWORD = 'a brand new passphrase 42';
const INVALID_CREDENTIALS = {
  status: 401,
  code: 'INVALID_CREDENTIALS',
  message: 'Credenciales inválidas',
};

const liveTokensOf = (userId: string) =>
  db.refreshToken.count({ where: { userId, revokedAt: null } });

/** An auth service whose login stops right after the password verify until released. */
function pausedLoginService() {
  let signalVerified!: () => void;
  const verified = new Promise<void>((resolve) => (signalVerified = resolve));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const service = createAuthService({
    prisma: db,
    scopeFor: (organizationId) => scopedPrisma(db, organizationId),
    audit: createAuditService(db),
    hasher: testHasher,
    throttle: createLoginThrottle({ prisma: db, secret: LOGIN_THROTTLE_SECRET }),
    jwtAccessSecret: JWT_SECRET,
    afterLoginVerify: async () => {
      signalVerified();
      await released;
    },
  });
  return { service, verified, release };
}

/** Runs `change` while a login of `user` is paused between the verify and the family insert. */
async function changeDuringLogin(
  user: { email: string; password: string },
  change: () => PromiseLike<{ status: number }>,
) {
  const { service, verified, release } = pausedLoginService();
  const login = service.login(user.email, user.password, client);
  login.catch(() => undefined); // settled below; avoid an unhandled rejection meanwhile
  await verified;
  const changed = await change();
  release();
  const outcome = await login.then(
    (session) => ({ session, error: null }),
    (error: unknown) => ({ session: null, error }),
  );
  return { changed, ...outcome };
}

async function setup() {
  const { app, mailer } = buildTestEnv();
  const admin = await createTestUser(db, { label: 'admin', role: 'ADMIN' });
  const user = await createTestUser(db, {
    label: 'ana',
    role: 'SUPERVISOR',
    organizationId: admin.organizationId,
  });
  return { app, mailer, admin, user };
}

describe('login vs revocation: a change landing between verify and issuance wins', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('reset-password', async () => {
    const { app, mailer, user } = await setup();
    const forgot = await request(app).post('/api/auth/forgot-password').send({ email: user.email });
    expect(forgot.status).toBe(200);
    const token = tokenSentTo(mailer, user.email);

    const { changed, error } = await changeDuringLogin(user, () =>
      request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD }),
    );
    expect(changed.status).toBe(204);
    expect(error).toMatchObject(INVALID_CREDENTIALS);
    expect(await liveTokensOf(user.id)).toBe(0);
  });

  it('change-password', async () => {
    const { app, user } = await setup();
    const session = await signIn(app, user);

    const { changed, error } = await changeDuringLogin(user, () =>
      request(app)
        .post('/api/auth/change-password')
        .set(session.auth)
        .send({ currentPassword: user.password, newPassword: NEW_PASSWORD }),
    );
    expect(changed.status).toBe(204);
    expect(error).toMatchObject(INVALID_CREDENTIALS);
    expect(await liveTokensOf(user.id)).toBe(0);
  });

  it('admin deactivation (which also revokes the sessions)', async () => {
    const { app, admin, user } = await setup();
    const adminSession = await signIn(app, admin);

    const { changed, error } = await changeDuringLogin(user, () =>
      request(app).post(`/api/users/${user.id}/deactivate`).set(adminSession.auth),
    );
    expect(changed.status).toBe(200);
    expect(error).toMatchObject(INVALID_CREDENTIALS);
    expect(await liveTokensOf(user.id)).toBe(0);
  });

  it('records the refused login as a failure, not a success', async () => {
    const { app, admin, user } = await setup();
    const adminSession = await signIn(app, admin);
    await changeDuringLogin(user, () =>
      request(app).post(`/api/users/${user.id}/deactivate`).set(adminSession.auth),
    );
    const actions = (await db.auditLog.findMany({ where: { entityId: user.id } })).map(
      (row) => row.action,
    );
    expect(actions).toContain('AUTH_LOGIN_FAILURE');
    expect(actions).not.toContain('AUTH_LOGIN_SUCCESS');
  });

  it('admin revoke-sessions alone (same password, still active): old sessions die, the new login is a new session', async () => {
    const { app, admin, user } = await setup();
    const adminSession = await signIn(app, admin);
    const before = await signIn(app, user);

    const { changed, error, session } = await changeDuringLogin(user, () =>
      request(app).post(`/api/users/${user.id}/revoke-sessions`).set(adminSession.auth),
    );
    expect(changed.status).toBe(200);
    expect(error).toBeNull();
    const live = await db.refreshToken.findMany({ where: { userId: user.id, revokedAt: null } });
    expect(live).toHaveLength(1); // only the family issued after the revocation
    expect(live[0]?.tokenHash).toBe(hashToken(session?.refreshToken as string));
    const old = await db.refreshToken.findUniqueOrThrow({
      where: { tokenHash: hashToken(before.refreshToken) },
    });
    expect(old.revokedAt).not.toBeNull();
  });

  it('happy path: with nothing in the window the login issues exactly one family', async () => {
    const { user } = await setup();
    const { error, session } = await changeDuringLogin(user, async () => ({ status: 0 }));
    expect(error).toBeNull();
    expect(session?.refreshToken).toEqual(expect.any(String));
    const families = await db.refreshToken.groupBy({
      by: ['familyId'],
      where: { userId: user.id },
    });
    expect(families).toHaveLength(1);
    expect(await liveTokensOf(user.id)).toBe(1);
  });
});
