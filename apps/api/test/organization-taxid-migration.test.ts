import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAdmin } from '../src/scripts/create-admin.js';
import {
  assertTestDatabaseUrl,
  disconnectTestPrisma,
  getTestPrisma,
  resetDatabase,
} from './support/test-db.js';

/**
 * Migration 20261130200000_organization_taxid_normalize_leftovers canonicalizes CUIT spellings
 * the old create-admin validator accepted (`30-123456789`, `3012345678-9`) and the first
 * normalization migration left untouched.
 *
 * The SQL runs verbatim against a TEMP table named "Organization": the session's temporary schema
 * is searched first, so the real table is never touched by these cases.
 */

const MIGRATION_SQL = readFileSync(
  new URL(
    '../prisma/migrations/20261130200000_organization_taxid_normalize_leftovers/migration.sql',
    import.meta.url,
  ),
  'utf8',
);

const db = getTestPrisma();
let conn: pg.Client;

async function withOrganizations(taxIds: string[]): Promise<Map<string, string>> {
  await conn.query(`
    CREATE TEMP TABLE "Organization" (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "legalName" text NOT NULL,
      "taxId" text NOT NULL
    )`);
  await conn.query(`CREATE UNIQUE INDEX ON "Organization" ("taxId")`);
  const ids = new Map<string, string>();
  for (const taxId of taxIds) {
    const { rows } = await conn.query<{ id: string }>(
      `INSERT INTO "Organization" ("legalName", "taxId") VALUES ('Org', $1) RETURNING id`,
      [taxId],
    );
    ids.set(taxId, rows[0]!.id);
  }
  return ids;
}

const taxIdOf = async (id: string): Promise<string> =>
  (await conn.query<{ taxId: string }>(`SELECT "taxId" FROM "Organization" WHERE id = $1`, [id]))
    .rows[0]!.taxId;

describe('migration: normalize leftover Organization.taxId spellings', () => {
  beforeEach(async () => {
    conn = new pg.Client({ connectionString: assertTestDatabaseUrl(process.env.DATABASE_URL) });
    await conn.connect();
  });
  afterEach(async () => {
    await conn.end();
  });

  it('rewrites every normalizable spelling into NN-NNNNNNNN-N and is idempotent', async () => {
    const ids = await withOrganizations([
      '30-123456789',
      '3098765432-1',
      ' 20111111112 ',
      '27-22222222-3',
    ]);

    await conn.query(MIGRATION_SQL);
    expect(await taxIdOf(ids.get('30-123456789')!)).toBe('30-12345678-9');
    expect(await taxIdOf(ids.get('3098765432-1')!)).toBe('30-98765432-1');
    expect(await taxIdOf(ids.get(' 20111111112 ')!)).toBe('20-11111111-2');
    expect(await taxIdOf(ids.get('27-22222222-3')!)).toBe('27-22222222-3');

    await conn.query(MIGRATION_SQL); // second run: nothing left to change, no error
    expect(await taxIdOf(ids.get('30-123456789')!)).toBe('30-12345678-9');
  });

  it('aborts with a readable error naming the organizations that would collide', async () => {
    const ids = await withOrganizations(['30-12345678-9', '30-123456789', '20-11111111-2']);

    const error = await conn.query(MIGRATION_SQL).then(
      () => null,
      (err: unknown) => err as Error,
    );
    expect(error?.message).toMatch(/collide/i);
    expect(error?.message).toContain(ids.get('30-12345678-9'));
    expect(error?.message).toContain(ids.get('30-123456789'));
    expect(error?.message).not.toContain(ids.get('20-11111111-2'));
    expect(error?.message).not.toMatch(/duplicate key/i);
    // Nothing was rewritten: the whole statement aborted.
    expect(await taxIdOf(ids.get('30-123456789')!)).toBe('30-123456789');
  });

  it('names every organization of a collision among leftover spellings only', async () => {
    const ids = await withOrganizations(['30-123456789', '3012345678-9', ' 30123456789 ']);

    const error = await conn.query(MIGRATION_SQL).then(
      () => null,
      (err: unknown) => err as Error,
    );
    expect(error?.message).toMatch(/collide/i);
    for (const id of ids.values()) expect(error?.message).toContain(id);
  });

  it('fails loudly on values that are not a CUIT, naming those organizations', async () => {
    const ids = await withOrganizations(['30-12345678-9', 'no-cuit-here', '123']);

    const error = await conn.query(MIGRATION_SQL).then(
      () => null,
      (err: unknown) => err as Error,
    );
    expect(error?.message).toMatch(/not a normalizable CUIT/i);
    expect(error?.message).toContain(ids.get('no-cuit-here'));
    expect(error?.message).toContain(ids.get('123'));
    expect(error?.message).not.toContain(ids.get('30-12345678-9'));
  });

  it('is a no-op on an empty table', async () => {
    await withOrganizations([]);
    await expect(conn.query(MIGRATION_SQL)).resolves.toBeDefined();
  });
});

describe('create-admin after the leftover normalization', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('joins the organization whose CUIT was stored with a single dash', async () => {
    const existing = await db.organization.create({
      data: { legalName: 'Montajes del Sur S.A.', taxId: '30-123456789' },
    });
    const migration = new pg.Client({
      connectionString: assertTestDatabaseUrl(process.env.DATABASE_URL),
    });
    await migration.connect();
    try {
      await migration.query(MIGRATION_SQL); // the real table of the test database
    } finally {
      await migration.end();
    }

    const result = await createAdmin(
      db,
      {
        orgName: 'Montajes del Sur S.A.',
        cuit: '30-12345678-9',
        email: 'admin@montajes.example.test',
        firstName: 'Ana',
        lastName: 'Perez',
      },
      { webBaseUrl: 'http://web.test' },
    );

    expect(result.organizationCreated).toBe(false);
    expect(result.organizationId).toBe(existing.id);
    expect(await db.organization.count()).toBe(1);
  });
});
