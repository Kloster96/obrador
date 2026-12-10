/**
 * Calendar-date helpers. Dates travel as `YYYY-MM-DD` strings (no time, no zone): they compare
 * correctly as text and never shift with the server's zone.
 */

/**
 * Today's date in an IANA time zone (the organization's `timezone`), as YYYY-MM-DD. "Today" is a
 * local notion: at 23:30 in Buenos Aires it is already tomorrow in UTC. Throws RangeError for an
 * unknown zone.
 */
export function todayInTimeZone(timeZone: string, now: Date): string {
  // formatToParts gives each field on its own, so the result never depends on how a locale
  // happens to order or punctuate a date (ICU data can change between runtimes).
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const part = (type: 'year' | 'month' | 'day') => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** Adds (or subtracts) whole calendar days to a YYYY-MM-DD date. */
export function addDays(date: string, days: number): string {
  const result = new Date(`${date}T00:00:00.000Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

/** Offset (local minus UTC, in ms) of an IANA zone at an instant, to the second. */
function zoneOffsetMs(timeZone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const n = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value);
  const localAsUtc = Date.UTC(
    n('year'),
    n('month') - 1,
    n('day'),
    n('hour'),
    n('minute'),
    n('second'),
  );
  return localAsUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * The first instant whose local date is `date` in the zone: 00:00:00.000 local, or the moment the
 * clocks jump forward when daylight saving starts at midnight and 00:00 does not exist.
 */
function startOfDayInTimeZone(date: string, timeZone: string): Date {
  const utcMidnight = Date.parse(`${date}T00:00:00.000Z`);
  // The offset depends on the instant, so refine twice: the guess may sit on the other side of a
  // daylight-saving change.
  const first = utcMidnight - zoneOffsetMs(timeZone, new Date(utcMidnight));
  const second = utcMidnight - zoneOffsetMs(timeZone, new Date(first));
  // Each candidate is local midnight under one of the two offsets around the change. The passes
  // disagree whenever a change falls between them, which is not only a gap at midnight: clocks
  // going back east of UTC (Sydney, Auckland in April) or jumping forward before midnight (Nuuk
  // in March) do it too. Keep `second` if it lands on `date`, else `first`. When midnight
  // exists, `second` is it (`first` can be an hour late, already 01:00). When it falls in a gap
  // (Santiago in September, Havana in March, Cairo in April), `second` is 23:00 of the day
  // before, and `first` is the jump itself, where the day starts.
  return new Date(todayInTimeZone(timeZone, new Date(second)) === date ? second : first);
}

/**
 * The last millisecond of a calendar date in an IANA time zone (23:59:59.999 local): the end of
 * "the day D" for the organization. Computed as one millisecond before the start of the next
 * day, so 23- and 25-hour days (daylight saving) come out right. Uses Intl only.
 */
export function endOfDayInTimeZone(date: string, timeZone: string): Date {
  return new Date(startOfDayInTimeZone(addDays(date, 1), timeZone).getTime() - 1);
}
