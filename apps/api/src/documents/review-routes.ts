import { Router, type RequestHandler } from 'express';
import { idParamsSchema, rejectDocumentBodySchema, type RejectDocumentBody } from '@obrador/shared';
import { requireAuthContext, requirePermission } from '../auth/guards.js';
import { clientInfo } from '../http/client-info.js';
import { validate } from '../http/validate.js';
import type { DocumentContext } from './document-service.js';
import type { ReviewService } from './review-service.js';

export interface ReviewRouterDeps {
  review: ReviewService;
  requireAuth: RequestHandler;
}

/** Approve and reject, for both kinds. Full paths; requireAuth -> requirePermission -> validate. */
export function createReviewRouter({ review, requireAuth }: ReviewRouterDeps): Router {
  const router = Router();
  const ctxOf = (
    req: Parameters<typeof requireAuthContext>[0] & Parameters<typeof clientInfo>[0],
  ): DocumentContext => {
    const { auth, db } = requireAuthContext(req);
    return { db, actor: auth.user, client: clientInfo(req) };
  };
  const idOf = (req: { validated: { params?: unknown } }) =>
    (req.validated.params as { id: string }).id;

  router.post(
    '/api/employee-documents/:id/approve',
    requireAuth,
    requirePermission('employee-documents.review'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      res.json({ document: await review.approve(ctxOf(req), 'EMPLOYEE', idOf(req)) });
    },
  );
  router.post(
    '/api/employee-documents/:id/reject',
    requireAuth,
    requirePermission('employee-documents.review'),
    validate({ params: idParamsSchema, body: rejectDocumentBodySchema }),
    async (req, res) => {
      const body = req.validated.body as RejectDocumentBody;
      res.json({ document: await review.reject(ctxOf(req), 'EMPLOYEE', idOf(req), body) });
    },
  );
  router.post(
    '/api/company-documents/:id/approve',
    requireAuth,
    requirePermission('company-documents.review'),
    validate({ params: idParamsSchema }),
    async (req, res) => {
      res.json({ document: await review.approve(ctxOf(req), 'COMPANY', idOf(req)) });
    },
  );
  router.post(
    '/api/company-documents/:id/reject',
    requireAuth,
    requirePermission('company-documents.review'),
    validate({ params: idParamsSchema, body: rejectDocumentBodySchema }),
    async (req, res) => {
      const body = req.validated.body as RejectDocumentBody;
      res.json({ document: await review.reject(ctxOf(req), 'COMPANY', idOf(req), body) });
    },
  );

  return router;
}
