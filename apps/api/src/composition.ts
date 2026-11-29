import type { Express, RequestHandler } from 'express';
import { createAuditService, type AuditService } from './audit/audit-service.js';
import type { AuthConfig } from './auth/auth-config.js';
import { createAuthService } from './auth/auth-service.js';
import { createRequireAuth } from './auth/guards.js';
import type { PasswordHasher } from './auth/password-hasher.js';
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
}

export interface ApiModule {
  /** Pass to createApp({ routes }). */
  mount: (app: Express) => void;
  requireAuth: RequestHandler;
  audit: AuditService;
}

export function createApiModule({ prisma, config, hasher }: ApiModuleDeps): ApiModule {
  const scopeFor = (organizationId: string) => scopedPrisma(prisma, organizationId);
  const audit = createAuditService(prisma);
  const requireAuth = createRequireAuth({ jwtAccessSecret: config.jwtAccessSecret, scopeFor });
  const authService = createAuthService({
    prisma,
    scopeFor,
    audit,
    hasher,
    jwtAccessSecret: config.jwtAccessSecret,
  });

  return {
    requireAuth,
    audit,
    mount(app) {
      app.use(createAuthRouter({ service: authService, requireAuth, config }));
    },
  };
}
