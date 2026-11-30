import type { PrismaClient } from '../db/client.js';

/**
 * Opportunistic purge of refresh-token rows (one row is written per rotation, ~96 per day per
 * active session, so the table would otherwise grow forever).
 *
 * Same pattern as the login-throttle cleanup: one indexed-friendly `deleteMany`, at most once an
 * hour per process, piggybacked on a request (no scheduler until Phase 6).
 *
 * What is deleted, and why it is safe:
 *  - revoked more than 30 days ago: reuse detection and the 30 s grace only concern recently
 *    rotated tokens, and a token rotated that long ago expired anyway (30-day lifetime).
 *  - expired more than 1 day ago: it can never refresh again; the day of margin keeps recent
 *    expiries around for support/debugging.
 * A live row (not revoked, not expired) never matches either condition.
 *
 * Uses the UNSCOPED client (listed in test/unscoped-client-guard.test.ts): it is a maintenance
 * statement across every organization, with no business data involved.
 */

export const REVOKED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const EXPIRED_RETENTION_MS = 24 * 60 * 60 * 1000;
const CLEANUP_EVERY_MS = 60 * 60 * 1000;

export interface RefreshTokenCleanup {
  /** Purges when at least an hour passed since the last run of this process; otherwise no-op. */
  runIfDue(): Promise<void>;
}

export function createRefreshTokenCleanup(deps: {
  prisma: PrismaClient;
  now?: () => Date;
}): RefreshTokenCleanup {
  const now = deps.now ?? (() => new Date());
  let lastRun = 0;

  return {
    async runIfDue() {
      const at = now().getTime();
      if (at - lastRun < CLEANUP_EVERY_MS) return;
      // Set before the statement: a failing purge is retried next hour, not on every request.
      lastRun = at;
      await deps.prisma.refreshToken.deleteMany({
        where: {
          OR: [
            { revokedAt: { lt: new Date(at - REVOKED_RETENTION_MS) } },
            { expiresAt: { lt: new Date(at - EXPIRED_RETENTION_MS) } },
          ],
        },
      });
    },
  };
}
