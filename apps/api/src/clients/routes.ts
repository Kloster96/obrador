import { Router, type RequestHandler } from 'express';
import {
  createClientBodySchema,
  listClientsQuerySchema,
  type CreateClientBody,
  type ListClientsQuery,
} from '@obrador/shared';
import { requireAuthContext, requirePermission } from '../auth/guards.js';
import { clientInfo } from '../http/client-info.js';
import { validate } from '../http/validate.js';
import type { ClientContext, ClientService } from './client-service.js';

export interface ClientsRouterDeps {
  clients: ClientService;
  requireAuth: RequestHandler;
}

/** Full paths; every route is requireAuth -> requirePermission(action) -> validate -> handler. */
export function createClientsRouter({ clients, requireAuth }: ClientsRouterDeps): Router {
  const router = Router();
  const ctxOf = (
    req: Parameters<typeof requireAuthContext>[0] & Parameters<typeof clientInfo>[0],
  ): ClientContext => {
    const { auth, db } = requireAuthContext(req);
    return { db, actor: auth.user, client: clientInfo(req) };
  };

  router.post(
    '/api/clients',
    requireAuth,
    requirePermission('clients.create'),
    validate({ body: createClientBodySchema }),
    async (req, res) => {
      const client = await clients.create(ctxOf(req), req.validated.body as CreateClientBody);
      res.status(201).json({ client });
    },
  );

  router.get(
    '/api/clients',
    requireAuth,
    requirePermission('clients.read'),
    validate({ query: listClientsQuerySchema }),
    async (req, res) => {
      res.json(await clients.list(ctxOf(req), req.validated.query as ListClientsQuery));
    },
  );

  return router;
}
