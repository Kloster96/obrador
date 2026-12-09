import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { randomInt } from 'node:crypto';
import {
  acquireTestDatabaseLock,
  assertTestDatabaseUrl,
  deriveTestDatabaseUrl,
  explainReplicaRoleFailure,
  disconnectTestPrisma,
  getTestPrisma,
  prepareTestDatabase,
  resetDatabase,
} from './support/test-db.js';

afterAll(disconnectTestPrisma);
beforeEach(resetDatabase);

describe('test database', () => {
  it('derives the test URL by swapping only the database name', () => {
    const url = deriveTestDatabaseUrl('postgresql://u:p@localhost:5434/obrador');
    expect(url).toBe('postgresql://u:p@localhost:5434/obrador_test');
  });

  it('refuses any database that is not obrador_test', () => {
    expect(() => assertTestDatabaseUrl('postgresql://u:p@localhost:5434/obrador')).toThrow(
      /Refusing/,
    );
    expect(() => assertTestDatabaseUrl(undefined)).toThrow(/DATABASE_URL/);
  });

  it('runs against obrador_test with all migrations applied', async () => {
    const db = getTestPrisma();
    const rows = await db.$queryRaw<{ current_database: string }[]>`SELECT current_database()`;
    expect(rows[0]?.current_database).toBe('obrador_test');

    const tables = await db.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
    const names = tables.map((t) => t.tablename);
    for (const table of ['Organization', 'User', 'RefreshToken', 'UserToken', 'AuditLog']) {
      expect(names).toContain(table);
    }
  });

  it('truncates all tables between tests', async () => {
    const db = getTestPrisma();
    await db.organization.create({ data: { legalName: 'Demo S.A.', taxId: '30-00000000-0' } });
    expect(await db.organization.count()).toBe(1);
    await resetDatabase();
    expect(await db.organization.count()).toBe(0);
  });

  it('does not allow two organizations with the same taxId', async () => {
    const db = getTestPrisma();
    await resetDatabase();
    await db.organization.create({ data: { legalName: 'Uno S.A.', taxId: '30-12345678-9' } });
    await expect(
      db.organization.create({ data: { legalName: 'Dos S.A.', taxId: '30-12345678-9' } }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });
});

describe('test database lock', () => {
  const testUrl = () => assertTestDatabaseUrl(process.env.DATABASE_URL);

  it('is already held by this run, so a second run would fail fast', async () => {
    await expect(acquireTestDatabaseLock(testUrl())).rejects.toThrow(
      /another test run is using obrador_test/i,
    );
  });

  it('can be taken once, refuses a second taker and is free again after release', async () => {
    const key = 1_000_000 + randomInt(1_000_000);
    const release = await acquireTestDatabaseLock(testUrl(), key);
    await expect(acquireTestDatabaseLock(testUrl(), key)).rejects.toThrow(/another test run/i);
    await release();
    const again = await acquireTestDatabaseLock(testUrl(), key);
    await again();
  });

  it('logs, instead of crashing the run, when the lock connection dies', async () => {
    const key = 1_000_000 + randomInt(1_000_000);
    const log = vi.fn();
    const release = await acquireTestDatabaseLock(testUrl(), key, log);
    const admin = new pg.Client({ connectionString: testUrl() });
    await admin.connect();
    try {
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_locks
         WHERE locktype = 'advisory' AND objid = $1 AND granted`,
        [key],
      );
    } finally {
      await admin.end();
    }
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringMatching(/lock/i)));
    await release();
  });

  it('releases the lock when the migrations fail after taking it', async () => {
    const key = 1_000_000 + randomInt(1_000_000);
    const failingMigrate = () => {
      throw new Error('migration exploded');
    };
    await expect(prepareTestDatabase(testUrl(), { key, migrate: failingMigrate })).rejects.toThrow(
      'migration exploded',
    );
    const again = await acquireTestDatabaseLock(testUrl(), key); // free: the failure released it
    await again();
  });

  it('explains the superuser requirement when SET session_replication_role is denied', () => {
    const denied = new Error('permission denied to set parameter "session_replication_role"');
    const explained = explainReplicaRoleFailure(denied);
    expect(explained).toBeInstanceOf(Error);
    expect((explained as Error).message).toMatch(/superuser/);
    expect((explained as Error).message).toMatch(/GRANT SET ON PARAMETER session_replication_role/);
    expect((explained as Error).cause).toBe(denied);
  });

  it('leaves any other error untouched', () => {
    const other = new Error('connection refused');
    expect(explainReplicaRoleFailure(other)).toBe(other);
  });
});
