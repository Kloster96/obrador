import { defineConfig } from 'vitest/config';
import { deriveTestDatabaseUrl } from './test/support/test-db.js';

const baseUrl = process.env.DATABASE_URL;

// Fixed dummy secret for tests only (the real one comes from .env and is never used here).
const TEST_LOGIN_THROTTLE_SECRET = 'test-only-not-a-secret-login-throttle-0123456789';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['./test/support/global-setup.ts'],
    // Tests share one database, so files run one after another.
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/generated/**', 'src/server.ts'],
      reporter: ['text', 'text-summary'],
    },
    // Workers always see the test database, never the dev one.
    env: {
      ...(baseUrl ? { DATABASE_URL: deriveTestDatabaseUrl(baseUrl) } : {}),
      NODE_ENV: 'test',
      LOGIN_THROTTLE_SECRET: TEST_LOGIN_THROTTLE_SECRET,
    },
  },
});
