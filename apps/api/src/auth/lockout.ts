export const MAX_FAILED_ATTEMPTS = 5;
export const LOCKOUT_MINUTES = 15;

export const isLocked = (lockedUntil: Date | null, now: Date): boolean =>
  lockedUntil !== null && lockedUntil.getTime() > now.getTime();

export interface FailureState {
  failedLoginAttempts: number;
  lockedUntil: Date | null;
}

/**
 * State to persist after a failed login, given the counter ALREADY incremented for this failure
 * (the database does the increment atomically so parallel guesses cannot skip the threshold).
 * On the 5th consecutive failure the account locks for 15 minutes and the counter restarts, so
 * the user gets a fresh set of attempts when the lock expires. A successful login resets it to 0.
 */
export function evaluateFailure(attemptsAfterFailure: number, now: Date): FailureState {
  if (attemptsAfterFailure < MAX_FAILED_ATTEMPTS) {
    return { failedLoginAttempts: attemptsAfterFailure, lockedUntil: null };
  }
  return {
    failedLoginAttempts: 0,
    lockedUntil: new Date(now.getTime() + LOCKOUT_MINUTES * 60_000),
  };
}
