/* oxlint-disable max-lines -- grouping stages, boundary transitions, and work-count invariants share one suite */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  computeInWindowDayIndices,
  countAgentSessionsInWeekdayWindow,
  groupAgentSessionsByDate,
  groupPreparedAgentSessionsByDate,
  prepareAgentSessionsForDateGrouping,
} from './agent-session-groups';
import { calendarDayIndex } from './device-calendar-day';

type FakeSession = {
  session_id: string;
  created_at: string;
  updated_at: string;
};

const NOW = new Date('2024-06-10T12:00:00.000Z');

function iso(daysAgo: number, hour = 12): string {
  const d = new Date(NOW);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  d.setUTCHours(hour, 0, 0, 0);
  return d.toISOString();
}

describe('groupAgentSessionsByDate', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('does not mutate the input array', () => {
    const input: FakeSession[] = [
      { session_id: 'b', created_at: iso(5), updated_at: iso(0) },
      { session_id: 'a', created_at: iso(0), updated_at: iso(5) },
    ];
    const original = [...input];
    groupAgentSessionsByDate(input, 'updated_at', { now: NOW, timeZone: 'UTC' });
    expect(input).toEqual(original);
  });

  it('sorts by updated_at descending by default (matches legacy behavior)', () => {
    const input: FakeSession[] = [
      { session_id: 'old', created_at: iso(20), updated_at: iso(20) },
      { session_id: 'fresh', created_at: iso(2), updated_at: iso(0) },
      { session_id: 'mid', created_at: iso(10), updated_at: iso(5) },
    ];
    const groups = groupAgentSessionsByDate(input, 'updated_at', { now: NOW, timeZone: 'UTC' });
    const flat = groups.flatMap(g => g.sessions);
    expect(flat.map(s => s.session_id)).toEqual(['fresh', 'mid', 'old']);
  });

  it('sorts by created_at descending when requested', () => {
    const input: FakeSession[] = [
      { session_id: 'old', created_at: iso(20), updated_at: iso(0) },
      { session_id: 'fresh', created_at: iso(2), updated_at: iso(20) },
      { session_id: 'mid', created_at: iso(10), updated_at: iso(5) },
    ];
    const groups = groupAgentSessionsByDate(input, 'created_at', { now: NOW, timeZone: 'UTC' });
    const flat = groups.flatMap(g => g.sessions);
    expect(flat.map(s => s.session_id)).toEqual(['fresh', 'mid', 'old']);
  });

  it('buckets sessions into Today / Yesterday / weekday / Older', () => {
    const input: FakeSession[] = [
      { session_id: 'today', created_at: iso(0, 8), updated_at: iso(0, 8) },
      { session_id: 'yesterday', created_at: iso(1, 8), updated_at: iso(1, 8) },
      { session_id: 'this-week', created_at: iso(3, 8), updated_at: iso(3, 8) },
      { session_id: 'ancient', created_at: iso(30, 8), updated_at: iso(30, 8) },
    ];
    const groups = groupAgentSessionsByDate(input, 'updated_at', { now: NOW, timeZone: 'UTC' });
    const labels = groups.map(g => g.label);
    expect(labels).toContain('Today');
    expect(labels).toContain('Yesterday');
    expect(labels).toContain('Older');
    // The 3-days-ago bucket label is the weekday of that date in en-US.
    const weekday = new Intl.DateTimeFormat('en-US', {
      weekday: 'long',
      timeZone: 'UTC',
    }).format(new Date(iso(3, 8)));
    expect(labels).toContain(weekday);
  });

  it('places Today before Yesterday before weekday before Older', () => {
    const input: FakeSession[] = [
      { session_id: 'ancient', created_at: iso(30), updated_at: iso(30) },
      { session_id: 'this-week', created_at: iso(3), updated_at: iso(3) },
      { session_id: 'yesterday', created_at: iso(1), updated_at: iso(1) },
      { session_id: 'today', created_at: iso(0), updated_at: iso(0) },
    ];
    const groups = groupAgentSessionsByDate(input, 'updated_at', { now: NOW, timeZone: 'UTC' });
    expect(groups.map(g => g.label)).toEqual(['Today', 'Yesterday', expect.any(String), 'Older']);
  });

  it('places a stale created_at in Older under created_at sort even though updated_at is today', () => {
    const input: FakeSession[] = [
      { session_id: 'ancient-created', created_at: iso(60), updated_at: iso(0) },
    ];
    const groups = groupAgentSessionsByDate(input, 'created_at', { now: NOW, timeZone: 'UTC' });
    expect(groups.map(g => g.label)).toEqual(['Older']);
  });

  it('keeps a weekday bucket in selected-timestamp descending order when multiple sessions land on the same day', () => {
    // 4 days ago = the only day-of-week in this test that lands in the weekday
    // bucket (not Today, not Yesterday, not Older). All three sessions share
    // that day but with different hours.
    const input: FakeSession[] = [
      { session_id: 'late', created_at: iso(4, 20), updated_at: iso(4, 20) },
      { session_id: 'early', created_at: iso(4, 8), updated_at: iso(4, 8) },
      { session_id: 'mid', created_at: iso(4, 14), updated_at: iso(4, 14) },
    ];
    const groups = groupAgentSessionsByDate(input, 'updated_at', { now: NOW, timeZone: 'UTC' });
    const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(
      new Date(iso(4))
    );
    const weekdayGroup = groups.find(g => g.label === weekday);
    expect(weekdayGroup?.sessions.map(s => s.session_id)).toEqual(['late', 'mid', 'early']);
  });

  it('keeps Older bucket in selected-timestamp descending order', () => {
    const input: FakeSession[] = [
      { session_id: '60d', created_at: iso(60), updated_at: iso(60) },
      { session_id: '20d', created_at: iso(20), updated_at: iso(20) },
      { session_id: '90d', created_at: iso(90), updated_at: iso(90) },
    ];
    const groups = groupAgentSessionsByDate(input, 'updated_at', { now: NOW, timeZone: 'UTC' });
    const older = groups.find(g => g.label === 'Older');
    expect(older?.sessions.map(s => s.session_id)).toEqual(['20d', '60d', '90d']);
  });

  it('reads each selected timestamp once per session, whatever the list size', () => {
    const rowCount = 40;
    let reads = 0;
    const input = Array.from({ length: rowCount }, (_, index) => {
      const stamp = iso(index % 20);
      return {
        session_id: `s-${index}`,
        created_at: stamp,
        get updated_at() {
          reads += 1;
          return stamp;
        },
      };
    });

    groupAgentSessionsByDate(input, 'updated_at', { now: NOW, timeZone: 'UTC' });

    expect(reads).toBe(rowCount);
  });

  it('does not format calendar days for rows older than the weekday window', () => {
    const recent = (hour: number): FakeSession => ({
      session_id: `recent-${hour}`,
      created_at: iso(3, hour),
      updated_at: iso(3, hour),
    });
    const oldRows = (count: number): FakeSession[] =>
      Array.from({ length: count }, (_, index) => ({
        session_id: `old-${index}`,
        created_at: iso(30 + index, 8),
        updated_at: iso(30 + index, 8),
      }));

    const formatToParts = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    groupAgentSessionsByDate([recent(8), ...oldRows(5)], 'updated_at', {
      now: new Date(NOW),
      timeZone: 'Australia/Sydney',
    });
    const fewer = formatToParts.mock.calls.length;

    formatToParts.mockClear();
    groupAgentSessionsByDate([recent(9), ...oldRows(50)], 'updated_at', {
      now: new Date(NOW.getTime() + 60_000),
      timeZone: 'Australia/Sydney',
    });
    const more = formatToParts.mock.calls.length;

    expect(fewer).toBeGreaterThan(0);
    expect(more).toBe(fewer);
  });

  it('sorts unreadable timestamps after finite ones and keeps them in Older', () => {
    const input: FakeSession[] = [
      { session_id: 'broken', created_at: 'nope', updated_at: 'nope' },
      { session_id: 'old', created_at: iso(30), updated_at: iso(30) },
      { session_id: 'today', created_at: iso(0), updated_at: iso(0) },
    ];
    const prepared = prepareAgentSessionsForDateGrouping(input, 'updated_at');
    expect(prepared.map(entry => entry.session.session_id)).toEqual(['today', 'old', 'broken']);

    const groups = groupAgentSessionsByDate(input, 'updated_at', { now: NOW, timeZone: 'UTC' });
    const older = groups.find(group => group.label === 'Older');
    expect(older?.sessions.map(session => session.session_id)).toEqual(['old', 'broken']);
  });

  it('finds the exact 7-day weekday window boundary without re-reading timestamps', () => {
    const boundary: FakeSession = {
      session_id: 'boundary',
      created_at: new Date(NOW.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString(),
      updated_at: new Date(NOW.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString(),
    };
    const older: FakeSession = {
      session_id: 'older',
      created_at: new Date(NOW.getTime() - 7 * 24 * 60 * 60 * 1000 - 1).toISOString(),
      updated_at: new Date(NOW.getTime() - 7 * 24 * 60 * 60 * 1000 - 1).toISOString(),
    };
    const prepared = prepareAgentSessionsForDateGrouping(
      [boundary, older, { session_id: 'broken', created_at: 'nope', updated_at: 'nope' }],
      'updated_at'
    );

    expect(countAgentSessionsInWeekdayWindow(prepared, NOW.getTime())).toBe(1);
    expect(countAgentSessionsInWeekdayWindow(prepared, NOW.getTime() + 1)).toBe(0);
    expect(countAgentSessionsInWeekdayWindow(prepared, NOW.getTime() - 1)).toBe(2);
  });

  it('computes calendar-day indices only for the in-window prefix', () => {
    const recent: FakeSession = {
      session_id: 'recent',
      created_at: iso(0, 7),
      updated_at: iso(0, 7),
    };
    const old: FakeSession = {
      session_id: 'old',
      created_at: iso(30, 8),
      updated_at: iso(30, 8),
    };
    const prepared = prepareAgentSessionsForDateGrouping([recent, old], 'updated_at');
    const count = countAgentSessionsInWeekdayWindow(prepared, NOW.getTime());

    const formatToParts = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    const indices = computeInWindowDayIndices(prepared, count, 'America/Chicago');

    expect(formatToParts).toHaveBeenCalledTimes(count);
    expect(indices).toHaveLength(count);

    const groups = groupPreparedAgentSessionsByDate(prepared, {
      todayIndex: calendarDayIndex(NOW, 'UTC'),
      inWindowCount: count,
      inWindowDayIndices: indices,
      timeZone: 'America/Chicago',
    });
    expect(groups.map(group => group.label)).toContain('Older');
    const today = groups.find(group => group.label === 'Today');
    expect(today?.sessions.map(session => session.session_id)).toEqual(['recent']);
  });

  it('attaches the shared current-day index to every date group', () => {
    const input: FakeSession[] = [
      { session_id: 'today', created_at: iso(0), updated_at: iso(0) },
      { session_id: 'yesterday', created_at: iso(1), updated_at: iso(1) },
      { session_id: 'week', created_at: iso(3), updated_at: iso(3) },
      { session_id: 'old', created_at: iso(30), updated_at: iso(30) },
    ];
    const groups = groupAgentSessionsByDate(input, 'updated_at', { now: NOW, timeZone: 'UTC' });
    const expected = calendarDayIndex(NOW, 'UTC');

    expect(groups.length).toBeGreaterThan(0);
    for (const group of groups) {
      expect(group.todayIndex).toBe(expected);
    }
  });

  it('formats calendar-day indices once per distinct day, not once per row', () => {
    const preparedForCount = (count: number) => {
      const base = Date.UTC(2035, 4, 12, 18, 0, 0);
      return prepareAgentSessionsForDateGrouping(
        Array.from({ length: count }, (_, index) => {
          const stamp = new Date(base - index * 60_000).toISOString();
          return { session_id: `s-${index}`, created_at: stamp, updated_at: stamp };
        }),
        'updated_at'
      );
    };

    const formatToParts = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    const five = preparedForCount(5);
    computeInWindowDayIndices(five, five.length, 'UTC');
    const fiveCalls = formatToParts.mock.calls.length;

    formatToParts.mockClear();
    const fifty = preparedForCount(50);
    computeInWindowDayIndices(fifty, fifty.length, 'UTC');
    const fiftyCalls = formatToParts.mock.calls.length;

    expect(fiveCalls).toBeGreaterThan(0);
    expect(fiftyCalls).toBe(fiveCalls);
    expect(fiftyCalls).toBeLessThanOrEqual(2);
  });

  it('formats a single-row day once', () => {
    const prepared = prepareAgentSessionsForDateGrouping(
      [
        {
          session_id: 'only',
          created_at: '2035-04-12T18:00:00.000Z',
          updated_at: '2035-04-12T18:00:00.000Z',
        },
      ],
      'updated_at'
    );
    const formatToParts = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    computeInWindowDayIndices(prepared, prepared.length, 'Asia/Kolkata');
    expect(formatToParts).toHaveBeenCalledTimes(1);
  });

  it('matches per-row calendar days across midnight, DST, half-hour zones, and bad dates', () => {
    const timestamps = [
      Date.UTC(2028, 0, 2, 9, 0),
      Date.UTC(2027, 2, 14, 6, 30),
      Date.UTC(2027, 2, 14, 7, 30),
      Date.UTC(2027, 2, 14, 5, 30),
      Date.UTC(2027, 2, 15, 0, 0),
      Date.UTC(2027, 2, 14, 23, 59),
      Date.UTC(2027, 10, 7, 5, 30),
      Date.UTC(2027, 10, 7, 6, 30),
      Date.UTC(2027, 10, 7, 4, 30),
      Date.UTC(2027, 2, 15, 18, 29),
      Date.UTC(2027, 2, 15, 18, 30),
      Date.UTC(2018, 10, 4, 15, 0),
      Date.UTC(2018, 10, 4, 16, 0),
      Date.UTC(2018, 10, 4, 14, 0),
      Number.NaN,
    ];
    const prepared = timestamps.map(ms => {
      const stamp = Number.isNaN(ms) ? 'nope' : new Date(ms).toISOString();
      return {
        session: { created_at: stamp, updated_at: stamp },
        ms,
      };
    });
    // eslint-disable-next-line unicorn/no-array-sort -- test-local list; ordering mirrors prepareAgentSessionsForDateGrouping
    prepared.sort((a, b) => {
      const aUnreadable = Number.isNaN(a.ms);
      const bUnreadable = Number.isNaN(b.ms);
      if (aUnreadable || bUnreadable) {
        if (aUnreadable && bUnreadable) {
          return 0;
        }
        return aUnreadable ? 1 : -1;
      }
      return b.ms - a.ms;
    });

    for (const timeZone of [
      'UTC',
      'America/New_York',
      'Asia/Kolkata',
      'America/Sao_Paulo',
      'Pacific/Kiritimati',
    ]) {
      const expected = prepared.map(entry => calendarDayIndex(new Date(entry.ms), timeZone));
      expect(computeInWindowDayIndices(prepared, prepared.length, timeZone)).toEqual(expected);
    }
  });

  it('formats each distinct weekday label once per grouping call', () => {
    const sameDay: FakeSession[] = [8, 12, 16, 20].map((hour, index) => ({
      session_id: `same-day-${index}`,
      created_at: iso(4, hour),
      updated_at: iso(4, hour),
    }));
    const otherDay: FakeSession = {
      session_id: 'other-day',
      created_at: iso(5, 8),
      updated_at: iso(5, 8),
    };

    // `format` is an accessor at runtime, but the TypeScript lib declares it as
    // a method, which Vitest's getter-spy overload rejects without a cast.
    const formatGetter = vi.spyOn(
      Intl.DateTimeFormat.prototype as unknown as { readonly format: unknown },
      'format',
      'get'
    );
    groupAgentSessionsByDate([...sameDay, otherDay], 'updated_at', {
      now: NOW,
      timeZone: 'UTC',
    });

    expect(formatGetter).toHaveBeenCalledTimes(2);
  });
});

/**
 * A section is a calendar day of the zone the device is in now, so the same
 * session must change section when the local day or the zone moves under a list
 * that stays open. `useAgentSessions` re-reads the grouping on the shared
 * relative-time clock; these cases pin the contract that re-read depends on.
 */
describe('groupAgentSessionsByDate across a day boundary and a zone move', () => {
  it('moves a session from Today to Yesterday when local midnight passes', () => {
    const input: FakeSession[] = [
      {
        session_id: 'late',
        created_at: '2024-06-10T23:30:00.000Z',
        updated_at: '2024-06-10T23:30:00.000Z',
      },
    ];

    expect(
      groupAgentSessionsByDate(input, 'updated_at', {
        now: new Date('2024-06-10T23:59:00.000Z'),
        timeZone: 'UTC',
      }).map(group => group.label)
    ).toEqual(['Today']);
    expect(
      groupAgentSessionsByDate(input, 'updated_at', {
        now: new Date('2024-06-11T00:01:00.000Z'),
        timeZone: 'UTC',
      }).map(group => group.label)
    ).toEqual(['Yesterday']);
  });

  it('moves a session from Yesterday to Today when the zone moves east', () => {
    // Two hours apart, on different UTC dates but the same local date at
    // UTC+14: the row changes section only because the zone moved.
    const input: FakeSession[] = [
      {
        session_id: 'late',
        created_at: '2024-06-09T23:00:00.000Z',
        updated_at: '2024-06-09T23:00:00.000Z',
      },
    ];
    const now = new Date('2024-06-10T01:00:00.000Z');

    expect(
      groupAgentSessionsByDate(input, 'updated_at', { now, timeZone: 'UTC' }).map(
        group => group.label
      )
    ).toEqual(['Yesterday']);
    expect(
      groupAgentSessionsByDate(input, 'updated_at', { now, timeZone: 'Pacific/Kiritimati' }).map(
        group => group.label
      )
    ).toEqual(['Today']);
  });

  it('does not claim an unreadable timestamp as today', () => {
    // A row whose timestamp does not parse has no calendar day, so it must not
    // land in a section that names one, and it must not break the grouping.
    const input: FakeSession[] = [
      {
        session_id: 'good',
        created_at: '2024-06-10T11:00:00.000Z',
        updated_at: '2024-06-10T11:00:00.000Z',
      },
      { session_id: 'broken', created_at: 'nope', updated_at: 'nope' },
    ];
    const groups = groupAgentSessionsByDate(input, 'updated_at', {
      now: new Date('2024-06-10T12:00:00.000Z'),
      timeZone: 'UTC',
    });
    const today = groups.find(group => group.label === 'Today');
    expect(today?.sessions.map(session => session.session_id)).toEqual(['good']);
    expect(groups.find(group => group.label === 'Yesterday')).toBeUndefined();
  });

  it('keeps a future-dated row out of Today under its own weekday', () => {
    // 2024-06-12 is Wednesday, two days after the clock: it is not today.
    const input: FakeSession[] = [
      {
        session_id: 'future',
        created_at: '2024-06-12T09:00:00.000Z',
        updated_at: '2024-06-12T09:00:00.000Z',
      },
    ];
    const groups = groupAgentSessionsByDate(input, 'updated_at', {
      now: new Date('2024-06-10T12:00:00.000Z'),
      timeZone: 'UTC',
    });
    expect(groups.map(group => group.label)).toEqual(['Wednesday']);
  });

  it('names the weekday the device zone shows', () => {
    // 2024-06-08T12:00Z is Saturday in UTC and Sunday in Kiritimati.
    const input: FakeSession[] = [
      {
        session_id: 'weekend',
        created_at: '2024-06-08T12:00:00.000Z',
        updated_at: '2024-06-08T12:00:00.000Z',
      },
    ];
    const now = new Date('2024-06-10T12:00:00.000Z');

    expect(
      groupAgentSessionsByDate(input, 'updated_at', { now, timeZone: 'UTC' }).map(g => g.label)
    ).toEqual(['Saturday']);
    expect(
      groupAgentSessionsByDate(input, 'updated_at', { now, timeZone: 'Pacific/Kiritimati' }).map(
        g => g.label
      )
    ).toEqual(['Sunday']);
  });
});
