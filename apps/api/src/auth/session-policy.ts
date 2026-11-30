import type { Role } from '@obrador/shared';

/** Sliding lifetime of a refresh token: renewed on every rotation. */
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A just-rotated refresh token is accepted ONCE more within this window (multi-tab or concurrent
 * refresh). It is a safety net, not the design: the frontend must refresh one request at a time.
 */
export const REFRESH_GRACE_SECONDS = 30;

/**
 * ADMIN and HSE work on PCs that may be shared: their sessions die after 8 h without a refresh.
 * SUPERVISOR and VIEWER (phone in the field) only have the 30-day token lifetime.
 * The "last use" of a session is the moment its current refresh token was issued.
 */
export const IDLE_LIMIT_MS = 8 * 60 * 60 * 1000;
const IDLE_LIMITED_ROLES: readonly Role[] = ['ADMIN', 'HSE'];

export function isIdleExpired(role: Role, lastUsedAt: Date, now: Date): boolean {
  return IDLE_LIMITED_ROLES.includes(role) && now.getTime() - lastUsedAt.getTime() > IDLE_LIMIT_MS;
}

/**
 * Prisma `where` fragment for refresh tokens that can still refresh: not revoked, not expired
 * and, for ADMIN/HSE, used within the idle limit (the same rule as isIdleExpired).
 */
export function liveTokenWhere(role: Role, now: Date) {
  return {
    revokedAt: null,
    expiresAt: { gt: now },
    ...(IDLE_LIMITED_ROLES.includes(role)
      ? { lastUsedAt: { gte: new Date(now.getTime() - IDLE_LIMIT_MS) } }
      : {}),
  };
}
