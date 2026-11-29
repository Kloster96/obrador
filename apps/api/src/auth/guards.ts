import type { RequestHandler } from 'express';
import type { AuthUser, Permission, Role } from '@obrador/shared';
import { hasPermission } from '@obrador/shared';
import type { ScopedPrisma } from '../db/scoped-prisma.js';
import { AppError, forbidden, unauthenticated } from '../http/errors.js';
import { verifyAccessToken } from './jwt.js';

export interface AuthContext {
  user: AuthUser;
  /** Session id (refresh token family) the access token belongs to. */
  sessionId: string;
}

declare module 'express-serve-static-core' {
  interface Request {
    /** Set by requireAuth. Use requireAuthContext(req) in handlers. */
    auth?: AuthContext;
    /** Organization-scoped Prisma client, set by requireAuth. The ONLY db handle business code gets. */
    db?: ScopedPrisma;
  }
}

/** Marks middleware so the route-enumeration test can verify every route is guarded. */
type GuardKind = 'auth' | 'permission';
const guardKinds = new WeakMap<object, GuardKind>();
export const guardKindOf = (handler: unknown): GuardKind | undefined =>
  typeof handler === 'function' ? guardKinds.get(handler) : undefined;

function mark<T extends RequestHandler>(handler: T, kind: GuardKind): T {
  guardKinds.set(handler, kind);
  return handler;
}

export interface AuthGuardDeps {
  jwtAccessSecret: string;
  scopeFor: (organizationId: string) => ScopedPrisma;
}

const bearerToken = (header: string | undefined): string | undefined => {
  const match = header ? /^Bearer ([A-Za-z0-9._-]+)$/.exec(header) : null;
  return match?.[1];
};

/**
 * Authenticates the request from `Authorization: Bearer <access token>`.
 * Verifies the JWT (HS256 pinned), loads the user from the database through the client scoped to
 * the token's organization (a user that does not belong to it is "not found"), rejects
 * deactivated users and builds the request context (req.auth, req.db).
 * The role comes from the database, not the token, so role changes apply immediately.
 * Known trade-off: an access token stays valid until it expires (15 min) after logout or a
 * session revocation; user deactivation takes effect on the next request.
 */
export function createRequireAuth({ jwtAccessSecret, scopeFor }: AuthGuardDeps): RequestHandler {
  return mark(async (req, _res, next) => {
    const token = bearerToken(req.header('authorization'));
    if (!token) throw unauthenticated();

    let claims;
    try {
      claims = verifyAccessToken(token, jwtAccessSecret);
    } catch {
      throw new AppError(401, 'UNAUTHENTICATED', 'Tu sesión expiró. Iniciá sesión de nuevo.');
    }

    const db = scopeFor(claims.org);
    const user = await db.user.findUnique({ where: { id: claims.sub } });
    if (!user || !user.isActive) {
      throw new AppError(401, 'UNAUTHENTICATED', 'Tu sesión expiró. Iniciá sesión de nuevo.');
    }

    req.db = db;
    req.auth = {
      sessionId: claims.sid,
      user: {
        id: user.id,
        organizationId: user.organizationId,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role as Role,
      },
    };
    next();
  }, 'auth');
}

/** Allows the request only when the authenticated role has the action in the permission matrix. */
export function requirePermission(permission: Permission): RequestHandler {
  return mark((req, _res, next) => {
    if (!req.auth) throw unauthenticated();
    if (!hasPermission(req.auth.user.role, permission)) throw forbidden();
    next();
  }, 'permission');
}

/** Typed accessor for handlers behind requireAuth. */
export function requireAuthContext(req: { auth?: AuthContext; db?: ScopedPrisma }): {
  auth: AuthContext;
  db: ScopedPrisma;
} {
  if (!req.auth || !req.db) throw unauthenticated();
  return { auth: req.auth, db: req.db };
}
