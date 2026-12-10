import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { REFRESH_GRACE_SECONDS } from '../../src/auth/session-policy.js';
import { hashToken } from '../../src/auth/tokens.js';
import { createTestUser } from '../support/auth-helpers.js';
import {
  CSRF,
  bearer,
  buildTestEnv,
  cookieValue,
  loginAs,
  refreshWith,
  setCookies,
  signIn,
} from '../support/api.js';
import {
  disconnectTestPrisma,
  explainReplicaRoleFailure,
  getTestPrisma,
  resetDatabase,
} from '../support/test-db.js';

const db = getTestPrisma();
const HOURS = 60 * 60 * 1000;

const auditActions = async () => (await db.auditLog.findMany()).map((r) => r.action);

/** Pretends the rotation of every already-rotated token happened `seconds` ago. */
const ageRotations = (seconds: number) =>
  db.refreshToken.updateMany({
    where: { replacedById: { not: null } },
    data: { revokedAt: new Date(Date.now() - seconds * 1000) },
  });

async function rotatedSession(
  options: { role?: 'ADMIN' | 'SUPERVISOR'; app?: ReturnType<typeof buildTestEnv>['app'] } = {},
) {
  const app = options.app ?? buildTestEnv().app;
  const user = await createTestUser(db, { label: 'ana', role: options.role ?? 'SUPERVISOR' });
  const { refreshToken: first } = await signIn(app, user);
  const rotation = await refreshWith(app, first); // tab 1 refreshes first
  expect(rotation.status).toBe(200);
  const successor = cookieValue(rotation, 'refresh_token') as string;
  return { app, user, first, successor, rotation };
}

