import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { hashToken } from '../../src/auth/tokens.js';
import { createTestUser } from '../support/auth-helpers.js';
import { TEST_WEB_BASE_URL, buildTestEnv, loginAs, signIn, tokenSentTo } from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();
const NEW_PASSWORD = 'a brand new passphrase 42';
const invitee = { email: 'nuevo@example.test', firstName: 'Nuria', lastName: 'Nueva', role: 'HSE' };

async function setup() {
  const { app, mailer } = buildTestEnv();
  const admin = await createTestUser(db, { label: 'admin', role: 'ADMIN' });
  const { auth } = await signIn(app, admin);
  return { app, mailer, admin, auth };
}

describe('POST /api/users (invitation)', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('creates a passwordless user in the caller org, emails the link and audits', async () => {
    const { app, mailer, admin, auth } = await setup();
    const res = await request(app).post('/api/users').set(auth).send(invitee);

    expect(res.status).toBe(201);
    expect(res.body.invitationEmailSent).toBe(true);
    expect(res.body.user).toMatchObject({
      email: invitee.email,
      role: 'HSE',
      isActive: true,
      invitationPending: true,
    });

    const row = await db.user.findUniqueOrThrow({ where: { email: invitee.email } });
    expect(row.organizationId).toBe(admin.organizationId);
    expect(row.passwordHash).toBeNull();

    expect(mailer.sent).toHaveLength(1);
    const mail = mailer.sent[0]!;
    expect(mail.to).toBe(invitee.email);
    expect(mail.text).toContain(`${TEST_WEB_BASE_URL}/aceptar-invitacion?token=`);
    expect(mail.text.toLowerCase()).not.toMatch(/contraseña:|password:/);

    const token = tokenSentTo(mailer, invitee.email);
    const stored = await db.userToken.findFirstOrThrow({ where: { userId: row.id } });
    expect(stored.type).toBe('INVITE');
    expect(stored.tokenHash).toBe(hashToken(token));
    expect(stored.tokenHash).not.toContain(token);
    expect(stored.createdById).toBe(admin.id);
    const hours = (stored.expiresAt.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(71.9);
    expect(hours).toBeLessThanOrEqual(72);

    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'AUTH_USER_CREATED' } });
    expect(audit.actorUserId).toBe(admin.id);
    expect(audit.entityId).toBe(row.id);
    expect(JSON.stringify(audit)).not.toContain(token);
  });

  it('answers the same 409 for an email of the same org and of another org', async () => {
    const { app, auth } = await setup();
    await createTestUser(db, { label: 'otherorg' }); // another organization
    await createTestUser(db, {
      label: 'mate',
      organizationId: (await db.organization.findFirstOrThrow()).id,
    });

    const other = await request(app)
      .post('/api/users')
      .set(auth)
      .send({ ...invitee, email: 'otherorg@example.test' });
    const same = await request(app)
      .post('/api/users')
      .set(auth)
      .send({ ...invitee, email: 'mate@example.test' });
    expect(other.status).toBe(409);
    expect(same.status).toBe(409);
    expect(other.body.error.code).toBe('CONFLICT');
    expect({ ...other.body.error, requestId: '' }).toEqual({ ...same.body.error, requestId: '' });
    expect(JSON.stringify(other.body)).not.toContain('otherorg');
  });

  it('audits a rejected duplicate (actor only, never the email) so probing is detectable', async () => {
    const { app, admin, auth } = await setup();
    await createTestUser(db, { label: 'otherorg' }); // another organization
    const res = await request(app)
      .post('/api/users')
      .set(auth)
      .send({ ...invitee, email: 'otherorg@example.test' });
    expect(res.status).toBe(409);

    const rows = await db.auditLog.findMany({ where: { action: 'AUTH_USER_CREATE_CONFLICT' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organizationId: admin.organizationId,
      actorUserId: admin.id,
      entityType: 'User',
      entityId: 'unknown',
    });
    expect(JSON.stringify(rows[0])).not.toMatch(/otherorg/i);
    expect(await db.auditLog.count({ where: { action: 'AUTH_USER_CREATED' } })).toBe(0);
  });

  it('rate limits user creation per authenticated user with the uniform 429', async () => {
    const LOW = { windowMs: 60_000, limit: 2 };
    const { app } = buildTestEnv({ rateLimits: { createUser: LOW } });
    const admin = await createTestUser(db, { label: 'admin', role: 'ADMIN' });
    const peer = await createTestUser(db, { label: 'peer', organizationId: admin.organizationId });
    const { auth } = await signIn(app, admin);
    const send = (n: number, headers = auth) =>
      request(app)
        .post('/api/users')
        .set(headers)
        .send({ ...invitee, email: `n${n}@example.test` });

    expect((await send(1)).status).toBe(201);
    expect((await send(2)).status).toBe(201);
    const limited = await send(3);
    expect(limited.status).toBe(429);
    expect(limited.body.error).toMatchObject({ code: 'RATE_LIMITED' });
    expect(limited.body.error.requestId).toBeTruthy();
    expect(await db.user.count({ where: { email: 'n3@example.test' } })).toBe(0);

    // Keyed by user, not by IP: another admin from the same address is not affected.
    expect((await send(4, (await signIn(app, peer)).auth)).status).toBe(201);
  });

  it('still creates the user when the email transport fails and says so', async () => {
    const { app, mailer, auth } = await setup();
    mailer.send = async () => {
      throw new Error('smtp down');
    };
    const res = await request(app).post('/api/users').set(auth).send(invitee);
    expect(res.status).toBe(201);
    expect(res.body.invitationEmailSent).toBe(false);
  });

  it('rejects SERVICE and unknown roles, and invalid emails', async () => {
    const { app, auth } = await setup();
    for (const body of [
      { ...invitee, role: 'SERVICE' },
      { ...invitee, role: 'ROOT' },
      { ...invitee, email: 'not-an-email' },
      { ...invitee, firstName: '' },
    ]) {
      const res = await request(app).post('/api/users').set(auth).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });
});

