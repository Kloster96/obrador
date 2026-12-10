import { Router, type RequestHandler } from 'express';
import {
  createEmployeeBodySchema,
  idParamsSchema,
  listEmployeesQuerySchema,
  listUnassignedEmployeesQuerySchema,
  updateEmployeeBodySchema,
  type CreateEmployeeBody,
  type ListEmployeesQuery,
  type ListUnassignedEmployeesQuery,
  type UpdateEmployeeBody,
} from '@obrador/shared';
import { requireAuthContext, requirePermission } from '../auth/guards.js';
import { clientInfo } from '../http/client-info.js';
import { validate } from '../http/validate.js';
import type { EmployeeContext, EmployeeService } from './employee-service.js';

export interface EmployeesRouterDeps {
  employees: EmployeeService;
  requireAuth: RequestHandler;
}

/**
 * Full paths; every route is requireAuth -> requirePermission(action) -> validate -> handler.
 * Who may see WHICH employee (supervisors) and what is masked is decided in the service.
 */
export function createEmployeesRouter({ employees, requireAuth }: EmployeesRouterDeps): Router {
  const router = Router();
  const ctxOf = (
    req: Parameters<typeof requireAuthContext>[0] & Parameters<typeof clientInfo>[0],
  ): EmployeeContext => {
    const { auth, db } = requireAuthContext(req);
    return { db, actor: auth.user, client: clientInfo(req) };
  };
  const idOf = (req: { validated: { params?: unknown } }) =>
    (req.validated.params as { id: string }).id;

  router.post(
    '/api/employees',
    requireAuth,
    requirePermission('employees.create'),
    validate({ body: createEmployeeBodySchema }),
    async (req, res) => {
      const employee = await employees.create(ctxOf(req), req.validated.body as CreateEmployeeBody);
      res.status(201).json({ employee });
    },
  );

  router.get(
    '/api/employees',
    requireAuth,
    requirePermission('employees.read'),
    validate({ query: listEmployeesQuerySchema }),
    async (req, res) => {
      res.json(await employees.list(ctxOf(req), req.validated.query as ListEmployeesQuery));
    },
  );

  // Declared BEFORE /api/employees/:id, which would otherwise take "unassigned" as an id.
  router.get(
    '/api/employees/unassigned',
    requireAuth,
    requirePermission('employees.read-unassigned'),
    validate({ query: listUnassignedEmployeesQuerySchema }),
    async (req, res) => {
      res.json(
        await employees.listUnassigned(
          ctxOf(req),
          req.validated.query as ListUnassignedEmployeesQuery,
        ),
      );
    },
  );

  router.get(
    '/api/employees/:id',
    requireAuth,
    requirePermission('employees.read'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      res.json({ employee: await employees.get(ctxOf(req), idOf(req)) });
    },
  );

  router.patch(
    '/api/employees/:id',
    requireAuth,
    requirePermission('employees.update'),
    validate({ params: idParamsSchema, body: updateEmployeeBodySchema }),
    async (req, res) => {
      const employee = await employees.update(
        ctxOf(req),
        idOf(req),
        req.validated.body as UpdateEmployeeBody,
      );
      res.json({ employee });
    },
  );

  router.post(
    '/api/employees/:id/deactivate',
    requireAuth,
    requirePermission('employees.deactivate'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      res.json({ employee: await employees.deactivate(ctxOf(req), idOf(req)) });
    },
  );

  router.post(
    '/api/employees/:id/activate',
    requireAuth,
    requirePermission('employees.deactivate'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      res.json({ employee: await employees.activate(ctxOf(req), idOf(req)) });
    },
  );

  return router;
}
