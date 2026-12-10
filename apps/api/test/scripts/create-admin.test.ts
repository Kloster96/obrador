import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createAdmin, parseCreateAdminArgs } from '../../src/scripts/create-admin.js';
import { hashToken } from '../../src/auth/tokens.js';
import { buildTestApp, loginAs } from '../support/api.js';
import { createTestUser } from '../support/auth-helpers.js';
import {
  assertTestDatabaseUrl,
  disconnectTestPrisma,
  getTestPrisma,
  resetDatabase,
} from '../support/test-db.js';

const db = getTestPrisma();
const WEB = 'http://web.test';
const input = {
  orgName: 'Montajes del Sur S.R.L.',
  cuit: '30-12345678-1',
  email: 'Admin@Montajes.example.test',
  firstName: 'Mariana',
  lastName: 'Quiroga',
};

describe('createAdmin', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('creates the organization, a passwordless ADMIN and an invitation link', async () => {
    const result = await createAdmin(db, input, { webBaseUrl: WEB });

    expect(result.link).toMatch(
      new RegExp(`^${WEB}/aceptar-invitacion\\?token=[A-Za-z0-9_-]{43}$`),
    );
    const org = await db.organization.findFirstOrThrow();
    expect(org).toMatchObject({ legalName: input.orgName, taxId: input.cuit });
    const user = await db.user.findUniqueOrThrow({
      where: { email: 'admin@montajes.example.test' },
    });
    expect(user).toMatchObject({
      role: 'ADMIN',
      organizationId: org.id,
      passwordHash: null,
      isActive: true,
    });

    const token = new URL(result.link).searchParams.get('token')!;
    const stored = await db.userToken.findFirstOrThrow({ where: { userId: user.id } });
    expect(stored.type).toBe('INVITE');
    expect(stored.tokenHash).toBe(hashToken(token));
    expect(JSON.stringify(stored)).not.toContain(token);
    const hours = (stored.expiresAt.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(71.9);
  });

  it('the link works end to end: accept the invite, then log in', async () => {
    const result = await createAdmin(db, input, { webBaseUrl: WEB });
    const token = new URL(result.link).searchParams.get('token')!;
    const app = buildTestApp();
    const password = 'a brand new passphrase 42';
    expect(
      (await request(app).post('/api/auth/accept-invite').send({ token, password })).status,
    ).toBe(204);
    expect((await loginAs(app, { email: 'admin@montajes.example.test' }, password)).status).toBe(
      200,
    );
  });

  it('reuses an existing organization by CUIT', async () => {
    await createAdmin(db, input, { webBaseUrl: WEB });
    await createAdmin(db, { ...input, email: 'otra@montajes.example.test' }, { webBaseUrl: WEB });
    expect(await db.organization.count()).toBe(1);
    expect(await db.user.count()).toBe(2);
  });

  it('resolves the same organization for a CUIT with and without dashes', async () => {
    await createAdmin(db, { ...input, cuit: '30-12345678-1' }, { webBaseUrl: WEB });
    const second = await createAdmin(
      db,
      { ...input, cuit: '30123456781', email: 'otra@montajes.example.test' },
      { webBaseUrl: WEB },
    );

    expect(second.organizationCreated).toBe(false);
    const orgs = await db.organization.findMany();
    expect(orgs).toHaveLength(1);
    expect(orgs[0]?.taxId).toBe('30-12345678-1'); // ONE canonical form is stored
    expect(await db.user.count()).toBe(2);

    // And the other way around: stored from the compact spelling, found with dashes.
    await createAdmin(
      db,
      { ...input, cuit: '20111111112', email: 'c@montajes.example.test' },
      { webBaseUrl: WEB },
    );
    await createAdmin(
      db,
      { ...input, cuit: '20-11111111-2', email: 'd@montajes.example.test' },
      { webBaseUrl: WEB },
    );
    expect(await db.organization.count({ where: { taxId: '20-11111111-2' } })).toBe(1);
    expect(await db.organization.count()).toBe(2);
  });

  it('ends with ONE organization when several runs with the same CUIT race', async () => {
    const spellings = ['30-12345678-1', '30123456781'];
    const runs = Array.from({ length: 6 }, (_, i) =>
      createAdmin(
        db,
        { ...input, cuit: spellings[i % 2]!, email: `race${i}@montajes.example.test` },
        { webBaseUrl: WEB },
      ),
    );
    const results = await Promise.all(runs);

    expect(await db.organization.count()).toBe(1);
    expect(await db.user.count()).toBe(6);
    expect(new Set(results.map((r) => r.organizationId)).size).toBe(1);
  });

  it('refuses an email that already exists (in any organization) and changes nothing', async () => {
    const existing = await createTestUser(db, { label: 'taken' });
    const before = await db.organization.count();
    await expect(
      createAdmin(
        db,
        { ...input, cuit: '30-99999999-5', email: existing.email },
        { webBaseUrl: WEB },
      ),
    ).rejects.toThrow(/ya existe/i);
    expect(await db.organization.count()).toBe(before);
    expect(await db.userToken.count()).toBe(0);
  });

  it('adds an ADMIN to an organization already stored with an invalid-digit CUIT (recovery path)', async () => {
    // Created before the check-digit rule (the old README example).
    const legacy = await db.organization.create({
      data: { legalName: 'Legacy S.R.L.', taxId: '30-12345678-9' },
    });
    const result = await createAdmin(
      db,
      { ...input, cuit: '30123456789', email: 'recovery@montajes.example.test' },
      { webBaseUrl: WEB },
    );

    expect(result.organizationCreated).toBe(false);
    expect(result.organizationId).toBe(legacy.id);
    expect(await db.organization.count()).toBe(1);
    const user = await db.user.findUniqueOrThrow({
      where: { email: 'recovery@montajes.example.test' },
    });
    expect(user).toMatchObject({ role: 'ADMIN', organizationId: legacy.id });
  });

  it('a NEW organization with an invalid check digit is rejected even if a legacy one exists', async () => {
    await db.organization.create({ data: { legalName: 'Legacy S.R.L.', taxId: '30-12345678-9' } });
    await expect(
      createAdmin(db, { ...input, cuit: '30-87654321-9' }, { webBaseUrl: WEB }),
    ).rejects.toThrow(/cuit/i);
    expect(await db.organization.count()).toBe(1);
    expect(await db.user.count()).toBe(0);
  });

  it('refuses a CUIT with a wrong check digit and creates nothing', async () => {
    await expect(
      createAdmin(db, { ...input, cuit: '30-12345678-9' }, { webBaseUrl: WEB }),
    ).rejects.toThrow(/cuit/i);
    expect(await db.organization.count()).toBe(0);
    expect(await db.user.count()).toBe(0);
  });

  it('the wrong-digit error does not echo the CUIT', async () => {
    const error = await createAdmin(
      db,
      { ...input, cuit: '30-87654321-9' },
      { webBaseUrl: WEB },
    ).catch((err: Error) => err);
    expect((error as Error).message).not.toContain('87654321');
  });

  it('does not write the token to the audit log', async () => {
    const result = await createAdmin(db, input, { webBaseUrl: WEB });
    const token = new URL(result.link).searchParams.get('token')!;
    expect(JSON.stringify(await db.auditLog.findMany())).not.toContain(token);
  });
});

