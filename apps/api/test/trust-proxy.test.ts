import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/config/logger.js';
import { EnvValidationError, loadEnv } from '../src/config/env.js';
import { createTestUser } from './support/auth-helpers.js';
import { buildTestEnv, loginAs } from './support/api.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from './support/test-db.js';

const db = getTestPrisma();
const XFF = 'X-Forwarded-For';

const validEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_ACCESS_KEY: 'access-key',
  S3_SECRET_KEY: 'secret-key-123',
  S3_BUCKET: 'obrador',
  N8N_WEBHOOK_BASE_URL: 'http://localhost:5678/webhook',
  N8N_WEBHOOK_HMAC_SECRET: 'x'.repeat(32),
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'b'.repeat(32),
  LOGIN_THROTTLE_SECRET: 'c'.repeat(32),
};

describe('TRUST_PROXY env var', () => {
  it('defaults to false', () => {
    expect(loadEnv(validEnv).TRUST_PROXY).toBe(false);
  });

  it('accepts "false" and positive integers (number of trusted hops)', () => {
    expect(loadEnv({ ...validEnv, TRUST_PROXY: 'false' }).TRUST_PROXY).toBe(false);
    expect(loadEnv({ ...validEnv, TRUST_PROXY: '1' }).TRUST_PROXY).toBe(1);
    expect(loadEnv({ ...validEnv, TRUST_PROXY: '2' }).TRUST_PROXY).toBe(2);
  });

  it.each(['true', 'TRUE', '0', '-1', '1.5', 'abc', '', ' 1', '1 ', 'loopback'])(
    'rejects %j with a clear message (never "true": it trusts every hop)',
    (value) => {
      try {
        loadEnv({ ...validEnv, TRUST_PROXY: value });
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(EnvValidationError);
        expect((err as Error).message).toContain('TRUST_PROXY');
        expect((err as Error).message).toContain('positive integer');
      }
    },
  );
});

describe('trust proxy behavior', () => {
  beforeEach(resetDatabase);
  afterEach(() => vi.restoreAllMocks());
  afterAll(disconnectTestPrisma);

  const ipOf = async (trustProxy: false | number, header?: string) => {
    const app = createApp({
      logger: createLogger('silent'),
      trustProxy,
      routes: (a) => a.get('/ip', (req, res) => void res.json({ ip: req.ip })),
    });
    const req = request(app).get('/ip');
    if (header !== undefined) req.set(XFF, header);
    return (await req).body.ip as string;
  };

  it('with TRUST_PROXY=1, req.ip is the client address from X-Forwarded-For (last hop wins)', async () => {
    expect(await ipOf(1, '203.0.113.7')).toBe('203.0.113.7');
    // A client-supplied prefix cannot override what the trusted proxy appended.
    expect(await ipOf(1, '10.9.9.9, 203.0.113.7')).toBe('203.0.113.7');
  });

  it('with TRUST_PROXY=false, X-Forwarded-For is ignored: spoofing does not change req.ip', async () => {
    const direct = await ipOf(false);
    expect(await ipOf(false, '203.0.113.7')).toBe(direct);
    expect(direct).not.toBe('203.0.113.7');
  });

  it('keys the rate limiter by the forwarded client IP when trusted', async () => {
    const { app } = buildTestEnv({
      trustProxy: 1,
      rateLimits: { login: { windowMs: 60_000, limit: 1 } },
    });
    const login = (ip: string) =>
      request(app)
        .post('/api/auth/login')
        .set(XFF, ip)
        .send({ email: 'a@example.test', password: 'x' });

    expect((await login('203.0.113.1')).status).toBe(401);
    expect((await login('203.0.113.1')).status).toBe(429); // same client
    expect((await login('203.0.113.2')).status).toBe(401); // another client, own bucket
  });

  it('cannot dodge the rate limiter by spoofing X-Forwarded-For when not trusted', async () => {
    const { app } = buildTestEnv({
      trustProxy: false,
      rateLimits: { login: { windowMs: 60_000, limit: 1 } },
    });
    const login = (ip: string) =>
      request(app)
        .post('/api/auth/login')
        .set(XFF, ip)
        .send({ email: 'a@example.test', password: 'x' });

    expect((await login('203.0.113.1')).status).toBe(401);
    expect((await login('203.0.113.2')).status).toBe(429);
  });

  it('stores the forwarded client IP in the audit log only when the proxy is trusted', async () => {
    const user = await createTestUser(db, { label: 'ana' });

    const trusted = buildTestEnv({ trustProxy: 1 }).app;
    await request(trusted)
      .post('/api/auth/login')
      .set(XFF, '203.0.113.7')
      .send({ email: user.email, password: user.password });
    const untrusted = buildTestEnv({ trustProxy: false }).app;
    await request(untrusted)
      .post('/api/auth/login')
      .set(XFF, '198.51.100.9')
      .send({ email: user.email, password: user.password });

    const ips = (await db.auditLog.findMany({ orderBy: { createdAt: 'asc' } })).map((r) => r.ip);
    expect(ips[0]).toBe('203.0.113.7');
    expect(ips[1]).not.toBe('198.51.100.9');
    expect(ips[1]).toBeTruthy();
  });

  it.each([false, 1] as const)(
    'express-rate-limit emits no trust-proxy validation warnings (TRUST_PROXY=%s)',
    async (trustProxy) => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const warns = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);

      const { app } = buildTestEnv({ trustProxy });
      const user = await createTestUser(db, { label: 'ana' });
      await request(app)
        .post('/api/auth/login')
        .set(XFF, '203.0.113.7')
        .send({ email: user.email, password: user.password });
      await loginAs(app, user); // and without the header

      expect(errors).not.toHaveBeenCalled();
      expect(warns).not.toHaveBeenCalled();
      expect(logs).not.toHaveBeenCalled();
    },
  );
});
