import { defineConfig } from 'vitest/config';
import { deriveTestDatabaseUrl } from './test/support/test-db.js';

const baseUrl = process.env.DATABASE_URL;

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['./test/support/global-setup.ts'],
    // Tests share one database, so files run one after another.
    fileParallelism: false,
    // Workers always see the test database, never the dev one.
    env: baseUrl
      ? { DATABASE_URL: deriveTestDatabaseUrl(baseUrl), NODE_ENV: 'test' }
      : { NODE_ENV: 'test' },
  },
});