describe('parseCreateAdminArgs', () => {
  const argv = [
    '--org-name',
    'Montajes del Sur S.R.L.',
    '--cuit',
    '30-12345678-1',
    '--email',
    'admin@example.test',
    '--first-name',
    'Mariana',
    '--last-name',
    'Quiroga',
  ];

  it('parses the five required flags', () => {
    expect(parseCreateAdminArgs(argv)).toEqual({
      orgName: 'Montajes del Sur S.R.L.',
      cuit: '30-12345678-1',
      email: 'admin@example.test',
      firstName: 'Mariana',
      lastName: 'Quiroga',
    });
  });

  it('normalizes the CUIT to its canonical form', () => {
    const compact = argv.map((a) => (a === '30-12345678-1' ? '30123456781' : a));
    expect(parseCreateAdminArgs(compact).cuit).toBe('30-12345678-1');
  });

  it('rejects missing flags, bad emails, bad CUITs and unknown flags', () => {
    expect(() => parseCreateAdminArgs(argv.slice(2))).toThrow(/org-name/);
    expect(() => parseCreateAdminArgs([...argv, '--password', 'x'])).toThrow();
    expect(() =>
      parseCreateAdminArgs(argv.map((a) => (a === 'admin@example.test' ? 'nope' : a))),
    ).toThrow(/email/);
    expect(() =>
      parseCreateAdminArgs(argv.map((a) => (a === '30-12345678-1' ? '123' : a))),
    ).toThrow(/cuit/i);
  });

  it('accepts the shape of a CUIT with a wrong digit: the digit is checked against the database later', () => {
    const wrong = argv.map((a) => (a === '30-12345678-1' ? '30123456789' : a));
    expect(parseCreateAdminArgs(wrong).cuit).toBe('30-12345678-9');
  });
});

