import type { PrismaClient } from '../db/client.js';

/**
 * Opportunistic purge of refresh-token rows (one row is written per rotation, ~96 per day per
 * active session, so the table would otherwise grow forever).
 *
 * Each run selects at most PURGE_BATCH_SIZE matching ids (served by the `expiresAt` and
 * `revokedAt` indexes) and deletes those rows by id. It runs at most once an hour per process and
 * never twice in parallel, started (not awaited) after a successful refresh: no scheduler until
 * Phase 6. A large backlog is therefore drained batch by batch over several hours.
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
/** Maximum rows deleted per run. */
export const PURGE_BATCH_SIZE = 1000;
const CLEANUP_EVERY_MS = 60 * 60 * 1000;

export interface RefreshTokenCleanup {
  /**
   * Purges one batch when at least an hour passed since the last run of this process and no run
   * is in progress; otherwise no-op. May reject: callers that do not await it must catch.
   */
  runIfDue(): Promise<void>;
}

export function createRefreshTokenCleanup(deps: {
  prisma: PrismaClient;
  now?: () => Date;
  batchSize?: number;
}): RefreshTokenCleanup {
  const now = deps.now ?? (() => new Date());
  const batchSize = deps.batchSize ?? PURGE_BATCH_SIZE;
  let lastRun = 0;
  let running = false;

  return {
    async runIfDue() {
      const at = now().getTime();
      if (running || at - lastRun < CLEANUP_EVERY_MS) return;
      // Set before the statements: a failing purge is retried next hour, not on every request.
      lastRun = at;
      running = true;
      try {
        const purgeable = {
          OR: [
            { revokedAt: { lt: new Date(at - REVOKED_RETENTION_MS) } },
            { expiresAt: { lt: new Date(at - EXPIRED_RETENTION_MS) } },
          ],
        };
        const batch = await deps.prisma.refreshToken.findMany({
          where: purgeable,
          select: { id: true },
          take: batchSize,
        });
        if (batch.length === 0) return;
        await deps.prisma.refreshToken.deleteMany({
          where: { id: { in: batch.map((row) => row.id) }, ...purgeable },
        });
      } finally {
        running = false;
      }
    },
  };
}
