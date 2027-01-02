import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  calendarDayCandidate,
  calendarDayIndex,
  calendarDaysBetween,
  calendarDayStartMs,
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

describe('calendarDayStartMs', () => {
  it('finds local midnight in the requested zone', () => {
    const instant = new Date('2026-11-10T20:52:00.000Z');
    expect(calendarDayStartMs(instant, 'UTC')).toBe(Date.parse('2026-11-10T00:00:00.000Z'));
    expect(calendarDayStartMs(instant, 'Pacific/Kiritimati')).toBe(
      Date.parse('2026-11-10T10:00:00.000Z')
    );
  });

  it('reads midnight across a daylight-saving transition', () => {
    // New York springs forward on 2027-03-14; that local midnight is EST.
    expect(calendarDayStartMs(new Date('2027-03-14T15:00:00.000Z'), 'America/New_York')).toBe(
      Date.parse('2027-03-14T05:00:00.000Z')
    );
  });

  it('resolves a midnight that a daylight-saving transition skips or repeats', () => {
    const zone = 'America/Havana';
    // Havana springs forward from 00:00 to 01:00 on 2026-03-08, so that local
    // day starts at 01:00 CDT (05:00Z), not 23:00 the previous day (04:00Z).
    expect(calendarDayStartMs(new Date('2026-03-08T16:00:00.000Z'), zone)).toBe(
      Date.parse('2026-03-08T05:00:00.000Z')
    );
    // The skipped midnight must not make the new day's bounds overlap the
    // previous day's late evening.
    expect(calendarDayStartMs(new Date('2026-03-08T04:00:00.000Z'), zone)).toBe(
      Date.parse('2026-03-07T05:00:00.000Z')
    );
    // Havana falls back from 01:00 to 00:00 on 2026-11-01, repeating local
    // midnight; the day starts at the earlier 00:00 CDT (04:00Z).
    expect(calendarDayStartMs(new Date('2026-11-01T16:00:00.000Z'), zone)).toBe(
      Date.parse('2026-11-01T04:00:00.000Z')
    );
  });

  it('reports no start for an invalid date', () => {
    expect(Number.isNaN(calendarDayStartMs(new Date('not a date'), 'UTC'))).toBe(true);
  });

  it('reads time parts in one pass without scanning the parts array', () => {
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
      expect(calendarDayStartMs(new Date('2034-06-07T12:00:00.000Z'), 'Asia/Tokyo')).toBe(
        Date.parse('2034-06-06T15:00:00.000Z')
      );
    } finally {
      partsSpy.mockRestore();
    }
  });

  it('reuses the cached day bounds across ticks and local days without formatting again', () => {
    const zone = 'Europe/Paris';
    const firstDayNow = Date.parse('2026-11-10T12:00:00.000Z');
    const secondDayNow = Date.parse('2026-11-11T12:00:00.000Z');
    const firstDayStart = calendarDayStartMs(new Date(firstDayNow), zone);
    const secondDayStart = calendarDayStartMs(new Date(secondDayNow), zone);
    const formatToParts = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');

    // Sectioned rows in the 24h-30d window span multiple local dates in the
    // same zone. Every ticker tick calls getSnapshot, which asks for each
    // row's day start again; alternating between cached dates must still be a
    // timestamp comparison only.
    for (let tick = 1; tick <= 5; tick += 1) {
      expect(calendarDayStartMs(new Date(firstDayNow + tick * 10_000), zone)).toBe(firstDayStart);
      expect(calendarDayStartMs(new Date(secondDayNow + tick * 10_000), zone)).toBe(secondDayStart);
    }
    expect(formatToParts).not.toHaveBeenCalled();
  });

  it('rolls to the next local midnight across a daylight-saving transition', () => {
    // New York falls back on 2026-11-01; the following local midnight is EST.
    const zone = 'America/New_York';
    const lateOnFirstDay = new Date('2026-11-02T04:30:00.000Z');
    expect(calendarDayStartMs(lateOnFirstDay, zone)).toBe(Date.parse('2026-11-01T04:00:00.000Z'));
    const afterMidnight = new Date('2026-11-02T05:30:00.000Z');
    expect(calendarDayStartMs(afterMidnight, zone)).toBe(Date.parse('2026-11-02T05:00:00.000Z'));
  });
});