describe('create-admin CLI wrapper (real process, test database)', () => {
  beforeEach(resetDatabase);

  const script = fileURLToPath(new URL('../../src/scripts/create-admin.ts', import.meta.url));
  const cwd = fileURLToPath(new URL('../..', import.meta.url));

  /** Synthetic environment: never the developer's .env, and always the TEST database. */
  const childEnv = (): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH,
    NODE_ENV: 'test',
    DATABASE_URL: assertTestDatabaseUrl(process.env.DATABASE_URL),
    S3_ENDPOINT: 'http://localhost:9000',
    S3_ACCESS_KEY: 'test-access-key',
    S3_SECRET_KEY: 'test-secret-key-123',
    S3_BUCKET: 'test-bucket',
    N8N_WEBHOOK_BASE_URL: 'http://localhost:5678',
    N8N_WEBHOOK_HMAC_SECRET: 'x'.repeat(40),
    JWT_ACCESS_SECRET: 'a'.repeat(40),
    LOGIN_THROTTLE_SECRET: 'c'.repeat(40),
    WEB_BASE_URL: WEB,
  });

  const run = (args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', script, ...args], {
      cwd,
      env: childEnv(),
      encoding: 'utf8',
      timeout: 60_000,
    });

  const goodArgs = [
    '--org-name',
    'Montajes del Sur S.R.L.',
    '--cuit',
    '30-12345678-1',
    '--email',
    'cli.admin@example.test',
    '--first-name',
    'Mariana',
    '--last-name',
    'Quiroga',
  ];

  it('usage error: exits 1 with the offending flag and writes nothing', async () => {
    const result = run(['--org-name', 'Solo Nombre']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--cuit is required');
    expect(result.stderr).toContain('Uso:');
    expect(await db.organization.count()).toBe(0);
  });

  it('success: creates the organization and ADMIN, prints the link once, no token stored raw', async () => {
    const result = run(goodArgs);
    expect(result.status).toBe(0);
    const link = /(http:\/\/web\.test\/aceptar-invitacion\?token=[A-Za-z0-9_-]{43})/.exec(
      result.stdout,
    )?.[1];
    expect(link).toBeDefined();
    const token = new URL(link!).searchParams.get('token')!;
    const user = await db.user.findUniqueOrThrow({ where: { email: 'cli.admin@example.test' } });
    expect(user).toMatchObject({ role: 'ADMIN', passwordHash: null });
    const stored = await db.userToken.findFirstOrThrow({ where: { userId: user.id } });
    expect(stored.tokenHash).toBe(hashToken(token));

    // A second run with the same email refuses and exits non-zero.
    const again = run(goodArgs);
    expect(again.status).toBe(1);
    expect(again.stderr).toContain('Ya existe un usuario');
  });
});
