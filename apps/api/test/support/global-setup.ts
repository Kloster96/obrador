import { assertTestDatabaseUrl, deriveTestDatabaseUrl, prepareTestDatabase } from './test-db.js';

/**
 * Runs once before all tests: creates obrador_test if needed, takes the run-wide lock on it and
 * applies migrations (releasing the lock if they fail). The returned teardown releases the lock.
 */
export default async function setup(): Promise<() => Promise<void>> {
  const base = process.env.DATABASE_URL;
  if (!base)
    throw new Error(
      'DATABASE_URL is not set; tests need a Postgres connection (see .env.example).',
    );
  const testUrl = assertTestDatabaseUrl(deriveTestDatabaseUrl(base));
  return prepareTestDatabase(testUrl);
}
