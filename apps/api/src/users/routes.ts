import { Router, type RequestHandler } from 'express';
import {
  createUserBodySchema,
  idParamsSchema,
  listUsersQuerySchema,
  updateUserBodySchema,
  type CreateUserBody,
  type ListUsersQuery,
  type UpdateUserBody,
} from '@obrador/shared';
import { requireAuthContext, requirePermission } from '../auth/guards.js';
import type { AuthConfig } from '../auth/auth-config.js';
import { clientInfo } from '../http/client-info.js';
import { limiter } from '../http/rate-limit.js';
import { validate } from '../http/validate.js';
import type { SessionService } from './session-service.js';
import type { AdminContext, UserAdminService } from './user-admin-service.js';

export interface UsersRouterDeps {
  users: UserAdminService;
  sessions: SessionService;
  requireAuth: RequestHandler;
  config: AuthConfig;
}

/**
 * Users (ADMIN) and own-session routes. Full paths; every route is
 * requireAuth -> requirePermission(action) -> validate -> handler.
 */
export function createUsersRouter({
  users,
  sessions,
  requireAuth,
  config,
}: UsersRouterDeps): Router {
  const router = Router();
  // Per authenticated user (it runs after requireAuth), so admins behind one NAT do not share it.
  const createUserLimit = limiter(config.rateLimits.createUser, {
    keyGenerator: (req) => `user:${requireAuthContext(req).auth.user.id}`,
  });

  const adminCtx = (
    req: Parameters<typeof requireAuthContext>[0] & Parameters<typeof clientInfo>[0],
  ): AdminContext => {
    const { auth, db } = requireAuthContext(req);
    return { db, actor: auth.user, client: clientInfo(req) };
  };
  const idOf = (req: { validated: { params?: unknown } }) =>
    (req.validated.params as { id: string }).id;

  // --- own sessions -------------------------------------------------------------------------
  router.get(
    '/api/sessions',
    requireAuth,
    requirePermission('sessions.read-own'),
    async (req, res) => {
      const { auth, db } = requireAuthContext(req);
      const data = await sessions.list({
        db,
        user: auth.user,
        currentSessionId: auth.sessionId,
        client: clientInfo(req),
      });
      res.json({ data });
    },
  );

  router.delete(
    '/api/sessions/:id',
    requireAuth,
    requirePermission('sessions.revoke-own'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      const { auth, db } = requireAuthContext(req);
      await sessions.revoke(
        { db, user: auth.user, currentSessionId: auth.sessionId, client: clientInfo(req) },
        idOf(req),
      );
      res.status(204).end();
    },
  );

  // --- user administration ------------------------------------------------------------------
  router.post(
    '/api/users',
    requireAuth,
    requirePermission('users.create'),
    createUserLimit,
    validate({ body: createUserBodySchema }),
    async (req, res) => {
      const result = await users.create(adminCtx(req), req.validated.body as CreateUserBody);
      res.status(201).json(result);
    },
  );

  router.get(
    '/api/users',
    requireAuth,
    requirePermission('users.read'),
    validate({ query: listUsersQuerySchema }),
    async (req, res) => {
      res.json(await users.list(adminCtx(req), req.validated.query as ListUsersQuery));
    },
  );

  router.get(
    '/api/users/:id',
    requireAuth,
    requirePermission('users.read'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      res.json({ user: await users.get(adminCtx(req), idOf(req)) });
    },
  );

  router.patch(
    '/api/users/:id',
    requireAuth,
    requirePermission('users.update'),
    validate({ params: idParamsSchema, body: updateUserBodySchema }),
    async (req, res) => {
      const user = await users.update(
        adminCtx(req),
        idOf(req),
        req.validated.body as UpdateUserBody,
      );
      res.json({ user });
    },
  );

  router.post(
    '/api/users/:id/deactivate',
    requireAuth,
    requirePermission('users.deactivate'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      res.json({ user: await users.deactivate(adminCtx(req), idOf(req)) });
    },
  );

  router.post(
    '/api/users/:id/activate',
    requireAuth,
    requirePermission('users.deactivate'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      res.json({ user: await users.activate(adminCtx(req), idOf(req)) });
    },
  );

  router.post(
    '/api/users/:id/recovery-link',
    requireAuth,
    requirePermission('users.recovery-link'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      res.json(await users.recoveryLink(adminCtx(req), idOf(req)));
    },
  );

  router.post(
    '/api/users/:id/revoke-sessions',
    requireAuth,
    requirePermission('users.revoke-sessions'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      res.json(await users.revokeSessions(adminCtx(req), idOf(req)));
    },
  );

  router.post(
    '/api/users/:id/unlock',
    requireAuth,
    requirePermission('users.unlock'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      await users.unlock(adminCtx(req), idOf(req));
      res.status(204).end();
    },
  );

  return router;
}
