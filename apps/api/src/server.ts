import { createApp } from './app.js';
import { EnvValidationError, loadEnv } from './config/env.js';
import { createLogger } from './config/logger.js';
import { buildAuthConfig } from './auth/auth-config.js';
import { createPasswordHasher, hashProfileFor } from './auth/password-hasher.js';
import { createApiModule } from './composition.js';
import { createPrismaClient } from './db/client.js';
import { scopedPrisma } from './db/scoped-prisma.js';
import { createExpiryJob, startExpiryScheduler } from './documents/expiry-job.js';
import { nodeServerTimeouts } from './http/request-timeout.js';
import { createSmtpMailer } from './mail/smtp-mailer.js';
import { createS3Storage } from './storage/s3-storage.js';

function main(): void {
  let env;
  try {
    env = loadEnv();
  } catch (err) {
    // Logger needs env (LOG_LEVEL), so fail fast with a plain message.
    console.error(err instanceof EnvValidationError ? err.message : err);
    process.exit(1);
  }

  const logger = createLogger(env.LOG_LEVEL);
  const prisma = createPrismaClient(env.DATABASE_URL);
  const api = createApiModule({
    prisma,
    config: buildAuthConfig({
      jwtAccessSecret: env.JWT_ACCESS_SECRET,
      loginThrottleSecret: env.LOGIN_THROTTLE_SECRET,
      nodeEnv: env.NODE_ENV,
      requestTimeoutMs: env.REQUEST_TIMEOUT_MS,
    }),
    hasher: createPasswordHasher(hashProfileFor(env.NODE_ENV)),
    mailer: createSmtpMailer({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      from: env.MAIL_FROM,
      secure: env.SMTP_SECURE,
      requireTLS: env.SMTP_REQUIRE_TLS,
      ...(env.SMTP_USER !== undefined && env.SMTP_PASS !== undefined
        ? { user: env.SMTP_USER, pass: env.SMTP_PASS }
        : {}),
    }),
    storage: createS3Storage({
      endpoint: env.S3_ENDPOINT,
      publicEndpoint: env.S3_PUBLIC_ENDPOINT,
      region: env.S3_REGION,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      accessKey: env.S3_ACCESS_KEY,
      secretKey: env.S3_SECRET_KEY,
      bucket: env.S3_BUCKET,
    }),
    webBaseUrl: env.WEB_BASE_URL,
    logger,
  });
  const app = createApp({
    logger,
    routes: api.mount,
    webOrigin: env.WEB_ORIGIN,
    requestTimeoutMs: env.REQUEST_TIMEOUT_MS,
    trustProxy: env.TRUST_PROXY,
  });

  const server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, nodeEnv: env.NODE_ENV }, 'API listening');
  });

  // Node-level limits as a second line of defense against slow clients (per server: the upload
  // limit; the app-level timer keeps every other route at REQUEST_TIMEOUT_MS).
  const nodeTimeouts = nodeServerTimeouts(env.REQUEST_TIMEOUT_MS);
  server.requestTimeout = nodeTimeouts.requestTimeout;
  server.headersTimeout = nodeTimeouts.headersTimeout;

  // Expired documents: in-process, checked every 15 minutes, runs at most once an hour. Tests never
  // start it (buildTestEnv does not know it); they call createExpiryJob directly. The job never
  // holds the unscoped client: it gets the organization list (id and time zone only) and a way to
  // build the scoped client of each one.
  const stopExpiryScheduler = startExpiryScheduler(
    createExpiryJob({
      listOrganizations: () =>
        prisma.organization.findMany({ select: { id: true, timezone: true } }),
      scopeFor: (organizationId) => scopedPrisma(prisma, organizationId),
      audit: api.audit,
      logger,
    }),
  );

  const shutdown = (signal: string): void => {
    logger.info({ signal }, 'Shutting down');
    stopExpiryScheduler();
    server.close(() => void prisma.$disconnect().finally(() => process.exit(0)));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
