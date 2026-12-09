import { createHmac } from 'node:crypto';
import type { PrismaClient } from '../db/client.js';
import { MAX_FAILED_ATTEMPTS, evaluateFailure, isLocked } from './lockout.js';

/**
 * Failed-login counter and lock, keyed by HMAC-SHA256(LOGIN_THROTTLE_SECRET, normalized email).
 *
 * Why not the User row: the counter must exist for emails that do NOT belong to any user, so that
 * a locked response never tells an attacker whether an account exists. Why an HMAC and not a
 * plain hash: the table never stores the email, and without the secret the keys cannot be
 * brute-forced from a list of known emails.
 *
 * This file uses the UNSCOPED client (listed in test/unscoped-client-guard.test.ts): the table
 * has no organization, by design.
 */

/** Unlocked rows not touched for this long are deleted (counts do not live forever). */
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const CLEANUP_EVERY_MS = 60 * 60 * 1000;
/** Same as the REQUEST_TIMEOUT_MS default; the real value is passed in by the composition root. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/**
 * A reserved slot whose row has not been touched for this many multiples of REQUEST_TIMEOUT_MS is
 * considered abandoned. This is a HEURISTIC, not a guarantee: it assumes an in-flight attempt does
 * not outlive the threshold, but the request timeout only sends a 503 and does not cancel the
 * handler. With a saturated argon2 threadpool or database an attempt can still be running after
 * the threshold; the counter then resets and up to 5 more attempts open before that attempt
 * registers its failure and the lock. 2x leaves a full timeout of margin for the normal case;
 * a smaller value would make that residual window easier to hit. Accepted on purpose: a real
 * deadline (AbortSignal, or discarding older attempts before verifying) is not worth its
 * complexity today (see docs/seguridad.md).
 */
export const STUCK_TIMEOUT_MULTIPLIER = 2;

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

export function throttleKey(secret: string, email: string): string {
  return createHmac('sha256', secret).update(normalizeEmail(email)).digest('hex');
}

export interface FailureResult {
  /** True when THIS failure locked the key. */
  locked: boolean;
  lockedUntil: Date | null;
}

export type Reservation = { allowed: true; attempt: number } | { allowed: false };

/**
 * Protocol of a login attempt: reserveAttempt() BEFORE checking the password; then either
 * registerFailure() with the reserved attempt number, or clearUnlessLocked() on success.
 */
export interface LoginThrottle {
  /**
   * Atomically takes one of the MAX_FAILED_ATTEMPTS slots of the key. Denied while the key is
   * locked AND while all slots are taken by attempts still in flight, so a burst of parallel
   * guesses gets at most 5 real password checks.
   */
  reserveAttempt(email: string): Promise<Reservation>;
  /** A reserved attempt failed; the one holding the last slot locks the key for 15 minutes. */
  registerFailure(email: string, attempt: number): Promise<FailureResult>;
  /**
   * Success path: deletes the row unless the key is locked (a concurrent failure may have locked
   * it while this attempt was being checked). Returns false when locked: no session may be issued.
   */
  clearUnlessLocked(email: string): Promise<boolean>;
  /** Password change/reset and admin unlock: the row is deleted unconditionally. */
  clear(email: string): Promise<void>;
}

export function createLoginThrottle(deps: {
  prisma: PrismaClient;
  secret: string;
  /** REQUEST_TIMEOUT_MS: the stuck-slot threshold is derived from it (a heuristic, see above). */
  requestTimeoutMs?: number;
  now?: () => Date;
}): LoginThrottle {
  const { prisma, secret } = deps;
  const stuckAfterMs =
    STUCK_TIMEOUT_MULTIPLIER * (deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  const now = deps.now ?? (() => new Date());
  let lastCleanup = 0;

  /** One cheap deleteMany (indexed on updatedAt), at most once an hour per process. */
  async function cleanupStale(): Promise<void> {
    const at = now().getTime();
    if (at - lastCleanup < CLEANUP_EVERY_MS) return;
    lastCleanup = at;
    await prisma.loginThrottle.deleteMany({
      where: {
        updatedAt: { lt: new Date(at - STALE_AFTER_MS) },
        OR: [{ lockedUntil: null }, { lockedUntil: { lt: new Date(at) } }],
      },
    });
  }

  return {
    async reserveAttempt(email) {
      const keyHash = throttleKey(secret, email);
      const at = now();
      // INSERT ... ON CONFLICT DO NOTHING: concurrent first attempts cannot collide.
      await prisma.loginThrottle.createMany({ data: [{ keyHash }], skipDuplicates: true });
      // An expired lock starts a fresh set of attempts. So do slots left taken by attempts that
      // never finished (e.g. a crash mid-request): a request is assumed not to outlive twice the
      // request timeout (heuristic, see STUCK_TIMEOUT_MULTIPLIER).
      await prisma.loginThrottle.updateMany({
        where: {
          keyHash,
          OR: [
            { lockedUntil: { lte: at } },
            {
              lockedUntil: null,
              failedAttempts: { gte: MAX_FAILED_ATTEMPTS },
              updatedAt: { lt: new Date(at.getTime() - stuckAfterMs) },
            },
          ],
        },
        data: { lockedUntil: null, failedAttempts: 0 },
      });
      // Conditional increment in ONE statement: PostgreSQL re-evaluates the WHERE after waiting
      // for a concurrent update of the row, so no more than MAX_FAILED_ATTEMPTS can succeed.
      const [row] = await prisma.loginThrottle.updateManyAndReturn({
        where: { keyHash, lockedUntil: null, failedAttempts: { lt: MAX_FAILED_ATTEMPTS } },
        data: { failedAttempts: { increment: 1 } },
      });
      return row ? { allowed: true, attempt: row.failedAttempts } : { allowed: false };
    },

    async registerFailure(email, attempt) {
      const keyHash = throttleKey(secret, email);
      // The attempt was already counted when it was reserved; only the last slot locks.
      const state = evaluateFailure(attempt, now());
      let locked = false;
      if (state.lockedUntil) {
        // No-op if a concurrent success already cleared the row.
        const result = await prisma.loginThrottle.updateMany({ where: { keyHash }, data: state });
        locked = result.count === 1;
      }
      await cleanupStale();
      return { locked, lockedUntil: locked ? state.lockedUntil : null };
    },

    async clearUnlessLocked(email) {
      const keyHash = throttleKey(secret, email);
      const at = now();
      const deleted = await prisma.loginThrottle.deleteMany({
        where: { keyHash, OR: [{ lockedUntil: null }, { lockedUntil: { lte: at } }] },
      });
      if (deleted.count > 0) return true;
      const row = await prisma.loginThrottle.findUnique({ where: { keyHash } });
      return !isLocked(row?.lockedUntil ?? null, at);
    },

    async clear(email) {
      await prisma.loginThrottle.deleteMany({ where: { keyHash: throttleKey(secret, email) } });
    },
  };
}
