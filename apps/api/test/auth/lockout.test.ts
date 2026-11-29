import { describe, expect, it } from 'vitest';
import {
  LOCKOUT_MINUTES,
  MAX_FAILED_ATTEMPTS,
  evaluateFailure,
  isLocked,
} from '../../src/auth/lockout.js';

const NOW = new Date('2026-11-29T12:00:00.000Z');

describe('lockout rules', () => {
  it('is locked only while lockedUntil is in the future', () => {
    expect(isLocked(null, NOW)).toBe(false);
    expect(isLocked(new Date(NOW.getTime() - 1), NOW)).toBe(false);
    expect(isLocked(new Date(NOW.getTime()), NOW)).toBe(false);
    expect(isLocked(new Date(NOW.getTime() + 1), NOW)).toBe(true);
  });

  it('keeps counting below the threshold without locking', () => {
    for (let attempts = 1; attempts < MAX_FAILED_ATTEMPTS; attempts++) {
      expect(evaluateFailure(attempts, NOW)).toEqual({
        failedLoginAttempts: attempts,
        lockedUntil: null,
      });
    }
  });

  it('locks for 15 minutes on the 5th consecutive failure and restarts the counter', () => {
    expect(MAX_FAILED_ATTEMPTS).toBe(5);
    expect(LOCKOUT_MINUTES).toBe(15);
    expect(evaluateFailure(5, NOW)).toEqual({
      failedLoginAttempts: 0,
      lockedUntil: new Date('2026-11-29T12:15:00.000Z'),
    });
  });
});
