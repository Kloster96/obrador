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
