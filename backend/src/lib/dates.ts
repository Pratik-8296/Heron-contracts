/**
 * Calendar-date arithmetic. Contract dates are plain calendar dates ("YYYY-MM-DD"),
 * never moments in time, so nothing here touches timezones or Date objects in
 * local time. Everything works on {y, m, d} integers.
 */

export type IsoDate = string; // YYYY-MM-DD

interface Ymd {
  y: number;
  m: number; // 1-12
  d: number;
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

export function daysInMonth(y: number, m: number): number {
  return [31, isLeapYear(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!;
}

export function isValidIsoDate(s: unknown): s is IsoDate {
  if (typeof s !== 'string') return false;
  const match = ISO_RE.exec(s);
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);
}

function parse(s: IsoDate): Ymd {
  if (!isValidIsoDate(s)) throw new Error(`Invalid calendar date: ${s}`);
  const [y, m, d] = s.split('-').map(Number) as [number, number, number];
  return { y, m, d };
}

function format({ y, m, d }: Ymd): IsoDate {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function toIsoDate(y: number, m: number, d: number): IsoDate {
  return format({ y, m, d });
}

/**
 * Adds (or subtracts) whole months, keeping the day of the month. If that day
 * does not exist in the resulting month, the last day of that month is used:
 * 2026-08-31 minus 6 months is 2026-02-28 (2028-02-29 in a leap year).
 */
export function addMonths(date: IsoDate, months: number): IsoDate {
  const { y, m, d } = parse(date);
  const zeroBased = y * 12 + (m - 1) + months;
  const ny = Math.floor(zeroBased / 12);
  const nm = (zeroBased % 12) + 1;
  return format({ y: ny, m: nm, d: Math.min(d, daysInMonth(ny, nm)) });
}

/** Days since 1970-01-01 for a calendar date (proleptic Gregorian, no timezone). */
export function toDayNumber(date: IsoDate): number {
  const { y, m, d } = parse(date);
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

export function fromDayNumber(n: number): IsoDate {
  const dt = new Date(n * 86_400_000);
  return format({ y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() });
}

export function addDays(date: IsoDate, days: number): IsoDate {
  return fromDayNumber(toDayNumber(date) + days);
}

export function compareDates(a: IsoDate, b: IsoDate): number {
  // ISO calendar dates sort lexicographically.
  return a < b ? -1 : a > b ? 1 : 0;
}

export function daysBetween(from: IsoDate, to: IsoDate): number {
  return toDayNumber(to) - toDayNumber(from);
}

/** A term of N months starting on `start` ends the day before start + N months. */
export function endDateFromTerm(start: IsoDate, termMonths: number): IsoDate {
  return addDays(addMonths(start, termMonths), -1);
}

/**
 * Whole months from the start date to the day after the end date:
 * 2026-09-01 → 2027-08-31 is 12 months; 2026-09-01 → 2026-09-30 is 0 months.
 */
export function termInMonths(start: IsoDate, end: IsoDate): number {
  const after = addDays(end, 1);
  const s = parse(start);
  const e = parse(after);
  let months = (e.y - s.y) * 12 + (e.m - s.m);
  // Step back while start + months overshoots the day after the end date.
  while (months > 0 && compareDates(addMonths(start, months), after) > 0) months--;
  while (compareDates(addMonths(start, months + 1), after) <= 0) months++;
  return Math.max(0, months);
}

/** The notice deadline is the end date minus the notice period. */
export function noticeDeadline(end: IsoDate, noticeMonths: number): IsoDate {
  return addMonths(end, -noticeMonths);
}

/** Today's calendar date in an IANA timezone, at the given instant. */
export function todayInTimezone(timeZone: string, at: Date = new Date()): IsoDate {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** First day of the month containing `date`. */
export function startOfMonth(date: IsoDate): IsoDate {
  const { y, m } = parse(date);
  return format({ y, m, d: 1 });
}
