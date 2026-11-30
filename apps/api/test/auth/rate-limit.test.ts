import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_RATE_LIMITS, buildAuthConfig } from '../../src/auth/auth-config.js';
import { createTestUser } from '../support/auth-helpers.js';
import { CSRF, buildTestApp, loginAs } from '../support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();
const LOW = { windowMs: 60_000, limit: 3 };

describe('rate limit defaults', () => {
  it('are generous for users behind a shared NAT and stay configurable', () => {
    // Limits are per IP: one plant behind a single NAT must not log everybody out.
    expect(DEFAULT_RATE_LIMITS.login).toEqual({ windowMs: 15 * 60 * 1000, limit: 100 });
    expect(DEFAULT_RATE_LIMITS.refresh).toEqual({ windowMs: 15 * 60 * 1000, limit: 300 });
    // The brute-force sensitive ones stay tight.
    expect(DEFAULT_RATE_LIMITS.forgotPassword.limit).toBe(5);
    expect(DEFAULT_RATE_LIMITS.changePassword.limit).toBe(10);

    const config = buildAuthConfig({
      jwtAccessSecret: 'x'.repeat(32),
      loginThrottleSecret: 'y'.repeat(32),
      nodeEnv: 'test',
      rateLimits: { login: { windowMs: 1000, limit: 7 } },
    });
    expect(config.rateLimits.login.limit).toBe(7);
    expect(config.rateLimits.refresh.limit).toBe(300);
  });
});

describe('rate limiting', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('answers 429 with the uniform error shape once login exceeds its limit', async () => {
    const app = buildTestApp({ rateLimits: { login: LOW } });
    const user = await createTestUser(db, { label: 'ana' });

    for (let i = 0; i < LOW.limit; i++) {
      expect((await loginAs(app, user, 'wrong password here')).status).toBe(401);
    }
    const res = await loginAs(app, user);
    expect(res.status).toBe(429);
    expect(res.body.error).toMatchObject({ code: 'RATE_LIMITED' });
    expect(res.body.error.requestId).toBeTruthy();
    expect(res.headers['ratelimit']).toBeDefined();
  });

  it('limits refresh too, independently from login', async () => {
    const app = buildTestApp({ rateLimits: { refresh: LOW } });
    for (let i = 0; i < LOW.limit; i++) {
      const res = await request(app).post('/api/auth/refresh').set(CSRF);
      expect(res.status).toBe(401);
    }
    const limited = await request(app).post('/api/auth/refresh').set(CSRF);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');

    const user = await createTestUser(db, { label: 'ana' });
    expect((await loginAs(app, user)).status).toBe(200);
  });

  it('limits logout too: every public auth route has a limiter', async () => {
    const app = buildTestApp({ rateLimits: { logout: LOW } });
    for (let i = 0; i < LOW.limit; i++) {
      expect((await request(app).post('/api/auth/logout').set(CSRF)).status).toBe(204);
    }
    const limited = await request(app).post('/api/auth/logout').set(CSRF);
    expect(limited.status).toBe(429);
    expect(limited.body.error).toMatchObject({ code: 'RATE_LIMITED' });
    expect(limited.body.error.requestId).toBeTruthy();
  });

  it('limits change-password attempts', async () => {
    const app = buildTestApp({ rateLimits: { changePassword: LOW } });
    const user = await createTestUser(db, { label: 'ana' });
    const login = await loginAs(app, user);
    const attempt = () =>
      request(app)
        .post('/api/auth/change-password')
        .set({ Authorization: `Bearer ${login.body.accessToken}` })
        .send({ currentPassword: 'guess number one', newPassword: 'a brand new passphrase 42' });
    for (let i = 0; i < LOW.limit; i++) expect((await attempt()).status).toBe(400);
    expect((await attempt()).status).toBe(429);
  });
});
