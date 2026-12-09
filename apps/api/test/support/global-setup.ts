import {
  assertTestDatabaseUrl,
  deriveTestDatabaseUrl,
  ensureTestDatabase,
  migrateTestDatabase,
} from './test-db.js';

/** Runs once before all tests: creates obrador_test if needed and applies migrations. */
export default async function setup(): Promise<void> {
  const base = process.env.DATABASE_URL;
  if (!base)
    throw new Error(
      'DATABASE_URL is not set; tests need a Postgres connection (see .env.example).',
    );
  const testUrl = assertTestDatabaseUrl(deriveTestDatabaseUrl(base));
  await ensureTestDatabase(testUrl);
  migrateTestDatabase(testUrl);
}
