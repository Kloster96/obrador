import type { Express } from 'express';
import request, { type Response } from 'supertest';
import { createApp } from '../../src/app.js';
import { buildAuthConfig, type AuthConfig } from '../../src/auth/auth-config.js';
import { requirePermission } from '../../src/auth/guards.js';
import { createApiModule } from '../../src/composition.js';
import { createLogger } from '../../src/config/logger.js';
import { getTestPrisma } from './test-db.js';
import { TEST_PASSWORD, testHasher, type TestUser } from './auth-helpers.js';

export const JWT_SECRET = 'test-access-secret-0123456789abcdef-xyz';
export const CSRF = { 'X-Requested-With': 'obrador' } as const;
const HIGH_LIMIT = { windowMs: 60_000, limit: 10_000 };

export interface TestAppOptions {
  /** Defaults to "test"; use "production" to check the Secure cookie flag. */
  nodeEnv?: string;
  rateLimits?: Partial<AuthConfig['rateLimits']>;
}

/**
 * The real app with the real routes against the test database. Rate limits are high by default
 * so unrelated tests never trip them; the rate-limit test passes low ones.
 * It also mounts an ADMIN-only probe route to exercise requirePermission end to end.
 */
export function buildTestApp(options: TestAppOptions = {}): Express {
  const api = createApiModule({
    prisma: getTestPrisma(),
    hasher: testHasher,
    config: buildAuthConfig({
      jwtAccessSecret: JWT_SECRET,
      nodeEnv: options.nodeEnv ?? 'test',
      rateLimits: {
        login: HIGH_LIMIT,
        refresh: HIGH_LIMIT,
        changePassword: HIGH_LIMIT,
        ...options.rateLimits,
      },
    }),
  });
  return createApp({
    logger: createLogger('silent'),
    routes(app) {
      api.mount(app);
      app.get(
        '/api/test/admin-only',
        api.requireAuth,
        requirePermission('users.read'),
        (_req, res) => {
          res.json({ ok: true });
        },
      );
    },
  });
}

export const loginAs = (app: Express, user: Pick<TestUser, 'email'>, password = TEST_PASSWORD) =>
  request(app).post('/api/auth/login').send({ email: user.email, password });

/** All Set-Cookie headers of a response as raw strings. */
export const setCookies = (res: Response): string[] => {
  const header = res.headers['set-cookie'] as unknown as string[] | string | undefined;
  return header === undefined ? [] : [header].flat();
};

/** The raw Set-Cookie line for one cookie name, if present. */
export const cookieLine = (res: Response, name: string): string | undefined =>
  setCookies(res).find((line) => line.startsWith(`${name}=`));

/** The value of a cookie set by a response (empty string when it was cleared). */
export const cookieValue = (res: Response, name: string): string | undefined => {
  const line = cookieLine(res, name);
  return line?.slice(name.length + 1).split(';')[0];
};

export const refreshWith = (app: Express, token: string) =>
  request(app).post('/api/auth/refresh').set(CSRF).set('Cookie', `refresh_token=${token}`);

export const bearer = (accessToken: string) => ({ Authorization: `Bearer ${accessToken}` });
