import { describe, expect, it } from 'vitest';
import { IDLE_LIMIT_MS, isIdleExpired } from '../../src/auth/session-policy.js';

const NOW = new Date('2026-11-29T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);

describe('idle session rule', () => {
  it('expires ADMIN and HSE after 8 hours without use', () => {
    for (const role of ['ADMIN', 'HSE'] as const) {
      expect(isIdleExpired(role, ago(IDLE_LIMIT_MS + 1), NOW)).toBe(true);
      expect(isIdleExpired(role, ago(IDLE_LIMIT_MS), NOW)).toBe(false);
      expect(isIdleExpired(role, ago(60_000), NOW)).toBe(false);
    }
  });

  it('never applies the idle rule to SUPERVISOR and VIEWER', () => {
    for (const role of ['SUPERVISOR', 'VIEWER'] as const) {
      expect(isIdleExpired(role, ago(29 * 24 * 60 * 60 * 1000), NOW)).toBe(false);
    }
  });
});
