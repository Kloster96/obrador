import type { Express, RequestHandler } from 'express';
import type { Logger } from 'pino';
import { createLastAdminGuard } from './accounts/last-admin-guard.js';
import { createAccountService } from './accounts/account-service.js';
import { createAccountRouter } from './accounts/routes.js';
import type { Mailer } from './mail/mailer.js';
import { createClientService } from './clients/client-service.js';
import { createClientsRouter } from './clients/routes.js';
import { createRequirementService } from './client-requirements/requirement-service.js';
import { createClientRequirementsRouter } from './client-requirements/routes.js';
import { createDocumentTypeService } from './document-types/document-type-service.js';
import { createDocumentTypesRouter } from './document-types/routes.js';
import { createDocumentService } from './documents/document-service.js';
import { createDocumentsRouter } from './documents/routes.js';
import { createQueueRouter } from './documents/queue-routes.js';
import { createQueueService } from './documents/queue-service.js';
import { createReviewRouter } from './documents/review-routes.js';
import { createReviewService } from './documents/review-service.js';
import { createEligibilityService } from './eligibility/eligibility-service.js';
import { createEligibilityRouter } from './eligibility/routes.js';
import { createUploadSlots, type UploadSlots } from './files/upload-gate.js';
import type { ObjectStorage } from './storage/object-storage.js';
import { createEmployeeService } from './employees/employee-service.js';
import { createEmployeesRouter } from './employees/routes.js';
import { createSupervisorService } from './supervisors/supervisor-service.js';
import { createSupervisorsRouter } from './supervisors/routes.js';
import { createSessionService } from './users/session-service.js';
import { createUserAdminService } from './users/user-admin-service.js';
import { createUsersRouter } from './users/routes.js';
import { createAuditService, type AuditService } from './audit/audit-service.js';
import type { AuthConfig } from './auth/auth-config.js';
import { createAuthService } from './auth/auth-service.js';
import { createRequireAuth } from './auth/guards.js';
import { createLoginThrottle } from './auth/login-throttle.js';
import type { PasswordHasher } from './auth/password-hasher.js';
import type { RefreshTokenCleanup } from './auth/refresh-token-cleanup.js';
import { createAuthRouter } from './auth/routes.js';
import type { PrismaClient } from './db/client.js';
import { scopedPrisma } from './db/scoped-prisma.js';

/**
 * Composition root of the API modules: the one place that holds the UNSCOPED client and hands
 * out per-organization clients (listed in test/unscoped-client-guard.test.ts).
 * Later batches add their routers inside `mount`.
 */
export interface ApiModuleDeps {
  prisma: PrismaClient;
  config: AuthConfig;
  hasher: PasswordHasher;
  mailer: Mailer;
  /** Origin used to build links in emails (WEB_BASE_URL). */
  webBaseUrl: string;
  logger: Logger;
  /** Refresh-token purge (default: the real one). Tests inject a no-op. */
  cleanup?: RefreshTokenCleanup;
  /** Private object storage for uploaded documents (S3 in production, the in-memory fake in tests). */
  storage: ObjectStorage;
  /** Clock (default: the real one). Tests inject a fixed one to sit right at midnight. */
  now?: () => Date;
  /** In-flight upload slots (default: one set for this process). Tests inject one to hold it. */
  uploadSlots?: UploadSlots;
}

export interface ApiModule {
  /** Pass to createApp({ routes }). */
  mount: (app: Express) => void;
  requireAuth: RequestHandler;
  audit: AuditService;
}

export function createApiModule({
  prisma,
  config,
  hasher,
  mailer,
  webBaseUrl,
  logger,
  cleanup,
  storage,
  now = () => new Date(),
  uploadSlots = createUploadSlots(),
}: ApiModuleDeps): ApiModule {
  const scopeFor = (organizationId: string) => scopedPrisma(prisma, organizationId);
  const audit = createAuditService(prisma);
  const throttle = createLoginThrottle({
    prisma,
    secret: config.loginThrottleSecret,
    requestTimeoutMs: config.requestTimeoutMs,
  });
  const requireAuth = createRequireAuth({ jwtAccessSecret: config.jwtAccessSecret, scopeFor });
  const authService = createAuthService({
    prisma,
    scopeFor,
    audit,
    hasher,
    throttle,
    jwtAccessSecret: config.jwtAccessSecret,
    refreshGraceSeconds: config.refreshGraceSeconds,
    logger,
    ...(cleanup ? { cleanup } : {}),
  });
  const accountService = createAccountService({
    prisma,
    scopeFor,
    audit,
    hasher,
    throttle,
    mailer,
    webBaseUrl,
    logger,
  });
  const userAdmin = createUserAdminService({
    audit,
    throttle,
    lastAdminGuard: createLastAdminGuard(prisma),
    mailer,
    webBaseUrl,
    logger,
  });
  const sessions = createSessionService({ audit, logger });
  const clients = createClientService({ audit, logger });
  const employees = createEmployeeService({ audit, logger });
  const documentTypes = createDocumentTypeService({ audit, logger });
  const requirements = createRequirementService({ audit, logger });
  const supervisors = createSupervisorService();
  const documents = createDocumentService({ audit, logger, storage, now });
  const review = createReviewService({ audit, logger, now });
  const queues = createQueueService({ now });
  const eligibility = createEligibilityService({ now });

  return {
    requireAuth,
    audit,
    mount(app) {
      app.use(createAuthRouter({ service: authService, requireAuth, config }));
      app.use(createAccountRouter(accountService, config));
      app.use(createUsersRouter({ users: userAdmin, sessions, requireAuth, config }));
      app.use(createClientsRouter({ clients, requireAuth }));
      app.use(createEmployeesRouter({ employees, requireAuth }));
      app.use(createDocumentTypesRouter({ documentTypes, requireAuth }));
      app.use(createClientRequirementsRouter({ requirements, requireAuth }));
      app.use(createSupervisorsRouter({ supervisors, requireAuth }));
      app.use(createDocumentsRouter({ documents, requireAuth, config, uploadSlots }));
      app.use(createReviewRouter({ review, requireAuth }));
      app.use(createQueueRouter({ queues, requireAuth }));
      app.use(createEligibilityRouter({ eligibility, requireAuth }));
    },
  };
}
