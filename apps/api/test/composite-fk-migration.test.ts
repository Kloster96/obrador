import { readFileSync, readdirSync } from 'node:fs';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertTestDatabaseUrl } from './support/test-db.js';

/**
 * The composite-FK migration starts with a precheck that aborts, with a readable message, when
 * existing rows already disagree with their user's organization (adding the constraints would fail
 * with an opaque error otherwise). Only the precheck (everything before the PRECHECK_END marker)
 * runs here, verbatim, against TEMP tables named like the real ones: the session's temporary
 * schema is searched first, so the real tables are never touched.
 */

const MIGRATIONS = new URL('../prisma/migrations/', import.meta.url);
const dir = readdirSync(MIGRATIONS).find((name) => name.endsWith('_composite_org_foreign_keys'));
const SQL = dir ? readFileSync(new URL(`${dir}/migration.sql`, MIGRATIONS), 'utf8') : '';
const PRECHECK_END = '-- PRECHECK_END';
const PRECHECK = SQL.includes(PRECHECK_END) ? SQL.slice(0, SQL.indexOf(PRECHECK_END)) : '';

let conn: pg.Client;

beforeEach(async () => {
  conn = new pg.Client({ connectionString: assertTestDatabaseUrl(process.env.DATABASE_URL) });
  await conn.connect();
  await conn.query(`
    CREATE TEMP TABLE "User" (id uuid PRIMARY KEY, "organizationId" uuid NOT NULL);
    CREATE TEMP TABLE "RefreshToken" (id uuid PRIMARY KEY, "userId" uuid NOT NULL, "organizationId" uuid NOT NULL);
    CREATE TEMP TABLE "UserToken" (
      id uuid PRIMARY KEY, "userId" uuid NOT NULL, "createdById" uuid, "organizationId" uuid NOT NULL
    );`);
});
afterEach(async () => {
  await conn.end();
});

const uuid = () =>
  conn.query<{ id: string }>('SELECT gen_random_uuid() AS id').then((r) => r.rows[0]!.id);

async function user(organizationId: string): Promise<string> {
  const id = await uuid();
  await conn.query('INSERT INTO "User" (id, "organizationId") VALUES ($1, $2)', [
    id,
    organizationId,
  ]);
  return id;
}

const failureOf = (sql: string) =>
  conn.query(sql).then(
    () => null,
    (err: unknown) => err as Error,
  );

describe('migration composite_org_foreign_keys: precheck', () => {
  it('has a precheck section to test', () => {
    expect(dir, 'migration directory *_composite_org_foreign_keys').toBeDefined();
    expect(PRECHECK.length).toBeGreaterThan(0);
  });

  it('passes on consistent data, including a NULL createdById', async () => {
    const org = await uuid();
    const u = await user(org);
    await conn.query('INSERT INTO "RefreshToken" VALUES (gen_random_uuid(), $1, $2)', [u, org]);
    await conn.query('INSERT INTO "UserToken" VALUES (gen_random_uuid(), $1, NULL, $2)', [u, org]);
    await conn.query('INSERT INTO "UserToken" VALUES (gen_random_uuid(), $1, $1, $2)', [u, org]);
    expect(await failureOf(PRECHECK)).toBeNull();
  });

  it('aborts naming the RefreshToken rows whose organization differs from their user', async () => {
    const orgA = await uuid();
    const orgB = await uuid();
    const userB = await user(orgB);
    const badId = await uuid();
    await conn.query('INSERT INTO "RefreshToken" VALUES ($1, $2, $3)', [badId, userB, orgA]);

    const error = await failureOf(PRECHECK);
    expect(error?.message).toMatch(/RefreshToken/);
    expect(error?.message).toMatch(/organization/i);
    expect(error?.message).toContain(badId);
  });

  it('aborts naming the UserToken rows with a foreign owner or a foreign creator', async () => {
    const orgA = await uuid();
    const orgB = await uuid();
    const userA = await user(orgA);
    const userB = await user(orgB);
    const badOwner = await uuid();
    const badCreator = await uuid();
    const fine = await uuid();
    await conn.query('INSERT INTO "UserToken" VALUES ($1, $2, NULL, $3)', [badOwner, userB, orgA]);
    await conn.query('INSERT INTO "UserToken" VALUES ($1, $2, $3, $4)', [
      badCreator,
      userA,
      userB,
      orgA,
    ]);
    await conn.query('INSERT INTO "UserToken" VALUES ($1, $2, $2, $3)', [fine, userA, orgA]);

    const error = await failureOf(PRECHECK);
    expect(error?.message).toMatch(/UserToken/);
    expect(error?.message).toContain(badOwner);
    expect(error?.message).toContain(badCreator);
    expect(error?.message).not.toContain(fine);
  });
});
