import type { PrismaClient } from '../db/client.js';

/**
 * Opportunistic purge of refresh-token rows (one row is written per rotation, ~96 per day per
 * active session, so the table would otherwise grow forever).
 *
 * A run selects at most PURGE_BATCH_SIZE matching ids (served by the `expiresAt` and `revokedAt`
 * indexes), deletes those rows by id and, while the batch came back full, goes on with the next
 * one, up to MAX_BATCHES_PER_RUN batches (so a run deletes at most 20,000 rows). It runs at most
 * once an hour per process and never twice in parallel, started (not awaited) after a successful
 * refresh: no scheduler until Phase 6. A backlog beyond one run's cap drains over the next runs.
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
/** Maximum rows selected and deleted per batch. */
export const PURGE_BATCH_SIZE = 1000;
/** Maximum full batches in one run: bounds how long a run keeps the database busy. */
export const MAX_BATCHES_PER_RUN = 20;
const CLEANUP_EVERY_MS = 60 * 60 * 1000;

export interface RefreshTokenCleanup {
  /**
   * Purges batches (up to MAX_BATCHES_PER_RUN) when at least an hour passed since the last run of this process and no run
   * is in progress; otherwise no-op. May reject: callers that do not await it must catch.
   */
  runIfDue(): Promise<void>;
}

export function createRefreshTokenCleanup(deps: {
  prisma: PrismaClient;
  now?: () => Date;
  batchSize?: number;
  maxBatchesPerRun?: number;
}): RefreshTokenCleanup {
  const now = deps.now ?? (() => new Date());
  const batchSize = deps.batchSize ?? PURGE_BATCH_SIZE;
  const maxBatches = deps.maxBatchesPerRun ?? MAX_BATCHES_PER_RUN;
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
        for (let done = 0; done < maxBatches; done += 1) {
          const batch = await deps.prisma.refreshToken.findMany({
            where: purgeable,
            select: { id: true },
            take: batchSize,
          });
          if (batch.length === 0) return;
          await deps.prisma.refreshToken.deleteMany({
            where: { id: { in: batch.map((row) => row.id) }, ...purgeable },
          });
          if (batch.length < batchSize) return; // nothing left behind this batch
        }
      } finally {
        running = false;
      }
    },
  };
}
