import { afterEach, describe, expect, it, vi } from 'vitest';

import { calendarDayIndex, calendarDaysBetween, calendarDayStartMs } from './device-calendar-day';

afterEach(() => {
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
