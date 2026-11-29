import { createApp } from './app.js';
import { EnvValidationError, loadEnv } from './config/env.js';
import { createLogger } from './config/logger.js';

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
  const app = createApp({
    logger,
    webOrigin: env.WEB_ORIGIN,
    requestTimeoutMs: env.REQUEST_TIMEOUT_MS,
  });

  const server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, nodeEnv: env.NODE_ENV }, 'API listening');
  });

  // Node-level limits as a second line of defense against slow clients.
  server.requestTimeout = env.REQUEST_TIMEOUT_MS;
  server.headersTimeout = Math.min(env.REQUEST_TIMEOUT_MS, 15_000);

  const shutdown = (signal: string): void => {
    logger.info({ signal }, 'Shutting down');
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
