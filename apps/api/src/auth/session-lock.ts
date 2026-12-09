import type { ScopedPrisma } from '../db/scoped-prisma.js';
import { AppError } from '../http/errors.js';

/**
 * Per-user serialization of refresh rotation and session revocation.
 *
 * Rotation claims the old token and inserts its successor; every revocation is an
 * `updateMany where revokedAt is null` over a family or a user. Without serialization a revocation
 * that commits between the claim and the insert misses the successor, which is then born live.
 * A transaction alone does not fix it: under READ COMMITTED the revocation cannot see the
 * uncommitted successor. So both sides first WRITE the user's row inside an interactive
 * transaction of the scoped client: Postgres row lock, the second caller waits until the first
 * commits and then sees its committed state.
 *
 *  - Revocation after rotation: sees and revokes the committed successor.
 *  - Rotation after revocation: re-reads its token under the lock and finds it revoked.
 *
 * Login issues its new family under the same lock and re-reads the user there (still active, same
 * password hash as at the unlocked argon2 verify), so a password change/reset or a deactivation
 * that committed during the verify is not followed by a live family.
 *
 * The lock write touches `User.updatedAt` (one extra write per rotation, revocation or login). Keep the work short: no password hashing, no email,
 * no audit writes while the lock is held (use `defer`; deferred jobs are best-effort, see below).
 *
 * The scoped client keeps its organization filter inside the transaction (tested), so another
 * organization's user id locks nothing. This is the only interactive transaction allowed on the
 * scoped client (test/auth/session-serialization.test.ts).
 */

type TransactionFn = Extract<
  Parameters<ScopedPrisma['$transaction']>[0],
  (...args: never[]) => unknown
>;
/** The scoped client inside the locked transaction. */
export type SessionTx = Parameters<TransactionFn>[0];

/** Queues work (audit writes) to run after the transaction commits. */
export type Defer = (work: () => Promise<unknown>) => void;

/** Receives the error of a deferred job that failed after the commit (log it, never rethrow). */
export type DeferredErrorHandler = (error: unknown) => void;

/**
 * Runs `work` while holding the row lock of `userId` (scoped to `db`'s organization).
 * An `AppError` thrown by `work` does NOT roll back what it already wrote (same semantics as the
 * unlocked code: e.g. reuse detection revokes the family and then answers 401); it is rethrown
 * after the commit. Any other error rolls back.
 *
 * Deferred jobs are best-effort: they run after the commit, one by one; a failing job goes to
 * `onDeferredError` and the remaining jobs still run. They can never change the outcome of the
 * committed work (its value or its AppError), e.g. a failing audit write after a committed grace
 * claim must not turn the 200 into a 500 (the client's retry would then look like reuse).
 */
export async function withSessionLock<T>(
  db: ScopedPrisma,
  userId: string,
  work: (tx: SessionTx, defer: Defer) => Promise<T>,
  at: Date = new Date(),
  onDeferredError: DeferredErrorHandler = () => undefined,
): Promise<T> {
  const deferred: Array<() => Promise<unknown>> = [];
  const outcome = await db.$transaction(async (tx): Promise<{ value: T } | { error: AppError }> => {
    await tx.user.updateMany({ where: { id: userId }, data: { updatedAt: at } });
    try {
      return { value: await work(tx, (job) => deferred.push(job)) };
    } catch (error) {
      if (error instanceof AppError) return { error };
      throw error;
    }
  });
  for (const job of deferred) {
    try {
      await job();
    } catch (error) {
      try {
        onDeferredError(error);
      } catch {
        // A broken handler must not change the outcome either.
      }
    }
  }
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}
