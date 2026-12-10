import { Router, type RequestHandler } from 'express';
import {
  idParamsSchema,
  listCompanyDocumentsQuerySchema,
  listEmployeeDocumentsQuerySchema,
  uploadDocumentBodySchema,
  type ListCompanyDocumentsQuery,
  type ListEmployeeDocumentsQuery,
  type UploadDocumentBody,
} from '@obrador/shared';
import type { AuthConfig } from '../auth/auth-config.js';
import { requireAuthContext, requirePermission } from '../auth/guards.js';
import { uploadGate, type UploadSlots } from '../files/upload-gate.js';
import { singleFileUpload } from '../files/upload-middleware.js';
import { clientInfo } from '../http/client-info.js';
import { checkIdempotencyKey, idempotencyKeyOf } from '../http/idempotency-key.js';
import { limiter } from '../http/rate-limit.js';
import { uploadRequestTimeout } from '../http/request-timeout.js';
import { validate } from '../http/validate.js';
import type { DocumentContext, DocumentService } from './document-service.js';

export interface DocumentsRouterDeps {
  documents: DocumentService;
  requireAuth: RequestHandler;
  config: AuthConfig;
  /** In-flight upload slots of this process (shared by both upload routes). */
  uploadSlots: UploadSlots;
}

/**
 * Full paths; every route is requireAuth -> requirePermission(action) -> validate -> handler.
 * Upload routes add, in this order: the per-user rate limit, the longer upload timeout (120 s
 * instead of 30 s, for slow mobile links), the Idempotency-Key format check, the admission gate
 * (declared size and in-flight slots, see files/upload-gate.ts) and the multipart parser, so nobody makes the server buffer a file
 * without a session, the right role, quota left and a free slot.
 * Which employee a SUPERVISOR may reach is decided in the service.
 */
export function createDocumentsRouter({
  documents,
  requireAuth,
  config,
  uploadSlots,
}: DocumentsRouterDeps): Router {
  const router = Router();
  const admitUpload = uploadGate(uploadSlots, {
    userKeyOf: (req) => requireAuthContext(req).auth.user.id,
  });
  const uploadLimit = limiter(config.rateLimits.uploadDocument, {
    keyGenerator: (req) => `user:${requireAuthContext(req).auth.user.id}`,
  });
  const ctxOf = (
    req: Parameters<typeof requireAuthContext>[0] & Parameters<typeof clientInfo>[0],
  ): DocumentContext => {
    const { auth, db } = requireAuthContext(req);
    return { db, actor: auth.user, client: clientInfo(req) };
  };
  const idOf = (req: { validated: { params?: unknown } }) =>
    (req.validated.params as { id: string }).id;
  const fileOf = (req: { file?: { buffer: Buffer } | undefined }) => req.file?.buffer;

  router.post(
    '/api/employees/:id/documents',
    requireAuth,
    requirePermission('employee-documents.upload'),
    uploadLimit,
    uploadRequestTimeout,
    checkIdempotencyKey,
    admitUpload,
    singleFileUpload,
    validate({ params: idParamsSchema, body: uploadDocumentBodySchema }),
    async (req, res) => {
      const document = await documents.uploadEmployeeDocument(
        ctxOf(req),
        idOf(req),
        req.validated.body as UploadDocumentBody,
        fileOf(req),
        idempotencyKeyOf(req),
      );
      // A replayed key answers exactly like the original creation.
      res.status(201).json({ document });
    },
  );

  router.get(
    '/api/employees/:id/documents',
    requireAuth,
    requirePermission('employee-documents.read'),
    validate({ params: idParamsSchema, query: listEmployeeDocumentsQuerySchema }),
    async (req, res) => {
      res.json(
        await documents.listEmployeeDocuments(
          ctxOf(req),
          idOf(req),
          req.validated.query as ListEmployeeDocumentsQuery,
        ),
      );
    },
  );

  router.get(
    '/api/employee-documents/:id/download',
    requireAuth,
    requirePermission('employee-documents.download'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      res.json(await documents.employeeDownloadLink(ctxOf(req), idOf(req)));
    },
  );

  router.post(
    '/api/company-documents',
    requireAuth,
    requirePermission('company-documents.upload'),
    uploadLimit,
    uploadRequestTimeout,
    checkIdempotencyKey,
    admitUpload,
    singleFileUpload,
    validate({ body: uploadDocumentBodySchema }),
    async (req, res) => {
      const document = await documents.uploadCompanyDocument(
        ctxOf(req),
        req.validated.body as UploadDocumentBody,
        fileOf(req),
        idempotencyKeyOf(req),
      );
      // A replayed key answers exactly like the original creation.
      res.status(201).json({ document });
    },
  );

  router.get(
    '/api/company-documents',
    requireAuth,
    requirePermission('company-documents.read'),
    validate({ query: listCompanyDocumentsQuerySchema }),
    async (req, res) => {
      res.json(
        await documents.listCompanyDocuments(
          ctxOf(req),
          req.validated.query as ListCompanyDocumentsQuery,
        ),
      );
    },
  );

  router.get(
    '/api/company-documents/:id/download',
    requireAuth,
    requirePermission('company-documents.download'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      res.json(await documents.companyDownloadLink(ctxOf(req), idOf(req)));
    },
  );

  return router;
}
