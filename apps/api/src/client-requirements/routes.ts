import { Router, type RequestHandler } from 'express';
import {
  addClientRequirementBodySchema,
  clientRequirementParamsSchema,
  clientRequirementsParamsSchema,
  listClientRequirementsQuerySchema,
  type AddClientRequirementBody,
  type ListClientRequirementsQuery,
} from '@obrador/shared';
import { requireAuthContext, requirePermission } from '../auth/guards.js';
import { clientInfo } from '../http/client-info.js';
import { validate } from '../http/validate.js';
import type { RequirementContext, RequirementService } from './requirement-service.js';

export interface ClientRequirementsRouterDeps {
  requirements: RequirementService;
  requireAuth: RequestHandler;
}

/** Full paths; every route is requireAuth -> requirePermission(action) -> validate -> handler. */
export function createClientRequirementsRouter({
  requirements,
  requireAuth,
}: ClientRequirementsRouterDeps): Router {
  const router = Router();
  const ctxOf = (
    req: Parameters<typeof requireAuthContext>[0] & Parameters<typeof clientInfo>[0],
  ): RequirementContext => {
    const { auth, db } = requireAuthContext(req);
    return { db, actor: auth.user, client: clientInfo(req) };
  };
  const paramsOf = (req: { validated: { params?: unknown } }) =>
    req.validated.params as { clientId: string; documentTypeId: string };

  router.get(
    '/api/clients/:clientId/requirements',
    requireAuth,
    requirePermission('client-requirements.read'),
    validate({ params: clientRequirementsParamsSchema, query: listClientRequirementsQuerySchema }),
    async (req, res) => {
      res.json(
        await requirements.list(
          ctxOf(req),
          paramsOf(req).clientId,
          req.validated.query as ListClientRequirementsQuery,
        ),
      );
    },
  );

  router.post(
    '/api/clients/:clientId/requirements',
    requireAuth,
    requirePermission('client-requirements.manage'),
    validate({ params: clientRequirementsParamsSchema, body: addClientRequirementBodySchema }),
    async (req, res) => {
      const requirement = await requirements.add(
        ctxOf(req),
        paramsOf(req).clientId,
        req.validated.body as AddClientRequirementBody,
      );
      res.status(201).json({ requirement });
    },
  );

  router.delete(
    '/api/clients/:clientId/requirements/:documentTypeId',
    requireAuth,
    requirePermission('client-requirements.manage'),
    validate({ params: clientRequirementParamsSchema }),
    async (req, res) => {
      const { clientId, documentTypeId } = paramsOf(req);
      await requirements.remove(ctxOf(req), clientId, documentTypeId);
      res.status(204).end();
    },
  );

  return router;
}
