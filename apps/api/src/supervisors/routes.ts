import { Router, type RequestHandler } from 'express';
import { listSupervisorsQuerySchema, type ListSupervisorsQuery } from '@obrador/shared';
import { requireAuthContext, requirePermission } from '../auth/guards.js';
import { validate } from '../http/validate.js';
import type { SupervisorService } from './supervisor-service.js';

export interface SupervisorsRouterDeps {
  supervisors: SupervisorService;
  requireAuth: RequestHandler;
}

/** Full paths; every route is requireAuth -> requirePermission(action) -> validate -> handler. */
export function createSupervisorsRouter({
  supervisors,
  requireAuth,
}: SupervisorsRouterDeps): Router {
  const router = Router();

  router.get(
    '/api/supervisors',
    requireAuth,
    requirePermission('supervisors.read'),
    validate({ query: listSupervisorsQuerySchema }),
    async (req, res) => {
      const { db } = requireAuthContext(req);
      res.json(await supervisors.list(db, req.validated.query as ListSupervisorsQuery));
    },
  );

  return router;
}
