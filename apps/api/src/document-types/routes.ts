import { Router, type RequestHandler } from 'express';
import {
  createDocumentTypeBodySchema,
  idParamsSchema,
  listDocumentTypesQuerySchema,
  updateDocumentTypeBodySchema,
  type CreateDocumentTypeBody,
  type ListDocumentTypesQuery,
  type UpdateDocumentTypeBody,
} from '@obrador/shared';
import { requireAuthContext, requirePermission } from '../auth/guards.js';
import { clientInfo } from '../http/client-info.js';
import { validate } from '../http/validate.js';
import type { DocumentTypeContext, DocumentTypeService } from './document-type-service.js';

export interface DocumentTypesRouterDeps {
  documentTypes: DocumentTypeService;
  requireAuth: RequestHandler;
}

/** Full paths; every route is requireAuth -> requirePermission(action) -> validate -> handler. */
export function createDocumentTypesRouter({
  documentTypes,
  requireAuth,
}: DocumentTypesRouterDeps): Router {
  const router = Router();
  const ctxOf = (
    req: Parameters<typeof requireAuthContext>[0] & Parameters<typeof clientInfo>[0],
  ): DocumentTypeContext => {
    const { auth, db } = requireAuthContext(req);
    return { db, actor: auth.user, client: clientInfo(req) };
  };
  const idOf = (req: { validated: { params?: unknown } }) =>
    (req.validated.params as { id: string }).id;

  router.post(
    '/api/document-types',
    requireAuth,
    requirePermission('document-types.create'),
    validate({ body: createDocumentTypeBodySchema }),
    async (req, res) => {
      const documentType = await documentTypes.create(
        ctxOf(req),
        req.validated.body as CreateDocumentTypeBody,
      );
      res.status(201).json({ documentType });
    },
  );

  router.get(
    '/api/document-types',
    requireAuth,
    requirePermission('document-types.read'),
    validate({ query: listDocumentTypesQuerySchema }),
    async (req, res) => {
      res.json(await documentTypes.list(ctxOf(req), req.validated.query as ListDocumentTypesQuery));
    },
  );

  router.get(
    '/api/document-types/:id',
    requireAuth,
    requirePermission('document-types.read'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      res.json({ documentType: await documentTypes.get(ctxOf(req), idOf(req)) });
    },
  );

  router.patch(
    '/api/document-types/:id',
    requireAuth,
    requirePermission('document-types.update'),
    validate({ params: idParamsSchema, body: updateDocumentTypeBodySchema }),
    async (req, res) => {
      const documentType = await documentTypes.update(
        ctxOf(req),
        idOf(req),
        req.validated.body as UpdateDocumentTypeBody,
      );
      res.json({ documentType });
    },
  );

  router.post(
    '/api/document-types/:id/deactivate',
    requireAuth,
    requirePermission('document-types.deactivate'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      res.json({ documentType: await documentTypes.deactivate(ctxOf(req), idOf(req)) });
    },
  );

  router.post(
    '/api/document-types/:id/activate',
    requireAuth,
    requirePermission('document-types.deactivate'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      res.json({ documentType: await documentTypes.activate(ctxOf(req), idOf(req)) });
    },
  );

  return router;
}
