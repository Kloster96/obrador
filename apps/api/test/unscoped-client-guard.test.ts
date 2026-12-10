import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const srcDir = fileURLToPath(new URL('../src', import.meta.url));

/**
 * The ONLY places allowed to touch the unscoped Prisma client or the generated client directly.
 * Adding a file here is a security decision: it can see every organization. Keep it short and
 * justify each entry (login/forgot/accept-invite lookups by email or token, create-admin script).
 */
const ALLOWLIST = new Set([
  'db/client.ts', // defines the unscoped client
  'db/scoped-prisma.ts', // builds the scoped client from it
  'server.ts', // composition root: creates the client once and hands out scoped ones
  'composition.ts', // composition root of the API modules: builds scoped clients from the unscoped one
  'auth/auth-service.ts', // user-by-email and refresh-token-by-hash lookups before the organization is known
  'auth/refresh-token-cleanup.ts', // purge of old refresh-token rows across every organization (maintenance)
  'auth/login-throttle.ts', // failed-login counters keyed by HMAC(email): no organization, also for unknown emails
  'accounts/account-service.ts', // user-by-email and token-by-hash lookups before the organization is known (forgot/accept-invite/reset)
  'scripts/create-admin.ts', // bootstrap CLI: creates the first organization and ADMIN (no organization exists yet)
  // DELIBERATE raw-query exception (ADR-005): locks the org's active ADMIN rows with SELECT ... FOR UPDATE
  // inside a transaction; the scoped client refuses raw queries by design. Three conditions are
  // enforced by test/accounts/last-admin-guard.test.ts. Do NOT add more queries to this module.
  'accounts/last-admin-guard.ts',
  // DELIBERATE unscoped read (ADR-005): lists organization ids and time zones so the expiry job can
  // then work per organization with the SCOPED client. The only unscoped call allowed in it is
  // organization.findMany with select { id, timezone }; watched by the last test of this file.
  'documents/expiry-job.ts',
  'audit/audit-service.ts', // audit rows with a null organization (failed login, unknown email)
]);

const FORBIDDEN_IMPORT = /from\s+['"][^'"]*(db\/client|generated\/prisma)[^'"]*['"]/;

function listSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'generated' ? [] : listSources(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

describe('unscoped Prisma client guard', () => {
  it('is only imported from the documented allowlist', () => {
    const offenders = listSources(srcDir)
      .map((file) => relative(srcDir, file))
      .filter((file) => !ALLOWLIST.has(file))
      .filter((file) => FORBIDDEN_IMPORT.test(readFileSync(join(srcDir, file), 'utf8')));

    expect(offenders).toEqual([]);
  });

  it('only lists files that exist (no stale allowlist entries)', () => {
    const existing = new Set(listSources(srcDir).map((file) => relative(srcDir, file)));
    for (const entry of ALLOWLIST) {
      expect(existing.has(entry)).toBe(true);
    }
  });

  it('lets documents/expiry-job.ts use the unscoped client ONLY to list organization ids and time zones', () => {
    const source = readFileSync(join(srcDir, 'documents/expiry-job.ts'), 'utf8')
      // comments may mention anything; only code counts
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '')
      .replace(/\s+/g, ' ')
      .replace(/,\s*([}\]])/g, ' $1');

    // The two ONLY allowed uses of the unscoped `deps.prisma`.
    const allowed = [
      'deps.prisma.organization.findMany({ select: { id: true, timezone: true } })',
      'scopedPrisma(deps.prisma, organization.id)',
    ];
    let rest = source;
    for (const snippet of allowed) {
      expect(rest, `missing: ${snippet}`).toContain(snippet);
      rest = rest.replaceAll(snippet, '');
    }
    // What is left may declare the `prisma` property type, never use the client.
    expect(rest.match(/(?<![\w-])prisma(?![\w-])(?!\s*:)/g)).toBeNull();
    expect(rest).not.toMatch(/\$(queryRaw|executeRaw|transaction|queryRawUnsafe|executeRawUnsafe)/);
  });
});
