import { describe, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  planRollupSegments,
  rollupReadCoverage,
  scopeConditions,
  scopeIdsToResolve,
  splitAtBuiltEnd,
  type NumericIds,
  type RollupSegment,
} from '@/lib/usage-analytics/query';
import { USAGE_HOURLY_START } from '@/lib/usage-hourly-rollup';
import { UsageAnalyticsFiltersSchema } from '@/routers/usage-analytics-schemas';

const HOUR_MS = 60 * 60 * 1000;
const NOW_MS = Date.parse('2026-12-15T12:30:00.000Z');

describe('rollupReadCoverage', () => {
  const built = { startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-12-15T09:00:00.000Z' };

  test('reads the hours after the built ones live, through the current hour', () => {
    expect(rollupReadCoverage(built, NOW_MS)).toEqual({
      coverage: { startDate: built.startDate, endDate: '2026-12-15T13:00:00.000Z' },
      builtEnd: built.endDate,
    });
  });

  test('reads every hour from the rollup start live when nothing is built', () => {
    expect(rollupReadCoverage(null, NOW_MS)).toEqual({
      coverage: { startDate: USAGE_HOURLY_START, endDate: '2026-12-15T13:00:00.000Z' },
      builtEnd: USAGE_HOURLY_START,
    });
  });

  test('caps the hours read live', () => {
    expect(rollupReadCoverage(built, NOW_MS, { maxLiveMs: 8 * HOUR_MS }).coverage.endDate).toBe(
      '2026-12-15T13:00:00.000Z'
    );
    expect(rollupReadCoverage(built, NOW_MS, { maxLiveMs: 2 * HOUR_MS }).coverage.endDate).toBe(
      '2026-12-15T11:00:00.000Z'
    );
    expect(rollupReadCoverage(null, NOW_MS, { maxLiveMs: 2 * HOUR_MS }).coverage).toEqual({
      startDate: USAGE_HOURLY_START,
      endDate: '2025-04-01T02:00:00.000Z',
    });
  });

  test('never ends before the built hours', () => {
    const ahead = { ...built, endDate: '2026-12-15T14:00:00.000Z' };

    expect(rollupReadCoverage(ahead, NOW_MS).coverage.endDate).toBe(ahead.endDate);
  });
});

describe('splitAtBuiltEnd', () => {
  const builtEnd = '2026-12-15T09:00:00.000Z';

  test('splits a window that spans the built end', () => {
    expect(
      splitAtBuiltEnd(
        { start: '2026-12-15T06:30:00.000Z', end: '2026-12-15T12:30:00.000Z' },
        builtEnd
      )
    ).toEqual({
      built: { start: '2026-12-15T06:30:00.000Z', end: builtEnd },
      unbuilt: { start: builtEnd, end: '2026-12-15T12:30:00.000Z' },
    });
  });

  test('keeps a window on one side whole', () => {
    const before = { start: '2026-12-15T01:00:00.000Z', end: builtEnd };
    const after = { start: '2026-12-15T10:15:00.000Z', end: '2026-12-15T11:45:00.000Z' };

    expect(splitAtBuiltEnd(before, builtEnd)).toEqual({ built: before, unbuilt: null });
    expect(splitAtBuiltEnd(after, builtEnd)).toEqual({ built: null, unbuilt: after });
  });
});

function hourly(start: string, end: string): RollupSegment {
  return { table: 'usage_hourly', start, end };
}

function daily(start: string, end: string): RollupSegment {
  return { table: 'usage_daily', start, end };
}

describe('planRollupSegments', () => {
  test('reads the whole window from usage_hourly when no day is built', () => {
    const window = { start: '2026-11-10T00:00:00.000Z', end: '2026-11-13T00:00:00.000Z' };

    expect(planRollupSegments(window, new Set())).toEqual([hourly(window.start, window.end)]);
  });

  test('reads a window of built days from usage_daily only', () => {
    const window = { start: '2026-11-10T00:00:00.000Z', end: '2026-11-12T00:00:00.000Z' };

    expect(planRollupSegments(window, new Set(['2026-11-10', '2026-11-11']))).toEqual([
      daily(window.start, window.end),
    ]);
  });

  test('reads a partial first day and an unbuilt newest day from usage_hourly', () => {
    const window = { start: '2026-11-10T06:00:00.000Z', end: '2026-11-14T12:00:00.000Z' };
    const days = new Set(['2026-11-11', '2026-11-12', '2026-11-13']);

    expect(planRollupSegments(window, days)).toEqual([
      hourly('2026-11-10T06:00:00.000Z', '2026-11-11T00:00:00.000Z'),
      daily('2026-11-11T00:00:00.000Z', '2026-11-14T00:00:00.000Z'),
      hourly('2026-11-14T00:00:00.000Z', '2026-11-14T12:00:00.000Z'),
    ]);
  });

  test('reads an unbuilt day inside a run of built days from usage_hourly', () => {
    const window = { start: '2026-11-10T00:00:00.000Z', end: '2026-11-15T00:00:00.000Z' };
    const days = new Set(['2026-11-10', '2026-11-11', '2026-11-13', '2026-11-14']);

    expect(planRollupSegments(window, days)).toEqual([
      daily('2026-11-10T00:00:00.000Z', '2026-11-12T00:00:00.000Z'),
      hourly('2026-11-12T00:00:00.000Z', '2026-11-13T00:00:00.000Z'),
      daily('2026-11-13T00:00:00.000Z', '2026-11-15T00:00:00.000Z'),
    ]);
  });

  test('alternates between tables for every other built day', () => {
    const window = { start: '2026-11-10T00:00:00.000Z', end: '2026-11-15T00:00:00.000Z' };
    const days = new Set(['2026-11-11', '2026-11-13']);

    expect(planRollupSegments(window, days)).toEqual([
      hourly('2026-11-10T00:00:00.000Z', '2026-11-11T00:00:00.000Z'),
      daily('2026-11-11T00:00:00.000Z', '2026-11-12T00:00:00.000Z'),
      hourly('2026-11-12T00:00:00.000Z', '2026-11-13T00:00:00.000Z'),
      daily('2026-11-13T00:00:00.000Z', '2026-11-14T00:00:00.000Z'),
      hourly('2026-11-14T00:00:00.000Z', '2026-11-15T00:00:00.000Z'),
    ]);
  });

  test('merges adjacent built days into one segment', () => {
    const window = { start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z' };
    const days = new Set(
      Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)
    );

    expect(planRollupSegments(window, days)).toEqual([daily(window.start, window.end)]);
  });

  test('ignores a built day the window only partly covers', () => {
    const window = { start: '2026-11-10T06:00:00.000Z', end: '2026-11-12T18:00:00.000Z' };
    const days = new Set(['2026-11-10', '2026-11-11', '2026-11-12']);

    expect(planRollupSegments(window, days)).toEqual([
      hourly('2026-11-10T06:00:00.000Z', '2026-11-11T00:00:00.000Z'),
      daily('2026-11-11T00:00:00.000Z', '2026-11-12T00:00:00.000Z'),
      hourly('2026-11-12T00:00:00.000Z', '2026-11-12T18:00:00.000Z'),
    ]);
  });

  test('ignores built days outside the window', () => {
    const window = { start: '2026-11-10T00:00:00.000Z', end: '2026-11-11T00:00:00.000Z' };
    const days = new Set(['2026-11-09', '2026-11-11']);

    expect(planRollupSegments(window, days)).toEqual([hourly(window.start, window.end)]);
  });

  test('reads a window inside one day from usage_hourly even when the day is built', () => {
    const window = { start: '2026-11-10T03:00:00.000Z', end: '2026-11-10T09:00:00.000Z' };

    expect(planRollupSegments(window, new Set(['2026-11-10']))).toEqual([
      hourly(window.start, window.end),
    ]);
  });

  test('has no segment for an empty window', () => {
    const window = { start: '2026-11-10T00:00:00.000Z', end: '2026-11-10T00:00:00.000Z' };

    expect(planRollupSegments(window, new Set(['2026-11-10']))).toEqual([]);
  });
});

describe('scopeConditions include-orgs', () => {
  const dialect = new PgDialect();
  const ids: NumericIds = {
    users: new Map([['user-1', 7]]),
    organizations: new Map([
      ['org-a', 11],
      ['org-b', 12],
    ]),
  };
  const filters = UsageAnalyticsFiltersSchema.parse({
    startDate: '2026-11-10T00:00:00.000Z',
    endDate: '2026-11-11T00:00:00.000Z',
    granularity: 'day',
    personalScope: 'include-orgs',
  });

  function scopeSql(includeOrganizationIds?: readonly string[]) {
    const conditions = scopeConditions(filters, 'user-1', ids, includeOrganizationIds);
    if (!conditions) throw new Error('Expected scope conditions');
    return dialect.sqlToQuery(sql.join(conditions, sql` AND `));
  }

  test('resolves and filters the included organizations', () => {
    expect(scopeIdsToResolve(filters, 'user-1', ['org-a', 'org-a'])).toEqual({
      userIds: ['user-1'],
      organizationIds: ['org-a'],
    });

    const query = scopeSql(['org-a']);
    expect(query.sql).toContain('u.organization_numeric_id IS NULL');
    expect(query.sql).toContain('u.organization_numeric_id = ANY');
    expect(query.params).toContainEqual([11]);
  });

  test('fails closed to personal usage when the included organizations are empty or unknown', () => {
    for (const includeOrganizationIds of [undefined, [], ['unknown-org']] as const) {
      const query = scopeSql(includeOrganizationIds);
      expect(query.sql).toContain('u.organization_numeric_id IS NULL');
      expect(query.sql).not.toContain('u.organization_numeric_id = ANY');
    }
  });
});
