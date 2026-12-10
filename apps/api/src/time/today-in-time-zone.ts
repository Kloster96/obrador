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
  // The en-CA locale formats dates as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** Adds (or subtracts) whole calendar days to a YYYY-MM-DD date. */
export function addDays(date: string, days: number): string {
  const result = new Date(`${date}T00:00:00.000Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}
