import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createPrismaClient, type PrismaClient } from '../../src/db/client.js';

export const TEST_DATABASE_NAME = 'obrador_test';

/** Replaces the database name of a connection string, keeping credentials, host and port. */
export function deriveTestDatabaseUrl(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  url.pathname = `/${TEST_DATABASE_NAME}`;
  return url.toString();
}

/** Refuses to continue unless the URL points at the test database. Never print the URL. */
export function assertTestDatabaseUrl(databaseUrl: string | undefined): string {
  if (!databaseUrl) throw new Error('DATABASE_URL is not set; tests need a Postgres connection.');
  const name = new URL(databaseUrl).pathname.replace(/^\//, '');
  if (name !== TEST_DATABASE_NAME) {
    throw new Error(
      `Refusing to run tests against database "${name}"; expected "${TEST_DATABASE_NAME}".`,
    );
  }
  return databaseUrl;
}

/** Creates obrador_test when missing (needs CREATEDB; in CI it already exists). */
export async function ensureTestDatabase(testUrl: string): Promise<void> {
  const adminUrl = new URL(testUrl);
  adminUrl.pathname = '/postgres';
  const client = new pg.Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    const found = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      TEST_DATABASE_NAME,
    ]);
    if (found.rowCount === 0) await client.query(`CREATE DATABASE ${TEST_DATABASE_NAME}`);
  } finally {
    await client.end();
  }
}

/** Advisory lock key held for a whole test run (any constant, only has to be shared). */
export const TEST_DB_LOCK_KEY = 80_481_207;

/**
 * Takes a session-level advisory lock on obrador_test, on a connection kept open until the
 * returned release function runs. Two test runs sharing the database would truncate each other's
 * tables, so the second one fails fast instead of producing random failures.
 */
export async function acquireTestDatabaseLock(
  testUrl: string,
  key: number = TEST_DB_LOCK_KEY,
): Promise<() => Promise<void>> {
  const client = new pg.Client({ connectionString: testUrl });
  await client.connect();
  try {
    const { rows } = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [key],
    );
    if (!rows[0]?.locked) {
      throw new Error(
        `Another test run is using ${TEST_DATABASE_NAME} (advisory lock ${key} is taken); wait for it to finish.`,
      );
    }
  } catch (error) {
    await client.end();
    throw error;
  }
  // Ending the session releases the lock, even if the explicit unlock is never reached.
  return () => client.end();
}

/** Applies the committed migrations to the test database. */
export function migrateTestDatabase(testUrl: string): void {
  const apiDir = fileURLToPath(new URL('../..', import.meta.url));
  const prismaCli = fileURLToPath(
    new URL('../../../../node_modules/prisma/build/index.js', import.meta.url),
  );
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd: apiDir,
    env: { ...process.env, DATABASE_URL: testUrl },
    stdio: 'pipe',
  });
}

let prisma: PrismaClient | undefined;

/** Unscoped client bound to the test database (test setup is an allowed unscoped caller). */
export function getTestPrisma(): PrismaClient {
  prisma ??= createPrismaClient(assertTestDatabaseUrl(process.env.DATABASE_URL));
  return prisma;
}

/** Empties every table (except Prisma's migration history) between tests. */
export async function resetDatabase(): Promise<void> {
  const db = getTestPrisma();
  const tables = await db.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length === 0) return;
  const list = tables.map((t) => `"${t.tablename}"`).join(', ');
  await db.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
}

export async function disconnectTestPrisma(): Promise<void> {
  await prisma?.$disconnect();
  prisma = undefined;
}
