import { createHmac } from 'node:crypto';
import type { PrismaClient } from '../db/client.js';
import { evaluateFailure, isLocked } from './lockout.js';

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

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

export function throttleKey(secret: string, email: string): string {
  return createHmac('sha256', secret).update(normalizeEmail(email)).digest('hex');
}

export interface FailureResult {
  /** True when THIS failure locked the key. */
  locked: boolean;
  lockedUntil: Date | null;
}

export interface LoginThrottle {
  isLocked(email: string): Promise<boolean>;
  registerFailure(email: string): Promise<FailureResult>;
  /** Success, password change/reset and admin unlock all end here: the row is deleted. */
  clear(email: string): Promise<void>;
}

export function createLoginThrottle(deps: {
  prisma: PrismaClient;
  secret: string;
  now?: () => Date;
}): LoginThrottle {
  const { prisma, secret } = deps;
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
    async isLocked(email) {
      const row = await prisma.loginThrottle.findUnique({
        where: { keyHash: throttleKey(secret, email) },
      });
      return isLocked(row?.lockedUntil ?? null, now());
    },

    async registerFailure(email) {
      const keyHash = throttleKey(secret, email);
      // Atomic increment: parallel guesses cannot skip the threshold.
      const row = await prisma.loginThrottle.upsert({
        where: { keyHash },
        create: { keyHash, failedAttempts: 1 },
        update: { failedAttempts: { increment: 1 } },
      });
      const state = evaluateFailure(row.failedAttempts, now());
      if (state.lockedUntil) {
        await prisma.loginThrottle.update({ where: { keyHash }, data: state });
      }
      await cleanupStale();
      return { locked: state.lockedUntil !== null, lockedUntil: state.lockedUntil };
    },

    async clear(email) {
      await prisma.loginThrottle.deleteMany({ where: { keyHash: throttleKey(secret, email) } });
    },
  };
}