describe('POST /api/auth/accept-invite', () => {
  beforeEach(resetDatabase);

  async function invited() {
    const ctx = await setup();
    await request(ctx.app).post('/api/users').set(ctx.auth).send(invitee);
    return { ...ctx, token: tokenSentTo(ctx.mailer, invitee.email) };
  }

  it('sets the password, uses the token, audits, and does not log the user in', async () => {
    const { app, token } = await invited();
    const res = await request(app)
      .post('/api/auth/accept-invite')
      .send({ token, password: NEW_PASSWORD });
    expect(res.status).toBe(204);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.body).toEqual({});

    const row = await db.user.findUniqueOrThrow({ where: { email: invitee.email } });
    expect(row.passwordHash).toMatch(/^\$argon2id\$/);
    const stored = await db.userToken.findFirstOrThrow({ where: { userId: row.id } });
    expect(stored.usedAt).not.toBeNull();

    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'AUTH_INVITE_ACCEPTED' } });
    expect(audit.actorUserId).toBe(row.id);
    expect(JSON.stringify(audit)).not.toContain(token);
    expect(JSON.stringify(audit)).not.toContain(NEW_PASSWORD);

    expect((await loginAs(app, invitee, NEW_PASSWORD)).status).toBe(200);
  });

  it('is single use: the second attempt gets the generic 400', async () => {
    const { app, token } = await invited();
    await request(app).post('/api/auth/accept-invite').send({ token, password: NEW_PASSWORD });
    const again = await request(app)
      .post('/api/auth/accept-invite')
      .send({ token, password: 'another passphrase 99' });
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe('INVALID_OR_EXPIRED_TOKEN');
    expect((await loginAs(app, invitee, 'another passphrase 99')).status).toBe(401);
  });

  it('gives the same generic 400 for expired, unknown and wrong-type tokens', async () => {
    const { app, token } = await invited();
    await db.userToken.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    const expired = await request(app)
      .post('/api/auth/accept-invite')
      .send({ token, password: NEW_PASSWORD });
    const unknown = await request(app)
      .post('/api/auth/accept-invite')
      .send({ token: 'x'.repeat(43), password: NEW_PASSWORD });
    for (const res of [expired, unknown]) {
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_OR_EXPIRED_TOKEN');
    }
    expect(expired.body.error.message).toBe(unknown.body.error.message);

    // A PASSWORD_RESET token cannot be used as an invitation.
    await db.userToken.updateMany({
      data: { type: 'PASSWORD_RESET', expiresAt: new Date(Date.now() + 60_000) },
    });
    const wrongType = await request(app)
      .post('/api/auth/accept-invite')
      .send({ token, password: NEW_PASSWORD });
    expect(wrongType.body.error.code).toBe('INVALID_OR_EXPIRED_TOKEN');
  });

  it('applies the password policy without burning the token', async () => {
    const { app, token } = await invited();
    const weak = await request(app)
      .post('/api/auth/accept-invite')
      .send({ token, password: 'short' });
    expect(weak.status).toBe(400);
    expect(weak.body.error.code).toBe('VALIDATION_ERROR');
    const common = await request(app)
      .post('/api/auth/accept-invite')
      .send({ token, password: '1234567890' });
    expect(common.status).toBe(400);
    const ok = await request(app)
      .post('/api/auth/accept-invite')
      .send({ token, password: NEW_PASSWORD });
    expect(ok.status).toBe(204);
  });

  it('refuses a deactivated invitee', async () => {
    const { app, token } = await invited();
    await db.user.update({ where: { email: invitee.email }, data: { isActive: false } });
    const res = await request(app)
      .post('/api/auth/accept-invite')
      .send({ token, password: NEW_PASSWORD });
    expect(res.body.error.code).toBe('INVALID_OR_EXPIRED_TOKEN');
  });

  it('rejects extra body fields and is rate limited', async () => {
    const strict = buildTestEnv();
    const extra = await request(strict.app)
      .post('/api/auth/accept-invite')
      .send({ token: 'x', password: NEW_PASSWORD, role: 'ADMIN' });
    expect(extra.status).toBe(400);

    const limited = buildTestEnv({ rateLimits: { acceptInvite: { windowMs: 60_000, limit: 2 } } });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      statuses.push(
        (
          await request(limited.app)
            .post('/api/auth/accept-invite')
            .send({ token: 'x', password: 'y' })
        ).status,
      );
    }
    expect(statuses).toEqual([400, 400, 429]);
  });
});
