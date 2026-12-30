import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  calendarDayCandidate,
  calendarDayIndex,
  calendarDaysBetween,
  isCalendarDayStartInDay,
} from './device-calendar-day';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('calendarDayIndex', () => {
  it('counts calendar dates, not elapsed hours', () => {
    // 47 h 52 m apart, but two calendar dates apart: a rolling window says one.
    expect(
      calendarDaysBetween(
        new Date('2026-11-08T21:00:00.000Z'),
        new Date('2026-11-10T20:52:00.000Z'),
        'UTC'
      )
    ).toBe(2);
    // 30 minutes apart across local midnight: one date apart.
    expect(
      calendarDaysBetween(
        new Date('2026-11-09T23:40:00.000Z'),
        new Date('2026-11-10T00:10:00.000Z'),
        'UTC'
      )
    ).toBe(1);
  });

  it('reads the same instant as different dates in two zones', () => {
    // Sunday 21:00 UTC is Monday 11:00 in Kiritimati (UTC+14).
    const instant = new Date('2026-11-08T21:00:00.000Z');
    expect(calendarDayIndex(instant, 'Pacific/Kiritimati') - calendarDayIndex(instant, 'UTC')).toBe(
      1
    );
  });

  it('counts a day that gains or loses an hour as one day', () => {
    // 2027-03-14 in New York is 23 hours long; its two midnights are one day apart.
    expect(
      calendarDaysBetween(
        new Date('2027-03-14T05:00:00.000Z'),
        new Date('2027-03-15T04:00:00.000Z'),
        'America/New_York'
      )
    ).toBe(1);
    // 2027-11-07 in New York is 25 hours long; its two midnights are one day apart.
    expect(
      calendarDaysBetween(
        new Date('2027-11-07T04:00:00.000Z'),
        new Date('2027-11-08T05:00:00.000Z'),
        'America/New_York'
      )
    ).toBe(1);
  });

  it('reports no day for an invalid date instead of throwing', () => {
    expect(Number.isNaN(calendarDayIndex(new Date('not a date'), 'UTC'))).toBe(true);
  });

  it('is negative when the later date comes first', () => {
    expect(
      calendarDaysBetween(
        new Date('2026-11-10T08:00:00.000Z'),
        new Date('2026-11-08T09:00:00.000Z'),
        'UTC'
      )
    ).toBe(-2);
  });

  it('reuses a computed day index for a repeated timestamp', () => {
    const partsSpy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    const instant = new Date('2032-02-03T12:00:00.000Z');
    expect(calendarDayIndex(instant, 'UTC')).toBe(calendarDayIndex(instant, 'UTC'));
    expect(partsSpy).toHaveBeenCalledTimes(1);
  });

  it('reads the date parts in one pass without scanning the parts array', () => {
    const original = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, 'formatToParts')
      ?.value as Intl.DateTimeFormat['formatToParts'];
    const partsSpy = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'formatToParts')
      .mockImplementation(function namedFormatToParts(
        this: Intl.DateTimeFormat,
        ...args: Parameters<Intl.DateTimeFormat['formatToParts']>
      ) {
        const parts = original.call(this, args[0]);
        Object.defineProperty(parts, 'find', {
          value: () => {
            throw new Error('unexpected part scan');
          },
        });
        return parts;
      });
    try {
      expect(calendarDayIndex(new Date('2033-05-06T12:00:00.000Z'), 'Asia/Tokyo')).toBe(
        Math.floor(Date.UTC(2033, 4, 6) / (24 * 60 * 60 * 1000))
      );
    } finally {
      partsSpy.mockRestore();
    }
  });

  it('clears the cache when the active time zone changes', () => {
    const partsSpy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    const instant = new Date('2032-02-04T12:00:00.000Z');
    calendarDayIndex(instant, 'UTC');
    calendarDayIndex(instant, 'America/New_York');
    calendarDayIndex(instant, 'UTC');
    expect(partsSpy).toHaveBeenCalledTimes(3);
  });

  it('expires a cached day index after the cache TTL', () => {
    vi.useFakeTimers({ now: Date.UTC(2032, 1, 5, 12), toNotFake: ['Intl'] });
    const partsSpy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    const instant = new Date('2032-02-05T12:00:00.000Z');
    calendarDayIndex(instant, 'UTC');
    calendarDayIndex(instant, 'UTC');
    expect(partsSpy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(6 * 60 * 1000);
    calendarDayIndex(instant, 'UTC');
    expect(partsSpy).toHaveBeenCalledTimes(2);
  });

  it('evicts the oldest day index when the cache is full', () => {
    const partsSpy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    const start = Date.UTC(2033, 0, 1);
    const first = new Date(start);
    calendarDayIndex(first, 'UTC');
    for (let offset = 1; offset <= 300; offset += 1) {
      calendarDayIndex(new Date(start + offset * 24 * 60 * 60 * 1000), 'UTC');
    }
    calendarDayIndex(first, 'UTC');
    expect(partsSpy).toHaveBeenCalledTimes(302);
  });
});

describe('calendarDayCandidate', () => {
  it('resolves the day and a verified start in a half-hour zone', () => {
    const instant = new Date('2036-06-15T12:00:00.000Z');
    const candidate = calendarDayCandidate(instant, 'Asia/Kolkata');
    expect(candidate).toBeDefined();
    expect(candidate?.index).toBe(calendarDayIndex(instant, 'Asia/Kolkata'));
    // Local midnight in UTC+05:30 is 18:30 UTC on the previous UTC date.
    expect(candidate?.startMs).toBe(Date.UTC(2036, 5, 14, 18, 30));
    expect(candidate && isCalendarDayStartInDay(candidate, 'Asia/Kolkata')).toBe(true);
  });

  it('verifies a guard that lands after midnight on a fall-back day', () => {
    const instant = new Date('2027-11-07T16:00:00.000Z');
    const candidate = calendarDayCandidate(instant, 'America/New_York');
    expect(candidate).toBeDefined();
    expect(candidate?.index).toBe(calendarDayIndex(instant, 'America/New_York'));
    expect(candidate && isCalendarDayStartInDay(candidate, 'America/New_York')).toBe(true);
  });

  it('rejects a guard that belongs to the previous local day across a midnight transition', () => {
    const instant = new Date('2018-11-04T15:00:00.000Z');
    const candidate = calendarDayCandidate(instant, 'America/Sao_Paulo');
    expect(candidate).toBeDefined();
    expect(candidate?.index).toBe(calendarDayIndex(instant, 'America/Sao_Paulo'));
    expect(candidate && isCalendarDayStartInDay(candidate, 'America/Sao_Paulo')).toBe(false);
  });

  it('returns no candidate for an unreadable date', () => {
    expect(calendarDayCandidate(new Date('not a date'), 'UTC')).toBeUndefined();
  });
});
