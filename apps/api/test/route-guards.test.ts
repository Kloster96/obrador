import type { Express } from 'express';
import { describe, expect, it } from 'vitest';
import { guardKindOf } from '../src/auth/guards.js';
import { singleFileUpload } from '../src/files/upload-middleware.js';
import { uploadRequestTimeout } from '../src/http/request-timeout.js';
import { buildTestApp } from './support/api.js';

/**
 * Routes that may be reached without a session. Everything else MUST be behind
 * requireAuth followed by requirePermission(action). Adding a path here is a security decision.
 */
const PUBLIC_ROUTES = new Set([
  'GET /health',
  'POST /api/auth/login',
  'POST /api/auth/refresh', // cookie-authenticated, CSRF-guarded
  'POST /api/auth/logout', // cookie-authenticated, CSRF-guarded
  // public by design: protected by single-use tokens + rate limit
  'POST /api/auth/forgot-password',
  'POST /api/auth/reset-password',
  'POST /api/auth/accept-invite',
]);

/** The allowlist is keyed by METHOD + path: a new method on a public path is NOT public. */
const routeKey = (route: { method: string; path: string }) => `${route.method} ${route.path}`;

/** Routes that fail the guard rule (not public, and without requireAuth then requirePermission). */
function findUnguarded(
  routes: { method: string; path: string; handlers: unknown[] }[],
  publicRoutes: ReadonlySet<string>,
) {
  return routes
    .filter((r) => !publicRoutes.has(routeKey(r)))
    .filter((r) => {
      const kinds = r.handlers.map(guardKindOf).filter(Boolean);
      const auth = kinds.indexOf('auth');
      const permission = kinds.indexOf('permission');
      return !(auth !== -1 && permission !== -1 && auth < permission);
    })
    .map(routeKey);
}

/** Test-only probe route registered by buildTestApp; it is guarded like production routes. */
interface Layer {
  route?: { path: string; methods: Record<string, boolean>; stack: { handle: unknown }[] };
  name?: string;
  handle?: { stack?: Layer[] };
}

function collectRoutes(layers: Layer[]): { method: string; path: string; handlers: unknown[] }[] {
  return layers.flatMap((layer) => {
    if (layer.route) {
      const methods = Object.keys(layer.route.methods).filter((m) => layer.route?.methods[m]);
      return methods.map((method) => ({
        method: method.toUpperCase(),
        path: layer.route!.path,
        handlers: layer.route!.stack.map((l) => l.handle),
      }));
    }
    // Routers mounted with app.use(router): their paths are written in full (no prefix).
    return layer.handle?.stack ? collectRoutes(layer.handle.stack) : [];
  });
}

describe('route enumeration', () => {
  const app = buildTestApp() as Express & { router: { stack: Layer[] } };
  const routes = collectRoutes(app.router.stack);

  it('finds the known routes (the walker itself works)', () => {
    const found = routes.map((r) => `${r.method} ${r.path}`);
    expect(found).toEqual(
      expect.arrayContaining([
        'GET /health',
        'POST /api/auth/login',
        'POST /api/auth/refresh',
        'POST /api/auth/logout',
        'GET /api/auth/me',
        'POST /api/auth/change-password',
      ]),
    );
  });

  it('puts requireAuth and then requirePermission on every non-public route', () => {
    expect(findUnguarded(routes, PUBLIC_ROUTES)).toEqual([]);
  });

  it('does not let another method on a public path skip the guard check', () => {
    const unguardedGet = { method: 'GET', path: '/api/auth/login', handlers: [() => undefined] };
    expect(findUnguarded([unguardedGet], PUBLIC_ROUTES)).toEqual(['GET /api/auth/login']);
    // The same route, declared public by METHOD + path, is allowed.
    const publicPost = { ...unguardedGet, method: 'POST' };
    expect(findUnguarded([publicPost], PUBLIC_ROUTES)).toEqual([]);
  });

  it('gives the longer upload timeout to the two upload routes and to nothing else', () => {
    const withLongerTimeout = routes
      .filter((r) => r.handlers.includes(uploadRequestTimeout))
      .map(routeKey)
      .sort();
    expect(withLongerTimeout).toEqual([
      'POST /api/company-documents',
      'POST /api/employees/:id/documents',
    ]);
  });

  it('admits an upload (declared size, free slot) before the multipart parser reads the body', () => {
    const uploads = routes.filter((r) => r.handlers.includes(singleFileUpload));
    expect(uploads.map(routeKey).sort()).toEqual([
      'POST /api/company-documents',
      'POST /api/employees/:id/documents',
    ]);
    for (const route of uploads) {
      const gate = route.handlers.findIndex((h) => (h as { name?: string }).name === 'admitUpload');
      expect(gate, routeKey(route)).toBeGreaterThan(-1);
      expect(gate, routeKey(route)).toBeLessThan(route.handlers.indexOf(singleFileUpload));
    }
  });

  it('has no stale entries in the public allowlist', () => {
    const existing = new Set(routes.map(routeKey));
    const stale = [...PUBLIC_ROUTES].filter((p) => !existing.has(p));
    expect(stale).toEqual([]);
  });

  it('knows the eligibility routes (read-only, guarded like the rest)', () => {
    const found = routes.map((r) => `${r.method} ${r.path}`);
    expect(found).toEqual(
      expect.arrayContaining(['GET /api/employees/:id/eligibility', 'GET /api/eligibility/matrix']),
    );
  });

  it('knows the account, session and user routes', () => {
    const found = routes.map((r) => `${r.method} ${r.path}`);
    expect(found).toEqual(
      expect.arrayContaining([
        'POST /api/auth/accept-invite',
        'POST /api/auth/forgot-password',
        'POST /api/auth/reset-password',
        'GET /api/sessions',
        'DELETE /api/sessions/:id',
        'POST /api/users',
        'GET /api/users',
        'GET /api/users/:id',
        'PATCH /api/users/:id',
        'POST /api/users/:id/deactivate',
        'POST /api/users/:id/activate',
        'POST /api/users/:id/recovery-link',
        'POST /api/users/:id/revoke-sessions',
        'POST /api/users/:id/unlock',
        'POST /api/clients',
        'GET /api/clients',
        'POST /api/employees',
        'GET /api/employees',
        'GET /api/employees/:id',
        'PATCH /api/employees/:id',
        'POST /api/employees/:id/deactivate',
        'POST /api/employees/:id/activate',
        'POST /api/document-types',
        'GET /api/document-types',
        'GET /api/document-types/:id',
        'PATCH /api/document-types/:id',
        'POST /api/document-types/:id/deactivate',
        'POST /api/document-types/:id/activate',
        'GET /api/clients/:clientId/requirements',
        'POST /api/clients/:clientId/requirements',
        'DELETE /api/clients/:clientId/requirements/:documentTypeId',
        'POST /api/employees/:id/documents',
        'GET /api/employees/:id/documents',
        'GET /api/employee-documents/:id/download',
        'POST /api/company-documents',
        'GET /api/company-documents',
        'GET /api/company-documents/:id/download',
      ]),
    );
  });
});