describe('refresh grace period for the just-rotated token', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('is 30 seconds by default', () => {
    expect(REFRESH_GRACE_SECONDS).toBe(30);
  });

  it('accepts the rotated token once more: access token for the same session, no new refresh token, no cookie', async () => {
    const { app, user, first, successor, rotation } = await rotatedSession();

    const second = await refreshWith(app, first); // tab 2 still holds the old cookie value
    expect(second.status).toBe(200);
    expect(Object.keys(second.body).sort()).toEqual(['accessToken', 'expiresIn']);
    expect(setCookies(second)).toEqual([]); // does not set NOR clear: no forked family

    const sidOf = (token: string) => (jwt.decode(token) as { sid: string }).sid;
    expect(sidOf(second.body.accessToken)).toBe(sidOf(rotation.body.accessToken));
    const me = await request(app).get('/api/auth/me').set(bearer(second.body.accessToken));
    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(user.id);

    // Exactly the two tokens of the family exist; the successor still works afterwards.
    expect(await db.refreshToken.count()).toBe(2);
    const old = await db.refreshToken.findUniqueOrThrow({ where: { tokenHash: hashToken(first) } });
    expect(old.graceUsedAt).not.toBeNull();
    const next = await refreshWith(app, successor);
    expect(next.status).toBe(200);
    expect(cookieValue(next, 'refresh_token')).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const actions = await auditActions();
    expect(actions.filter((a) => a === 'AUTH_REFRESH_GRACE_USED')).toHaveLength(1);
    expect(actions).not.toContain('AUTH_REFRESH_REUSE_DETECTED');
    const log = await db.auditLog.findFirstOrThrow({
      where: { action: 'AUTH_REFRESH_GRACE_USED' },
    });
    expect(log).toMatchObject({ organizationId: user.organizationId, actorUserId: user.id });
    expect(JSON.stringify(log)).not.toContain(first);
  });

  it('lets two truly concurrent refreshes with the same token both succeed, with one cookie in total', async () => {
    const app = buildTestEnv().app;
    const user = await createTestUser(db, { label: 'ana' });
    const { refreshToken } = await signIn(app, user);

    const [a, b] = await Promise.all([
      refreshWith(app, refreshToken),
      refreshWith(app, refreshToken),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const withCookie = [a, b].filter((res) => setCookies(res).length > 0);
    expect(withCookie).toHaveLength(1);
    expect(await db.refreshToken.count()).toBe(2);

    const successor = cookieValue(withCookie[0] as request.Response, 'refresh_token') as string;
    expect((await refreshWith(app, successor)).status).toBe(200);
    expect(await auditActions()).not.toContain('AUTH_REFRESH_REUSE_DETECTED');
  });

  it('treats a third presentation inside the window as reuse: family revoked, successor dead', async () => {
    const { app, user, first, successor } = await rotatedSession();
    expect((await refreshWith(app, first)).status).toBe(200); // grace, once

    const third = await refreshWith(app, first);
    expect(third.status).toBe(401);
    expect(third.body.error.code).toBe('INVALID_TOKEN');
    expect(setCookies(third).join(';')).toMatch(/refresh_token=;/); // cleared

    expect((await refreshWith(app, successor)).status).toBe(401);
    expect((await db.refreshToken.findMany()).every((r) => r.revokedAt !== null)).toBe(true);
    const reuse = await db.auditLog.findMany({ where: { action: 'AUTH_REFRESH_REUSE_DETECTED' } });
    expect(reuse).toHaveLength(1);
    expect(reuse[0]).toMatchObject({ organizationId: user.organizationId, actorUserId: user.id });
  });

  it('treats a presentation after the grace period as reuse and revokes the family', async () => {
    const { app, first, successor } = await rotatedSession();
    await ageRotations(REFRESH_GRACE_SECONDS + 1);

    const late = await refreshWith(app, first);
    expect(late.status).toBe(401);
    expect((await refreshWith(app, successor)).status).toBe(401);
    expect((await db.refreshToken.findMany()).every((r) => r.revokedAt !== null)).toBe(true);
    const actions = await auditActions();
    expect(actions).toContain('AUTH_REFRESH_REUSE_DETECTED');
    expect(actions).not.toContain('AUTH_REFRESH_GRACE_USED');
  });

  it('honors a configured grace period', async () => {
    const { app, first } = await rotatedSession({
      app: buildTestEnv({ refreshGraceSeconds: 3600 }).app,
    });
    await ageRotations(300); // 5 minutes: outside 30 s, inside the configured hour
    expect((await refreshWith(app, first)).status).toBe(200);
  });

  it('never gives grace to a token revoked by logout', async () => {
    const app = buildTestEnv().app;
    const user = await createTestUser(db, { label: 'ana' });
    const { refreshToken } = await signIn(app, user);
    await request(app)
      .post('/api/auth/logout')
      .set(CSRF)
      .set('Cookie', `refresh_token=${refreshToken}`);

    expect((await refreshWith(app, refreshToken)).status).toBe(401);
    expect(await auditActions()).not.toContain('AUTH_REFRESH_GRACE_USED');
    expect((await db.refreshToken.findFirstOrThrow()).graceUsedAt).toBeNull();
  });

  it('never gives grace to a rotated token whose family was logged out right after', async () => {
    const { app, first, successor } = await rotatedSession();
    await request(app)
      .post('/api/auth/logout')
      .set(CSRF)
      .set('Cookie', `refresh_token=${successor}`);

    expect((await refreshWith(app, first)).status).toBe(401);
    expect(await auditActions()).not.toContain('AUTH_REFRESH_GRACE_USED');
    expect((await db.refreshToken.findMany()).every((r) => r.graceUsedAt === null)).toBe(true);
  });

  it('never gives grace to tokens revoked by a password change', async () => {
    const app = buildTestEnv().app;
    const user = await createTestUser(db, { label: 'ana' });
    const { refreshToken: first, accessToken } = await signIn(app, user);
    const rotation = await refreshWith(app, first);
    const successor = cookieValue(rotation, 'refresh_token') as string;

    const changed = await request(app)
      .post('/api/auth/change-password')
      .set(bearer(rotation.body.accessToken as string))
      .set(CSRF)
      .send({ currentPassword: user.password, newPassword: 'a brand new phrase 2026' });
    expect(changed.status).toBe(204);
    void accessToken;

    expect((await refreshWith(app, successor)).status).toBe(401); // revoked by the change
    expect((await refreshWith(app, first)).status).toBe(401); // rotated, but the family is dead
    expect(await auditActions()).not.toContain('AUTH_REFRESH_GRACE_USED');
  });

  it('still denies a deactivated user in the grace path and revokes the family', async () => {
    const { app, user, first, successor } = await rotatedSession();
    await db.user.update({ where: { id: user.id }, data: { isActive: false } });

    expect((await refreshWith(app, first)).status).toBe(401);
    expect((await refreshWith(app, successor)).status).toBe(401);
    expect((await db.refreshToken.findMany()).every((r) => r.revokedAt !== null)).toBe(true);
    expect(await auditActions()).not.toContain('AUTH_REFRESH_GRACE_USED');
  });

  it('still applies the 8 h idle rule of ADMIN sessions in the grace path', async () => {
    const { app, user, first } = await rotatedSession({ role: 'ADMIN' });
    await db.refreshToken.updateMany({
      where: { userId: user.id, tokenHash: hashToken(first) },
      data: { lastUsedAt: new Date(Date.now() - 9 * HOURS) },
    });

    const res = await refreshWith(app, first);
    expect(res.status).toBe(401);
    expect(res.body.error.message).toMatch(/inactividad/);
    expect((await db.refreshToken.findMany()).every((r) => r.revokedAt !== null)).toBe(true);
    expect(await auditActions()).not.toContain('AUTH_REFRESH_GRACE_USED');
  });

  it('issues the grace access token for the token owner and its own organization only', async () => {
    const { app, user, first } = await rotatedSession();
    const other = await createTestUser(db, { label: 'bob' });
    expect(other.organizationId).not.toBe(user.organizationId);
    expect((await loginAs(app, other)).status).toBe(200);

    const res = await refreshWith(app, first);
    expect(res.status).toBe(200);
    const claims = jwt.decode(res.body.accessToken) as { org: string; sub: string };
    expect(claims).toMatchObject({ org: user.organizationId, sub: user.id });

    const me = await request(app).get('/api/auth/me').set(bearer(res.body.accessToken));
    expect(me.status).toBe(200);
    expect(me.body.user).toMatchObject({ id: user.id, organizationId: user.organizationId });
  });

  it('cannot relabel a refresh token to another organization: the database rejects it', async () => {
    // A row whose organizationId does not match its user's organization (forged or corrupted
    // family) can no longer exist: the composite FK (userId, organizationId) -> User refuses it,
    // so the rows stay consistent and the session keeps working in its own organization.
    const { app, user, successor } = await rotatedSession();
    const other = await createTestUser(db, { label: 'bob' });
    await expect(
      db.refreshToken.updateMany({
        where: { userId: user.id },
        data: { organizationId: other.organizationId },
      }),
    ).rejects.toMatchObject({ code: 'P2003' });
    expect(await db.refreshToken.count({ where: { organizationId: user.organizationId } })).toBe(2);
    expect(await db.refreshToken.count({ where: { organizationId: other.organizationId } })).toBe(
      0,
    );

    const res = await refreshWith(app, successor);
    expect(res.status).toBe(200);
    expect(jwt.decode(res.body.accessToken)).toMatchObject({ org: user.organizationId });
  });

  describe('refresh tokens relabeled to another organization (forged with the FK triggers off)', () => {
    // Defense in depth behind the composite FK: if such rows existed anyway (constraint dropped
    // by hand, restored backup), the scoped lookup of the user fails and nothing is issued. Rows
    // are forged with the FK triggers disabled for one transaction only (session_replication_role
    // = replica: needs a superuser test role, as in CI, or the GRANT SET ON PARAMETER of
    // PostgreSQL 15+; without it the test fails with an explanation, never skips).
    // Each case presents ONE token on its own freshly forged session: presenting both in a loop
    // would let the first failure revoke the family and hide whether the second is really isolated.
    async function relabeledSession() {
      const session = await rotatedSession();
      const other = await createTestUser(db, { label: 'bob' });
      await db
        .$transaction(async (tx) => {
          await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
          await tx.refreshToken.updateMany({
            where: { userId: session.user.id },
            data: { organizationId: other.organizationId },
          });
        })
        .catch((error: unknown) => {
          throw explainReplicaRoleFailure(error);
        });
      expect(await db.refreshToken.count({ where: { organizationId: other.organizationId } })).toBe(
        2,
      );
      return session;
    }

    it('rejects the current (non-rotated) token at the scoped user lookup, not as reuse', async () => {
      const { app, successor } = await relabeledSession();

      const res = await refreshWith(app, successor);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_TOKEN');
      expect(res.body.accessToken).toBeUndefined();
      expect(await db.refreshToken.count()).toBe(2); // no successor issued under either org
      const actions = await auditActions();
      expect(actions).not.toContain('AUTH_REFRESH_REUSE_DETECTED');
      expect(actions).not.toContain('AUTH_REFRESH_GRACE_USED');
    });

    it('rejects the just-rotated token inside the grace period and issues nothing', async () => {
      const { app, first } = await relabeledSession();

      const res = await refreshWith(app, first);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_TOKEN');
      expect(res.body.accessToken).toBeUndefined();
      expect(await db.refreshToken.count()).toBe(2);
      expect(await auditActions()).not.toContain('AUTH_REFRESH_GRACE_USED');
    });
  });
});
