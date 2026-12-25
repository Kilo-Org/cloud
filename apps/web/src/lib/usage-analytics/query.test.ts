import { describe, expect, test } from '@jest/globals';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  USAGE_ROLLUP_COLUMNS,
  USAGE_ROLLUP_LIVE_TEXT_COLUMNS,
  USAGE_SOURCE_COLUMNS,
} from '@kilocode/db';
import { PRODUCT_BOT_TYPES, productBotUserId } from '@kilocode/uts-contracts';
import {
  dashboardUsageSql,
  planRollupSegments,
  resolveBotNumericIds,
  rollupReadCoverage,
  scopeConditions,
  splitAtBuiltEnd,
  usageSourceSql,
  type NumericIds,
  type RollupSegment,
  type UsageRows,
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

const ORG_A = '00000000-0000-4000-8000-000000000001';
const ORG_B = '00000000-0000-4000-8000-000000000002';

function filtersOf(overrides: Record<string, unknown> = {}) {
  return UsageAnalyticsFiltersSchema.parse({
    startDate: '2026-11-10T00:00:00.000Z',
    endDate: '2026-11-11T00:00:00.000Z',
    granularity: 'day',
    ...overrides,
  });
}

function idsOf(overrides: Partial<NumericIds> = {}): NumericIds {
  return {
    users: new Map([
      ['user-1', 11],
      ['user-2', 12],
    ]),
    organizations: new Map([
      [ORG_A, 1],
      [ORG_B, 2],
    ]),
    ...overrides,
  };
}

function renderConditions(conditions: SQL[]): { sql: string; params: unknown[] } {
  const query = new PgDialect().sqlToQuery(sql.join(conditions, sql` AND `));
  const flatten = (value: unknown): unknown[] => {
    if (Array.isArray(value)) return value.flatMap(flatten);
    if (value && typeof value === 'object' && 'value' in value) {
      return flatten((value as { value: unknown }).value);
    }
    return [value];
  };
  return { sql: query.sql, params: flatten(query.params) };
}

function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

function flattenParams(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(flattenParams);
  if (value && typeof value === 'object' && 'value' in value) {
    return flattenParams((value as { value: unknown }).value);
  }
  return [value];
}

describe('usageSourceSql column projections', () => {
  test('every hourly, daily, and live branch projects the canonical columns in order', () => {
    const rows: UsageRows = {
      rollup: [
        hourly('2026-11-10T00:00:00.000Z', '2026-11-11T00:00:00.000Z'),
        daily('2026-11-11T00:00:00.000Z', '2026-11-12T00:00:00.000Z'),
      ],
      live: {
        kind: 'unbuilt',
        window: { start: '2026-11-12T00:00:00.000Z', end: '2026-11-12T01:00:00.000Z' },
        scope: { organizationIds: null, userId: 'user-1' },
      },
    };
    const { sql: text } = new PgDialect().sqlToQuery(usageSourceSql(rows, () => []).from);
    const rollup = USAGE_ROLLUP_COLUMNS.map(column => `u.${column}`).join(', ');
    const nullColumns = USAGE_ROLLUP_LIVE_TEXT_COLUMNS.map(column => `NULL::text AS ${column}`);
    const nullText = nullColumns.join(', ');
    const liveText = USAGE_ROLLUP_LIVE_TEXT_COLUMNS.map(column => `u.${column}`).join(', ');

    expect(USAGE_SOURCE_COLUMNS).toEqual([
      'hour',
      ...USAGE_ROLLUP_COLUMNS,
      ...USAGE_ROLLUP_LIVE_TEXT_COLUMNS,
    ]);
    expect(text).toContain(`SELECT u.hour, ${rollup}, ${nullText}`);
    expect(text).toContain(
      `SELECT (u.day::timestamp AT TIME ZONE 'UTC') AS hour, ${rollup}, ${nullText}`
    );
    expect(text).toContain(`SELECT u.hour, ${rollup}, ${liveText}`);
  });
});

describe('scopeConditions account type', () => {
  test('intersects bots with included users', () => {
    const conditions = scopeConditions(
      filtersOf({
        organizationId: ORG_A,
        viewAs: 'org-wide',
        accountType: 'bots',
        userIds: ['user-1'],
      }),
      'user-1',
      idsOf({ bots: [21, 22] })
    );

    expect(conditions).not.toBeNull();
    const rendered = renderConditions(conditions!);
    expect(countMatches(rendered.sql, /u\.user_numeric_id = ANY/g)).toBe(2);
    expect(rendered.params).toEqual(expect.arrayContaining([11, 21, 22]));
  });

  test('intersects bots and people with excluded users', () => {
    const botsConditions = scopeConditions(
      filtersOf({
        organizationId: ORG_A,
        viewAs: 'org-wide',
        accountType: 'bots',
        excludedUserIds: ['user-2'],
      }),
      'user-1',
      idsOf({ bots: [21, 22] })
    );
    const peopleConditions = scopeConditions(
      filtersOf({
        organizationId: ORG_A,
        viewAs: 'org-wide',
        accountType: 'people',
        excludedUserIds: ['user-2'],
      }),
      'user-1',
      idsOf({ bots: [21, 22] })
    );

    expect(botsConditions).not.toBeNull();
    expect(peopleConditions).not.toBeNull();
    const botsRendered = renderConditions(botsConditions!);
    const peopleRendered = renderConditions(peopleConditions!);
    expect(countMatches(botsRendered.sql, /u\.user_numeric_id = ANY/g)).toBe(1);
    expect(countMatches(botsRendered.sql, /u\.user_numeric_id <> ALL/g)).toBe(1);
    expect(botsRendered.params).toEqual(expect.arrayContaining([12, 21, 22]));
    expect(countMatches(peopleRendered.sql, /u\.user_numeric_id <> ALL/g)).toBe(2);
    expect(peopleRendered.params).toEqual(expect.arrayContaining([12, 21, 22]));
  });

  test('intersects account type with user filters in a multi-organization scope', () => {
    const conditions = scopeConditions(
      filtersOf({
        organizationIds: [ORG_A, ORG_B],
        accountType: 'people',
        excludedUserIds: ['user-2'],
      }),
      'user-1',
      idsOf({ bots: [21] })
    );

    expect(conditions).not.toBeNull();
    const rendered = renderConditions(conditions!);
    expect(countMatches(rendered.sql, /u\.organization_numeric_id = ANY/g)).toBe(1);
    expect(countMatches(rendered.sql, /u\.user_numeric_id <> ALL/g)).toBe(2);
    expect(rendered.params).toEqual(expect.arrayContaining([1, 2, 12, 21]));
  });

  test('requires resolved bots in organization-wide and multi-organization scopes', () => {
    const ids = idsOf();
    expect(() =>
      scopeConditions(
        filtersOf({ organizationId: ORG_A, viewAs: 'org-wide', accountType: 'bots' }),
        'user-1',
        ids
      )
    ).toThrow('An account type filter needs resolved bot accounts');
    expect(() =>
      scopeConditions(
        filtersOf({ organizationIds: [ORG_A, ORG_B], accountType: 'people' }),
        'user-1',
        ids
      )
    ).toThrow('An account type filter needs resolved bot accounts');
  });

  test('accepts an empty resolved bot list', () => {
    expect(() =>
      scopeConditions(
        filtersOf({ organizationId: ORG_A, viewAs: 'org-wide', accountType: 'bots' }),
        'user-1',
        idsOf({ bots: [] })
      )
    ).not.toThrow();
    expect(
      scopeConditions(
        filtersOf({ organizationId: ORG_A, viewAs: 'org-wide', accountType: 'bots' }),
        'user-1',
        idsOf({ bots: [] })
      )
    ).toBeNull();
    expect(
      scopeConditions(
        filtersOf({ organizationId: ORG_A, viewAs: 'org-wide', accountType: 'people' }),
        'user-1',
        idsOf({ bots: [] })
      )
    ).not.toBeNull();
  });

  test('ignores a missing bot list for single-user scopes', () => {
    const ids = idsOf();
    expect(scopeConditions(filtersOf({ accountType: 'bots' }), 'user-1', ids)).not.toBeNull();
    expect(
      scopeConditions(
        filtersOf({ organizationId: ORG_A, viewAs: 'self', accountType: 'bots' }),
        'user-1',
        ids
      )
    ).not.toBeNull();
  });
});

describe('dashboardUsageSql', () => {
  const sourceCases: [string, UsageRows, boolean][] = [
    [
      'rollup',
      {
        rollup: [
          hourly('2026-11-10T00:00:00.000Z', '2026-11-11T00:00:00.000Z'),
          daily('2026-11-11T00:00:00.000Z', '2026-11-12T00:00:00.000Z'),
        ],
        live: null,
      },
      true,
    ],
    [
      'live',
      {
        rollup: [],
        live: {
          kind: 'sales-demo',
          window: {
            start: '2026-11-10T00:00:00.000Z',
            end: '2026-11-12T00:00:00.000Z',
          },
          organizationIds: [ORG_A],
        },
      },
      false,
    ],
    [
      'mixed',
      {
        rollup: [hourly('2026-11-10T00:00:00.000Z', '2026-11-11T00:00:00.000Z')],
        live: {
          kind: 'unbuilt',
          window: {
            start: '2026-11-11T00:00:00.000Z',
            end: '2026-11-12T00:00:00.000Z',
          },
          scope: { organizationIds: null, userId: 'user-1' },
        },
      },
      true,
    ],
  ];

  test.each(sourceCases)(
    '%s sources compute summary, series, models and features in one materialized scan',
    (_name, rows, joinsModelLookup) => {
      const source = usageSourceSql(rows, () => []);
      const rendered = new PgDialect().sqlToQuery(
        dashboardUsageSql({
          source,
          costSource: 'cost',
          granularity: 'day',
          bots: [21, 22],
          modelLimit: 10,
          featureLimit: 20,
        })
      );

      expect(countMatches(rendered.sql, /AS MATERIALIZED/g)).toBe(1);
      expect(countMatches(rendered.sql, /GROUP BY GROUPING SETS/g)).toBe(1);
      expect(rendered.sql).toContain("'summary'::text");
      expect(rendered.sql).toContain("'timeseries'::text");
      expect(rendered.sql).toContain("'model'::text");
      expect(rendered.sql).toContain("'feature'::text");
      expect(rendered.sql).toContain("to_char(agg.bucket AT TIME ZONE 'UTC', 'YYYY-MM-DD')");
      expect(rendered.sql.includes('LEFT JOIN usage_model l_model_id')).toBe(joinsModelLookup);
      expect(rendered.sql).toContain('LEFT JOIN feature l_feature_id');
      expect(rendered.sql).toContain('CROSS JOIN LATERAL (VALUES');
      expect(flattenParams(rendered.params)).toEqual(expect.arrayContaining([21, 22, 10, 20]));
    }
  );

  test('honors hour granularity, market cost and custom leader limits', () => {
    const source = usageSourceSql(
      {
        rollup: [hourly('2026-11-10T00:00:00.000Z', '2026-11-10T02:00:00.000Z')],
        live: null,
      },
      () => []
    );
    const rendered = new PgDialect().sqlToQuery(
      dashboardUsageSql({
        source,
        costSource: 'market',
        granularity: 'hour',
        modelLimit: 5,
        featureLimit: 7,
      })
    );

    expect(rendered.sql).toContain("date_trunc('hour', u.hour, 'UTC') AS bucket");
    expect(rendered.sql).toContain('u.market_cost_microdollars AS source_cost');
    expect(rendered.sql).toContain("'YYYY-MM-DD HH24:MI:SS'");
    expect(flattenParams(rendered.params)).toEqual(expect.arrayContaining([5, 7]));
  });
});

describe('resolveBotNumericIds', () => {
  test('resolves bots across every organization regardless of order', async () => {
    const queries: unknown[] = [];
    const fakeDb = {
      execute: async (query: unknown) => {
        queries.push(query);
        return { rows: [{ numeric_id: 21 }, { numeric_id: 22 }] };
      },
    };

    await expect(resolveBotNumericIds(fakeDb as never, [ORG_A, ORG_B])).resolves.toEqual([21, 22]);

    expect(queries).toHaveLength(1);
    const rendered = new PgDialect().sqlToQuery(queries[0] as SQL);
    const flatten = (value: unknown): unknown[] => {
      if (Array.isArray(value)) return value.flatMap(flatten);
      if (value && typeof value === 'object' && 'value' in value) {
        return flatten((value as { value: unknown }).value);
      }
      return [value];
    };
    const params = flatten(rendered.params);
    expect(params).toEqual(expect.arrayContaining([ORG_A, ORG_B]));
    for (const type of PRODUCT_BOT_TYPES) {
      expect(params).toContain(productBotUserId(ORG_B, type));
    }
  });
});
