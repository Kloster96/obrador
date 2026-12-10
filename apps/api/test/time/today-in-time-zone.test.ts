import { describe, expect, it } from 'vitest';
import { addDays, todayInTimeZone } from '../../src/time/today-in-time-zone.js';

describe('todayInTimeZone', () => {
  it('uses the organization time zone, not UTC, near midnight', () => {
    // 02:30 UTC of the 10th is still the 9th, 23:30, in Buenos Aires (UTC-3).
    const now = new Date('2026-12-10T02:30:00Z');
    expect(todayInTimeZone('America/Argentina/Buenos_Aires', now)).toBe('2026-12-09');
    expect(todayInTimeZone('UTC', now)).toBe('2026-12-10');
  });

  it('moves ahead of UTC for zones east of Greenwich', () => {
    // 23:30 UTC of the 9th is already the 10th in Madrid (UTC+1 in winter).
    const now = new Date('2026-12-09T23:30:00Z');
    expect(todayInTimeZone('Europe/Madrid', now)).toBe('2026-12-10');
    expect(todayInTimeZone('America/Argentina/Buenos_Aires', now)).toBe('2026-12-09');
  });

  it('returns a zero-padded YYYY-MM-DD', () => {
    expect(todayInTimeZone('UTC', new Date('2026-01-05T12:00:00Z'))).toBe('2026-01-05');
  });
});

describe('addDays', () => {
  it('adds days across month and year boundaries', () => {
    expect(addDays('2026-12-10', 365)).toBe('2027-12-10');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
  });
});
