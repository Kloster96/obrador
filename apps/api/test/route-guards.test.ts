import type { Express } from 'express';
import { describe, expect, it } from 'vitest';
import { guardKindOf } from '../src/auth/guards.js';
import { buildTestApp } from './support/api.js';

/**
 * Routes that may be reached without a session. Everything else MUST be behind
 * requireAuth followed by requirePermission(action). Adding a path here is a security decision.
 */
const PUBLIC_ROUTES = new Set([
  '/health',
  '/api/auth/login',
  '/api/auth/refresh', // cookie-authenticated, CSRF-guarded
  '/api/auth/logout', // cookie-authenticated, CSRF-guarded
  // public by design: protected by single-use tokens + rate limit
  '/api/auth/forgot-password',
  '/api/auth/reset-password',
  '/api/auth/accept-invite',
]);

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
    const unguarded = routes
      .filter((r) => !PUBLIC_ROUTES.has(r.path))
      .filter((r) => {
        const kinds = r.handlers.map(guardKindOf).filter(Boolean);
        const auth = kinds.indexOf('auth');
        const permission = kinds.indexOf('permission');
        return !(auth !== -1 && permission !== -1 && auth < permission);
      })
      .map((r) => `${r.method} ${r.path}`);

    expect(unguarded).toEqual([]);
  });

  it('has no stale entries in the public allowlist', () => {
    const existing = new Set(routes.map((r) => r.path));
    const stale = [...PUBLIC_ROUTES].filter((p) => !existing.has(p));
    expect(stale).toEqual([]);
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
      ]),
    );
  });
});
