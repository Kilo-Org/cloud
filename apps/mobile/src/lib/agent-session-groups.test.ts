/* eslint-disable max-lines -- staged grouping cases share fixtures with the public grouping contract */
import { describe, expect, it } from 'vitest';

import { calendarDayIndex } from '@/lib/device-calendar-day';
import {
  countExpiredWeekdaySessions,
  groupAgentSessionsByDate,
  groupIndexedAgentSessionsByDate,
  indexAgentSessionsInTimeZone,
  prepareAgentSessionsForGrouping,
} from './agent-session-groups';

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

describe('staged grouping helpers', () => {
  it('counts finite rows older than the weekday window at forward and backward clocks', () => {
    const now = new Date('2024-06-10T12:00:00.000Z');
    const boundary = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const older = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000 - 1).toISOString();
    const input: FakeSession[] = [
      { session_id: 'boundary', created_at: boundary, updated_at: boundary },
      { session_id: 'older', created_at: older, updated_at: older },
      { session_id: 'broken', created_at: 'nope', updated_at: 'nope' },
    ];
    const indexed = indexAgentSessionsInTimeZone(
      prepareAgentSessionsForGrouping(input, 'updated_at'),
      'UTC'
    );

    expect(countExpiredWeekdaySessions(indexed, now.getTime())).toBe(1);
    expect(countExpiredWeekdaySessions(indexed, now.getTime() + 2000)).toBe(2);
    expect(countExpiredWeekdaySessions(indexed, now.getTime() - 2000)).toBe(0);
  });

  it('re-buckets indexed rows with the new calendar day and cutoff without re-indexing', () => {
    const now = new Date('2024-06-10T23:59:30.000Z');
    const late = new Date('2024-06-10T23:30:00.000Z').toISOString();
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000 + 30_000).toISOString();
    const input: FakeSession[] = [
      { session_id: 'late', created_at: late, updated_at: late },
      { session_id: 'weekAgo', created_at: weekAgo, updated_at: weekAgo },
    ];
    const indexed = indexAgentSessionsInTimeZone(
      prepareAgentSessionsForGrouping(input, 'updated_at'),
      'UTC'
    );

    const before = groupIndexedAgentSessionsByDate(indexed, {
      todayIndex: calendarDayIndex(now, 'UTC'),
      expiredWeekdayCount: countExpiredWeekdaySessions(indexed, now.getTime()),
      timeZone: 'UTC',
      language: 'en',
    });
    expect(before.map(group => group.label)).toEqual(['Today', 'Tuesday']);

    const tomorrow = new Date(now.getTime() + 60_000);
    const after = groupIndexedAgentSessionsByDate(indexed, {
      todayIndex: calendarDayIndex(tomorrow, 'UTC'),
      expiredWeekdayCount: countExpiredWeekdaySessions(indexed, tomorrow.getTime()),
      timeZone: 'UTC',
      language: 'en',
    });
    expect(after.map(group => group.label)).toEqual(['Yesterday', 'Older']);
    expect(after.flatMap(group => group.sessions.map(session => session.session_id))).toEqual([
      'late',
      'weekAgo',
    ]);
  });

  it('formats weekday headings in the supplied language', () => {
    const stamp = '2024-06-08T12:00:00.000Z';
    const indexed = indexAgentSessionsInTimeZone(
      prepareAgentSessionsForGrouping(
        [{ session_id: 'weekend', created_at: stamp, updated_at: stamp }],
        'updated_at'
      ),
      'UTC'
    );
    const baseOptions = {
      todayIndex: calendarDayIndex(new Date('2024-06-10T12:00:00.000Z'), 'UTC'),
      expiredWeekdayCount: 0,
      timeZone: 'UTC',
    };

    expect(
      groupIndexedAgentSessionsByDate(indexed, { ...baseOptions, language: 'en' })[0]?.label
    ).toBe('Saturday');
    expect(
      groupIndexedAgentSessionsByDate(indexed, { ...baseOptions, language: 'de' })[0]?.label
    ).toBe('Samstag');
  });
});
