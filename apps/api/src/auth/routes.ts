import cookieParser from 'cookie-parser';
import { Router, type RequestHandler, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import {
  changePasswordBodySchema,
  loginBodySchema,
  type ChangePasswordBody,
  type LoginBody,
  type LoginResponse,
  type RefreshResponse,
} from '@obrador/shared';
import { AppError } from '../http/errors.js';
import { requireCsrfHeader } from '../http/csrf.js';
import { validate } from '../http/validate.js';
import type { AuthConfig, RateLimitConfig } from './auth-config.js';
import type { AuthService, ClientInfo } from './auth-service.js';
import { requireAuthContext, requirePermission } from './guards.js';
import { REFRESH_TOKEN_TTL_MS } from './session-policy.js';

export const REFRESH_COOKIE = 'refresh_token';
const COOKIE_PATH = '/api/auth';

export interface AuthRouterDeps {
  service: AuthService;
  requireAuth: RequestHandler;
  config: AuthConfig;
}

function limiter({ windowMs, limit }: RateLimitConfig): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    // Uniform error shape instead of the library's plain-text 429.
    handler: (_req, _res, next) =>
      next(
        new AppError(
          429,
          'RATE_LIMITED',
          'Demasiados intentos. Esperá unos minutos antes de volver a probar.',
        ),
      ),
  });
}

/**
 * Client info for the audit trail. `req.ip` is the real client only when Express `trust proxy`
 * is configured for the reverse proxy in front of the API (Caddy in production); otherwise it
 * is the proxy address. Rate limiting keys on the same value.
 */
const clientInfo = (req: { ip?: string; get(name: string): string | undefined }): ClientInfo => ({
  ip: req.ip ?? null,
  userAgent: req.get('user-agent') ?? null,
});

/**
 * Auth routes. Paths are written in full (no mount prefix) so the route-enumeration test can
 * read them straight from the router stack.
 */
export function createAuthRouter({ service, requireAuth, config }: AuthRouterDeps): Router {
  const router = Router();
  const cookieOptions = {
    httpOnly: true,
    sameSite: 'strict',
    path: COOKIE_PATH,
    secure: config.secureCookies,
  } as const;

  const setRefreshCookie = (res: Response, token: string) =>
    res.cookie(REFRESH_COOKIE, token, { ...cookieOptions, maxAge: REFRESH_TOKEN_TTL_MS });
  const clearRefreshCookie = (res: Response) => res.clearCookie(REFRESH_COOKIE, cookieOptions);

  router.use(COOKIE_PATH, cookieParser());

  router.post(
    '/api/auth/login',
    limiter(config.rateLimits.login),
    validate({ body: loginBodySchema }),
    async (req, res) => {
      const { email, password } = req.validated.body as LoginBody;
      const session = await service.login(email, password, clientInfo(req));
      setRefreshCookie(res, session.refreshToken);
      const body: LoginResponse = {
        accessToken: session.accessToken,
        expiresIn: session.expiresIn,
        user: session.user,
      };
      res.json(body);
    },
  );

  router.post(
    '/api/auth/refresh',
    limiter(config.rateLimits.refresh),
    requireCsrfHeader,
    async (req, res) => {
      const raw: unknown = req.cookies?.[REFRESH_COOKIE];
      if (typeof raw !== 'string' || raw.length === 0) {
        throw new AppError(401, 'INVALID_TOKEN', 'La sesión no es válida. Iniciá sesión de nuevo.');
      }
      try {
        const session = await service.refresh(raw, clientInfo(req));
        setRefreshCookie(res, session.refreshToken);
        const body: RefreshResponse = {
          accessToken: session.accessToken,
          expiresIn: session.expiresIn,
        };
        res.json(body);
      } catch (err) {
        if (err instanceof AppError && err.status === 401) clearRefreshCookie(res);
        throw err;
      }
    },
  );

  router.post('/api/auth/logout', requireCsrfHeader, async (req, res) => {
    const raw: unknown = req.cookies?.[REFRESH_COOKIE];
    await service.logout(typeof raw === 'string' ? raw : undefined, clientInfo(req));
    clearRefreshCookie(res);
    res.status(204).end();
  });

  router.get('/api/auth/me', requireAuth, requirePermission('auth.me'), (req, res) => {
    const { auth } = requireAuthContext(req);
    res.json({ user: auth.user });
  });

  router.post(
    '/api/auth/change-password',
    requireAuth,
    requirePermission('auth.change-password'),
    limiter(config.rateLimits.changePassword),
    validate({ body: changePasswordBodySchema }),
    async (req, res) => {
      const { auth, db } = requireAuthContext(req);
      const { currentPassword, newPassword } = req.validated.body as ChangePasswordBody;
      await service.changePassword({
        db,
        user: auth.user,
        currentPassword,
        newPassword,
        client: clientInfo(req),
      });
      clearRefreshCookie(res);
      res.status(204).end();
    },
  );

  return router;
}
