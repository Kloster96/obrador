import { Router, type RequestHandler } from 'express';
import {
  eligibilityMatrixQuerySchema,
  employeeEligibilityQuerySchema,
  idParamsSchema,
  type EligibilityMatrixQuery,
  type EmployeeEligibilityQuery,
} from '@obrador/shared';
import { requireAuthContext, requirePermission } from '../auth/guards.js';
import { validate } from '../http/validate.js';
import type { EligibilityContext, EligibilityService } from './eligibility-service.js';

export interface EligibilityRouterDeps {
  eligibility: EligibilityService;
  requireAuth: RequestHandler;
}

/** Full paths; requireAuth -> requirePermission -> validate -> handler. Read-only, not audited. */
export function createEligibilityRouter({
  eligibility,
  requireAuth,
}: EligibilityRouterDeps): Router {
  const router = Router();
  const ctxOf = (req: Parameters<typeof requireAuthContext>[0]): EligibilityContext => {
    const { auth, db } = requireAuthContext(req);
    return { db, actor: auth.user };
  };

  router.get(
    '/api/employees/:id/eligibility',
    requireAuth,
    requirePermission('eligibility.read'),
    validate({ params: idParamsSchema, query: employeeEligibilityQuerySchema }),
    async (req, res) => {
      const { id } = req.validated.params as { id: string };
      const query = req.validated.query as EmployeeEligibilityQuery;
      res.json({ eligibility: await eligibility.forEmployee(ctxOf(req), id, query) });
    },
  );

  router.get(
    '/api/eligibility/matrix',
    requireAuth,
    requirePermission('eligibility.matrix'),
    validate({ query: eligibilityMatrixQuerySchema }),
    async (req, res) => {
      res.json(await eligibility.matrix(ctxOf(req), req.validated.query as EligibilityMatrixQuery));
    },
  );

  return router;
}
