import { afterEach, describe, expect, it, vi } from 'vitest';
import { addDays, endOfDayInTimeZone, todayInTimeZone } from '../../src/time/today-in-time-zone.js';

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

  afterEach(() => vi.restoreAllMocks());

  it('builds the date from its parts, not from how a locale happens to format it', () => {
    // If a runtime ever formatted en-CA differently (ICU data changes), the result must not move.
    // `format` is a getter on the prototype; typed loosely so the spy can replace it.
    const prototype = Intl.DateTimeFormat.prototype as unknown as Record<'format', unknown>;
    vi.spyOn(prototype, 'format', 'get').mockReturnValue(() => '12/09/2026');
    expect(
      todayInTimeZone('America/Argentina/Buenos_Aires', new Date('2026-12-10T02:30:00Z')),
    ).toBe('2026-12-09');
  });
});

describe('addDays', () => {
  it('adds days across month and year boundaries', () => {
    expect(addDays('2026-12-10', 365)).toBe('2027-12-10');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
  });
});

describe('endOfDayInTimeZone', () => {
  const BA = 'America/Argentina/Buenos_Aires';

  it('is the last millisecond of the local day, Buenos Aires (UTC-3)', () => {
    expect(endOfDayInTimeZone('2026-12-09', BA).toISOString()).toBe('2026-12-10T02:59:59.999Z');
  });

  it('is the last millisecond of the local day east of Greenwich (Tokyo, UTC+9)', () => {
    expect(endOfDayInTimeZone('2026-12-09', 'Asia/Tokyo').toISOString()).toBe(
      '2026-12-09T14:59:59.999Z',
    );
  });

  it('follows daylight saving time (Madrid: +1 in winter, +2 in summer)', () => {
    expect(endOfDayInTimeZone('2026-12-09', 'Europe/Madrid').toISOString()).toBe(
      '2026-12-09T22:59:59.999Z',
    );
    expect(endOfDayInTimeZone('2026-07-09', 'Europe/Madrid').toISOString()).toBe(
      '2026-07-09T21:59:59.999Z',
    );
    // The day the clocks go back (Oct 25 2026, 25 hours long) and forward (Mar 29 2026, 23 hours).
    expect(endOfDayInTimeZone('2026-10-25', 'Europe/Madrid').toISOString()).toBe(
      '2026-10-25T22:59:59.999Z',
    );
    expect(endOfDayInTimeZone('2026-03-29', 'Europe/Madrid').toISOString()).toBe(
      '2026-03-29T21:59:59.999Z',
    );
  });

  it('handles zones where daylight saving starts at local midnight (00:00 does not exist)', () => {
    // Santiago: Sep 6 2026 00:00 (-04) jumps to 01:00 (-03), so the 6th starts at 04:00Z.
    expect(endOfDayInTimeZone('2026-09-05', 'America/Santiago').toISOString()).toBe(
      '2026-09-06T03:59:59.999Z',
    );
    // Havana: Mar 8 2026 00:00 (-05) jumps to 01:00 (-04), so the 8th starts at 05:00Z.
    expect(endOfDayInTimeZone('2026-03-07', 'America/Havana').toISOString()).toBe(
      '2026-03-08T04:59:59.999Z',
    );
  });

  it('round-trips: the instant is on the date, one millisecond later is the next day', () => {
    const cases: Array<[string, string[]]> = [
      ...[BA, 'Asia/Tokyo', 'Europe/Madrid', 'UTC', 'Asia/Kolkata'].map(
        (zone): [string, string[]] => [zone, ['2026-01-01', '2026-02-28', '2026-12-31']],
      ),
      ['Europe/Madrid', ['2026-03-28', '2026-03-29', '2026-10-24', '2026-10-25']],
      ['America/Santiago', ['2026-09-05', '2026-09-06', '2026-04-04', '2026-04-05']],
      ['America/Havana', ['2026-03-07', '2026-03-08', '2026-10-31', '2026-11-01']],
      // East of Greenwich, daylight saving also starts at local midnight (last Friday of April).
      ['Africa/Cairo', ['2026-04-23', '2026-04-24']],
    ];
    for (const [zone, dates] of cases) {
      for (const date of dates) {
        const end = endOfDayInTimeZone(date, zone);
        expect(todayInTimeZone(zone, end), `${zone} ${date}`).toBe(date);
        expect(todayInTimeZone(zone, new Date(end.getTime() + 1)), `${zone} ${date}`).toBe(
          addDays(date, 1),
        );
      }
    }
  });
});
