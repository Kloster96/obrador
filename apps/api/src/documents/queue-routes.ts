import { Router, type RequestHandler } from 'express';
import {
  expiringDocumentsQuerySchema,
  pendingReviewQuerySchema,
  type ExpiringDocumentsQuery,
  type PendingReviewQuery,
} from '@obrador/shared';
import { requireAuthContext, requirePermission } from '../auth/guards.js';
import { clientInfo } from '../http/client-info.js';
import { validate } from '../http/validate.js';
import type { DocumentContext } from './document-service.js';
import type { QueueService } from './queue-service.js';

export interface QueueRouterDeps {
  queues: QueueService;
  requireAuth: RequestHandler;
}

/** The reviewers' queues. Full paths; requireAuth -> requirePermission -> validate -> handler. */
export function createQueueRouter({ queues, requireAuth }: QueueRouterDeps): Router {
  const router = Router();
  const ctxOf = (
    req: Parameters<typeof requireAuthContext>[0] & Parameters<typeof clientInfo>[0],
  ): DocumentContext => {
    const { auth, db } = requireAuthContext(req);
    return { db, actor: auth.user, client: clientInfo(req) };
  };

  router.get(
    '/api/documents/pending-review',
    requireAuth,
    requirePermission('documents.review-queue'),
    validate({ query: pendingReviewQuerySchema }),
    async (req, res) => {
      res.json(await queues.pendingReview(ctxOf(req), req.validated.query as PendingReviewQuery));
    },
  );

  router.get(
    '/api/documents/expiring',
    requireAuth,
    requirePermission('documents.expiring'),
    validate({ query: expiringDocumentsQuerySchema }),
    async (req, res) => {
      res.json(await queues.expiring(ctxOf(req), req.validated.query as ExpiringDocumentsQuery));
    },
  );

  return router;
}
