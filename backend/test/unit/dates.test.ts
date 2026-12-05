import { describe, expect, it } from 'vitest';
import {
  addDays,
  addMonths,
  endDateFromTerm,
  noticeDeadline,
  termInMonths,
  todayInTimezone,
} from '../../src/lib/dates.js';

describe('addMonths', () => {
  it('keeps the day of the month', () => {
    expect(addMonths('2026-09-15', 1)).toBe('2026-10-15');
    expect(addMonths('2026-09-15', -9)).toBe('2025-12-15');
    expect(addMonths('2026-01-31', 12)).toBe('2027-01-31');
  });

  it('uses the last day of the month when the day does not exist', () => {
    expect(addMonths('2026-08-31', -6)).toBe('2026-02-28');
    expect(addMonths('2028-08-31', -6)).toBe('2028-02-29'); // leap year
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2026-03-31', 1)).toBe('2026-04-30');
    expect(addMonths('2024-02-29', 12)).toBe('2025-02-28');
  });

  it('crosses year boundaries both ways', () => {
    expect(addMonths('2026-11-30', 3)).toBe('2027-02-28');
    expect(addMonths('2026-02-15', -14)).toBe('2024-12-15');
  });
});

describe('endDateFromTerm', () => {
  it('is start + term − 1 day', () => {
    expect(endDateFromTerm('2026-09-01', 24)).toBe('2028-08-31');
    expect(endDateFromTerm('2027-01-15', 18)).toBe('2028-07-14');
    expect(endDateFromTerm('2026-01-31', 1)).toBe('2026-02-27');
  });
});

describe('termInMonths', () => {
  it('counts whole months from start to the day after the end', () => {
    expect(termInMonths('2026-09-01', '2027-08-31')).toBe(12);
    expect(termInMonths('2026-09-01', '2028-08-31')).toBe(24);
    expect(termInMonths('2026-09-01', '2027-08-30')).toBe(11);
    expect(termInMonths('2026-09-01', '2026-09-30')).toBe(1);
    expect(termInMonths('2026-09-01', '2026-09-29')).toBe(0);
    expect(termInMonths('2027-01-15', '2028-07-14')).toBe(18);
  });

  it('round-trips with endDateFromTerm', () => {
    for (const start of ['2026-01-31', '2026-02-28', '2028-02-29', '2026-07-15', '2026-12-31']) {
      for (const term of [1, 6, 11, 12, 18, 24, 36, 60]) {
        expect(termInMonths(start, endDateFromTerm(start, term))).toBe(term);
      }
    }
  });
});

describe('noticeDeadline', () => {
  it('is the end date minus the notice period', () => {
    expect(noticeDeadline('2027-08-31', 3)).toBe('2027-05-31');
    expect(noticeDeadline('2027-08-31', 6)).toBe('2027-02-28');
    expect(noticeDeadline('2028-08-31', 6)).toBe('2028-02-29');
    expect(noticeDeadline('2027-06-30', 0)).toBe('2027-06-30');
  });
});

describe('todayInTimezone', () => {
  it('uses the calendar date in the given timezone', () => {
    const instant = new Date('2026-12-31T14:30:00Z');
    expect(todayInTimezone('Australia/Sydney', instant)).toBe('2027-01-01');
    expect(todayInTimezone('Europe/London', instant)).toBe('2026-12-31');
    expect(todayInTimezone('America/Los_Angeles', instant)).toBe('2026-12-31');
  });
});

describe('addDays', () => {
  it('handles month and leap-year boundaries', () => {
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2027-02-28', 1)).toBe('2027-03-01');
    expect(addDays('2027-01-01', -1)).toBe('2026-12-31');
  });
});
