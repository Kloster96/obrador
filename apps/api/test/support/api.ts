import type { Express } from 'express';
import request, { type Response } from 'supertest';
import { createApp } from '../../src/app.js';
import { buildAuthConfig, type AuthConfig } from '../../src/auth/auth-config.js';
import { requirePermission } from '../../src/auth/guards.js';
import { createApiModule } from '../../src/composition.js';
import type { PasswordHasher } from '../../src/auth/password-hasher.js';
import type { RefreshTokenCleanup } from '../../src/auth/refresh-token-cleanup.js';
import { createLogger } from '../../src/config/logger.js';
import { createFakeMailer, type FakeMailer } from '../../src/mail/fake-mailer.js';
import { tokenFromText } from '../../src/mail/templates.js';
import type { UploadSlots } from '../../src/files/upload-gate.js';
import { createFakeStorage, type FakeStorage } from '../../src/storage/fake-storage.js';
import { getTestPrisma } from './test-db.js';
import { TEST_PASSWORD, testHasher, type TestUser } from './auth-helpers.js';

export const JWT_SECRET = 'test-access-secret-0123456789abcdef-xyz';
/** Fixed dummy value injected by vitest.config.ts. */
export const LOGIN_THROTTLE_SECRET = process.env.LOGIN_THROTTLE_SECRET as string;
export const CSRF = { 'X-Requested-With': 'obrador' } as const;
const HIGH_LIMIT = { windowMs: 60_000, limit: 10_000 };
const NO_PURGE: RefreshTokenCleanup = { runIfDue: async () => undefined };

export interface TestAppOptions {
  /** Defaults to "test"; use "production" to check the Secure cookie flag. */
  nodeEnv?: string;
  rateLimits?: Partial<AuthConfig['rateLimits']>;
  /** Express `trust proxy` hops (default false, like production without a reverse proxy). */
  trustProxy?: false | number;
  /** Overrides REFRESH_GRACE_SECONDS (30). */
  refreshGraceSeconds?: number;
  /** Replaces the light test hasher (e.g. to count or gate password verifications). */
  hasher?: PasswordHasher;
  /**
   * Refresh-token purge. Defaults to a no-op: the real one starts unawaited after each refresh and
   * would delete rows while later tests run. Purge tests pass createRefreshTokenCleanup(...).
   */
  cleanup?: RefreshTokenCleanup;
  /** Replaces the in-memory fake storage (rarely needed: read it back from buildTestEnv). */
  storage?: FakeStorage;
  /** The clock of the API (document dates). Defaults to the real one. */
  now?: () => Date;
  /** Upload slots (default: a fresh set per app), so a test can hold them. */
  uploadSlots?: UploadSlots;
}

/**
 * The real app with the real routes against the test database. Rate limits are high by default
 * so unrelated tests never trip them; the rate-limit test passes low ones.
 * It also mounts an ADMIN-only probe route to exercise requirePermission end to end.
 */
export const TEST_WEB_BASE_URL = 'http://web.test';

export function buildTestEnv(options: TestAppOptions = {}): {
  app: Express;
  mailer: FakeMailer;
  storage: FakeStorage;
} {
  const mailer = createFakeMailer();
  const storage = options.storage ?? createFakeStorage();
  const api = createApiModule({
    prisma: getTestPrisma(),
    hasher: options.hasher ?? testHasher,
    mailer,
    storage,
    ...(options.now ? { now: options.now } : {}),
    ...(options.uploadSlots ? { uploadSlots: options.uploadSlots } : {}),
    webBaseUrl: TEST_WEB_BASE_URL,
    logger: createLogger('silent'),
    cleanup: options.cleanup ?? NO_PURGE,
    config: buildAuthConfig({
      jwtAccessSecret: JWT_SECRET,
      loginThrottleSecret: LOGIN_THROTTLE_SECRET,
      ...(options.refreshGraceSeconds === undefined
        ? {}
        : { refreshGraceSeconds: options.refreshGraceSeconds }),
      nodeEnv: options.nodeEnv ?? 'test',
      rateLimits: {
        login: HIGH_LIMIT,
        refresh: HIGH_LIMIT,
        changePassword: HIGH_LIMIT,
        acceptInvite: HIGH_LIMIT,
        forgotPassword: HIGH_LIMIT,
        resetPassword: HIGH_LIMIT,
        createUser: HIGH_LIMIT,
        uploadDocument: HIGH_LIMIT,
        ...options.rateLimits,
      },
    }),
  });
  const app = createApp({
    logger: createLogger('silent'),
    ...(options.trustProxy === undefined ? {} : { trustProxy: options.trustProxy }),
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
  return { app, mailer, storage };
}

export const buildTestApp = (options: TestAppOptions = {}): Express => buildTestEnv(options).app;

/** Raw token from the last email sent to `to` (tokens are never read from logs). */
export function tokenSentTo(mailer: FakeMailer, to: string): string {
  const mail = [...mailer.sent].reverse().find((m) => m.to === to);
  const token = mail ? tokenFromText(mail.text) : undefined;
  if (!token) throw new Error(`no token email sent to ${to}`);
  return token;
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

/** Logs a test user in and returns what later requests need. */
export async function signIn(app: Express, user: Pick<TestUser, 'email'>) {
  const res = await loginAs(app, user);
  if (res.status !== 200) throw new Error(`login failed with ${res.status}`);
  return {
    accessToken: res.body.accessToken as string,
    refreshToken: cookieValue(res, 'refresh_token') as string,
    auth: bearer(res.body.accessToken as string),
  };
}
