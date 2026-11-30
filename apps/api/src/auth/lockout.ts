export const MAX_FAILED_ATTEMPTS = 5;
export const LOCKOUT_MINUTES = 15;

export const isLocked = (lockedUntil: Date | null, now: Date): boolean =>
  lockedUntil !== null && lockedUntil.getTime() > now.getTime();

export interface FailureState {
  failedAttempts: number;
  lockedUntil: Date | null;
}

/**
 * State to persist after a failed login, given the number of the attempt that failed. Attempts
 * are numbered when they are RESERVED, before the password check (atomic conditional increment
 * in login-throttle.ts), so parallel guesses can neither skip the threshold nor get more than 5
 * password checks. The failure of the 5th attempt locks the key for 15 minutes and restarts the
 * counter, so the user gets a fresh set of attempts when the lock expires. Success deletes it.
 */
export function evaluateFailure(attemptsAfterFailure: number, now: Date): FailureState {
  if (attemptsAfterFailure < MAX_FAILED_ATTEMPTS) {
    return { failedAttempts: attemptsAfterFailure, lockedUntil: null };
  }
  return {
    failedAttempts: 0,
    lockedUntil: new Date(now.getTime() + LOCKOUT_MINUTES * 60_000),
  };
}
