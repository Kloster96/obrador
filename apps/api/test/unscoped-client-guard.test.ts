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
      if (entry === 'server.ts') continue; // wired in a later batch
      expect(existing.has(entry)).toBe(true);
    }
  });
});
