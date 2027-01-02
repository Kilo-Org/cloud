import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { and, eq, sql } from 'drizzle-orm';

import {
  kilocode_users,
  organization_membership_removals,
  organization_memberships,
  organization_service_accounts,
  organization_sso_domains,
  organizations,
  usage_hourly_hours,
} from '@kilocode/db/schema';
import { productBotUserId } from '@kilocode/uts-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  defineTestUserInsert,
  insertTestUser,
  insertTestUserAndGoogleAuth,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import { currentUsageReadScope, withUsageReadScope } from '@/lib/usage-analytics/read-scope';
import { USAGE_HOURLY_START } from '@/lib/usage-hourly-rollup';
import {
  insertUsageHourly,
  recordUsageHours,
  type UsageHourlyFixture,
} from '@/tests/helpers/usage-hourly.helper';
import {
  BreakdownInputSchema,
  CostSourceSchema,
  MAX_FILTER_VALUES,
  MAX_FILTER_VALUE_LENGTH,
  MAX_SCOPE_ORGANIZATION_IDS,
  TableInputSchema,
  TimeseriesInputSchema,
  UsageAnalyticsFiltersSchema,
  usageAnalyticsRouter,
} from './usage-analytics-router';
import { assertTimeseriesRowLimit, TIMESERIES_QUERY_LIMIT } from './timeseries-limits';

const createCaller = createCallerFactory(usageAnalyticsRouter);

type TestUser = Awaited<ReturnType<typeof insertTestUser>>;

// 'Now' for coverage: every hour from the rollup start up to 12:00 is built,
// and the current hour after it is read live.
const NOW = '2026-12-15T12:30:00.000Z';
const BUILT_FROM = '2026-11-01T00:00:00.000Z';
const BUILT_UNTIL = '2026-12-15T12:00:00.000Z';
const LIVE_UNTIL = '2026-12-15T13:00:00.000Z';

const HOUR_10 = '2026-11-10T10:00:00.000Z';
const baseInput = {
  startDate: '2026-11-10T00:00:00.000Z',
  endDate: '2026-11-11T00:00:00.000Z',
  granularity: 'day' as const,
};

let user: TestUser;
let other: TestUser;

function numericId(testUser: TestUser): number {
  return testUser.user_numeric_id as number;
}

function callerFor(testUser: TestUser = user) {
  return createCaller({ user: testUser });
}

/** A usage row of `user` in the personal scope, at 10:00 on Nov 10 unless overridden. */
function usage(overrides: Partial<UsageHourlyFixture> = {}): Promise<void> {
  return insertUsageHourly({ hour: HOUR_10, userNumericId: numericId(user), ...overrides });
}

async function summaryRequests(input: Record<string, unknown>, as: TestUser = user) {
  const summary = await callerFor(as).getSummary({ ...baseInput, ...input });
  return summary.requestCount;
}

async function breakdownOf(
  dimension: Parameters<ReturnType<typeof callerFor>['getBreakdown']>[0]['dimension'],
  input: Record<string, unknown> = {},
  as: TestUser = user
) {
  const { breakdown } = await callerFor(as).getBreakdown({
    ...baseInput,
    dimension,
    metric: 'requests',
    limit: 100,
    ...input,
  });
  return Object.fromEntries(breakdown.map(item => [item.key, item.value]));
}

beforeEach(async () => {
  await cleanupDbForTest();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(NOW));
  clearUsageCoverageCacheForTest();
  await recordUsageHours(BUILT_FROM, BUILT_UNTIL);
  user = await insertTestUser();
  other = await insertTestUser();
});

afterEach(() => {
  jest.restoreAllMocks();
  clearUsageCoverageCacheForTest();
});

describe('getCoverage', () => {
  test('reports the built window, through the current hour read live', async () => {
    await expect(callerFor().getCoverage()).resolves.toEqual({
      startDate: BUILT_FROM,
      endDate: LIVE_UNTIL,
      historyIncomplete: false,
    });
  });

  test('starts after the latest missing hour', async () => {
    await db.execute(sql`DELETE FROM usage_hourly_hours WHERE hour = '2026-11-20T05:00:00Z'`);

    await expect(callerFor().getCoverage()).resolves.toMatchObject({
      startDate: '2026-11-20T06:00:00.000Z',
      endDate: LIVE_UNTIL,
    });
  });

  test('reports every hour from the rollup start, read live, before any hour is built', async () => {
    await db.delete(usage_hourly_hours).where(sql`true`);

    await expect(callerFor().getCoverage()).resolves.toEqual({
      startDate: USAGE_HOURLY_START,
      endDate: LIVE_UNTIL,
      historyIncomplete: false,
    });
  });

  test('flags an account created before coverage starts', async () => {
    await expect(callerFor().getCoverage()).resolves.toMatchObject({ historyIncomplete: false });

    await db.execute(
      sql`UPDATE kilocode_users SET created_at = '2026-10-15T00:00:00Z' WHERE id = ${user.id}`
    );
    await expect(callerFor().getCoverage()).resolves.toMatchObject({ historyIncomplete: true });
  });

  test('flags an organization created before coverage starts, for its members', async () => {
    const org = await createTestOrganization('History org', other.id, 0);
    await db
      .insert(organization_memberships)
      .values({ organization_id: org.id, kilo_user_id: user.id, role: 'member' });
    await expect(callerFor().getCoverage({ organizationId: org.id })).resolves.toMatchObject({
      historyIncomplete: false,
    });

    await db.execute(
      sql`UPDATE organizations SET created_at = '2026-10-15T00:00:00Z' WHERE id = ${org.id}`
    );
    await expect(callerFor().getCoverage({ organizationId: org.id })).resolves.toMatchObject({
      historyIncomplete: true,
    });
  });

  test('uses the earliest organization of an aggregate', async () => {
    const parent = await createTestOrganization('History parent', user.id, 0);
    const child = await createTestOrganization('History child', user.id, 0);
    await db.execute(
      sql`UPDATE organizations SET created_at = '2026-10-15T00:00:00Z' WHERE id = ${child.id}`
    );

    await expect(
      callerFor().getCoverage({ organizationIds: [parent.id, child.id] })
    ).resolves.toMatchObject({ historyIncomplete: true });
  });

  test('requires access to the organizations it checks', async () => {
    const org = await createTestOrganization('Other org', other.id, 0);
    await expect(callerFor().getCoverage({ organizationId: org.id })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });

    await db
      .insert(organization_memberships)
      .values({ organization_id: org.id, kilo_user_id: user.id, role: 'member' });
    await expect(callerFor().getCoverage({ organizationIds: [org.id] })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  test('is cached for a few minutes', async () => {
    await expect(callerFor().getCoverage()).resolves.toMatchObject({ startDate: BUILT_FROM });
    await recordUsageHours('2026-10-20T00:00:00.000Z', BUILT_FROM);

    await expect(callerFor().getCoverage()).resolves.toMatchObject({ startDate: BUILT_FROM });

    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(NOW) + 6 * 60 * 1000);
    await expect(callerFor().getCoverage()).resolves.toMatchObject({
      startDate: '2026-10-20T00:00:00.000Z',
    });
  });

  test('ends after the current hour, whatever the cached built window is', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(NOW) + 60 * 60 * 1000);

    await expect(callerFor().getCoverage()).resolves.toMatchObject({
      endDate: '2026-12-15T14:00:00.000Z',
    });
  });
});

describe('coverage clamping', () => {
  test('does not count rollup rows of hours after the latest recorded hour', async () => {
    await usage({ hour: '2026-12-15T11:00:00.000Z', requestCount: 1 });
    await usage({ hour: '2026-12-15T12:00:00.000Z', requestCount: 10 });

    await expect(
      summaryRequests({
        startDate: '2026-12-15T00:00:00.000Z',
        endDate: '2026-12-16T00:00:00.000Z',
        granularity: 'hour',
      })
    ).resolves.toBe(1);
  });

  test('does not count hours before a gap in the built hours', async () => {
    await db.execute(sql`DELETE FROM usage_hourly_hours WHERE hour = '2026-11-20T05:00:00Z'`);
    await usage({ hour: '2026-11-10T10:00:00.000Z', requestCount: 1 });
    await usage({ hour: '2026-11-20T04:00:00.000Z', requestCount: 2 });
    await usage({ hour: '2026-11-20T06:00:00.000Z', requestCount: 10 });
    await usage({ hour: '2026-12-10T10:00:00.000Z', requestCount: 100 });

    await expect(
      summaryRequests({
        startDate: '2026-11-01T00:00:00.000Z',
        endDate: '2026-12-16T00:00:00.000Z',
        granularity: 'month',
      })
    ).resolves.toBe(110);
  });

  test('clamps a window that starts before coverage', async () => {
    await usage({ hour: '2026-11-01T00:00:00.000Z', requestCount: 10 });

    await expect(
      summaryRequests({
        startDate: '2026-10-31T00:00:00.000Z',
        endDate: '2026-11-02T00:00:00.000Z',
        granularity: 'hour',
      })
    ).resolves.toBe(10);
  });

  test.each([
    ['before coverage', '2026-10-01T00:00:00.000Z', '2026-10-31T00:00:00.000Z'],
    ['after coverage', '2026-12-20T00:00:00.000Z', '2026-12-21T00:00:00.000Z'],
  ])('returns empty results for a window entirely %s', async (_name, startDate, endDate) => {
    await usage({ requestCount: 5 });
    const input = { startDate, endDate, granularity: 'day' as const };

    await expect(callerFor().getSummary(input)).resolves.toMatchObject({
      requestCount: 0,
      costMicrodollars: 0,
      avgLatencyMs: 0,
      effectiveGranularity: 'day',
    });
    await expect(callerFor().getTimeseries({ ...input, metric: 'cost' })).resolves.toEqual({
      timeseries: [],
      effectiveGranularity: 'day',
    });
    await expect(
      callerFor().getBreakdown({ ...input, dimension: 'model', metric: 'cost' })
    ).resolves.toEqual({ breakdown: [], totalValue: 0, effectiveGranularity: 'day' });
    await expect(callerFor().getTable({ ...input, groupBy: ['model'] })).resolves.toEqual({
      rows: [],
      effectiveGranularity: 'day',
    });
  });

  test('does not count rollup rows when nothing is built', async () => {
    await db.delete(usage_hourly_hours).where(sql`true`);
    await usage({ requestCount: 5 });

    await expect(
      callerFor().getSummary({ ...baseInput, allowPartialHistory: true })
    ).resolves.toMatchObject({ requestCount: 0 });
  });
});

describe('partial history', () => {
  const beforeCoverage = {
    startDate: '2026-10-25T00:00:00.000Z',
    endDate: '2026-11-15T00:00:00.000Z',
    granularity: 'day' as const,
  };

  async function backdate(table: 'kilocode_users' | 'organizations', id: string) {
    await db.execute(
      sql`UPDATE ${sql.identifier(table)} SET created_at = '2026-10-01T00:00:00Z' WHERE id = ${id}`
    );
  }

  test.each([
    ['getSummary', (input: typeof beforeCoverage) => callerFor().getSummary(input)],
    [
      'getTimeseries',
      (input: typeof beforeCoverage) => callerFor().getTimeseries({ ...input, metric: 'cost' }),
    ],
    [
      'getBreakdown',
      (input: typeof beforeCoverage) =>
        callerFor().getBreakdown({ ...input, dimension: 'model', metric: 'cost' }),
    ],
    ['getTable', (input: typeof beforeCoverage) => callerFor().getTable({ ...input, groupBy: [] })],
    [
      'getBenchmarkCharges',
      (input: typeof beforeCoverage) => callerFor().getBenchmarkCharges(input),
    ],
  ])(
    '%s refuses a window that starts before coverage for an older account',
    async (_name, call) => {
      await backdate('kilocode_users', user.id);

      await expect(call(beforeCoverage)).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: expect.stringContaining(BUILT_FROM),
      });
    }
  );

  test('logs the refusal without identifiers', async () => {
    await backdate('kilocode_users', user.id);
    const log = jest.mocked(console.log);

    await expect(callerFor().getSummary(beforeCoverage)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    const entry = log.mock.calls
      .map(([line]) => String(line))
      .find(line => line.includes('usage_query_rejected'));
    expect(entry && JSON.parse(entry)).toEqual({
      type: 'usage_query_rejected',
      route: 'usageAnalytics.getSummary',
      scope: 'user',
      reason: 'partial_history',
      coverageStart: BUILT_FROM,
    });
  });

  test('returns the covered part when the caller accepts partial history', async () => {
    await backdate('kilocode_users', user.id);
    await usage({ hour: '2026-11-10T10:00:00.000Z', requestCount: 7 });

    await expect(summaryRequests({ ...beforeCoverage, allowPartialHistory: true })).resolves.toBe(
      7
    );
  });

  test('allows a window that starts at coverage, even if it ends after the latest built hour', async () => {
    await backdate('kilocode_users', user.id);
    await usage({ hour: '2026-11-10T10:00:00.000Z', requestCount: 7 });

    await expect(
      summaryRequests({ startDate: BUILT_FROM, endDate: '2026-12-31T00:00:00.000Z' })
    ).resolves.toBe(7);
  });

  test('allows any window for an account created after coverage starts', async () => {
    await usage({ hour: '2026-11-10T10:00:00.000Z', requestCount: 7 });

    await expect(summaryRequests(beforeCoverage)).resolves.toBe(7);
  });

  test('checks the organization, not the caller, in an organization scope', async () => {
    const org = await createTestOrganization('Partial history org', user.id, 0);
    const orgInput = { ...beforeCoverage, organizationId: org.id, viewAs: 'org-wide' as const };
    await backdate('kilocode_users', user.id);

    await expect(callerFor().getSummary(orgInput)).resolves.toMatchObject({ requestCount: 0 });

    await backdate('organizations', org.id);
    await expect(callerFor().getSummary(orgInput)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
  });

  test('says there is no covered part when the range ends before coverage', async () => {
    await backdate('kilocode_users', user.id);

    await expect(
      callerFor().getSummary({
        ...beforeCoverage,
        startDate: '2026-10-01T00:00:00.000Z',
        endDate: '2026-10-20T00:00:00.000Z',
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining('this range ends before it'),
    });
  });

  test('rechecks cached coverage before refusing', async () => {
    await backdate('kilocode_users', user.id);
    await expect(callerFor().getCoverage()).resolves.toMatchObject({ startDate: BUILT_FROM });
    // The backfill reaches back past the requested start after coverage was cached.
    await recordUsageHours('2026-10-20T00:00:00.000Z', BUILT_FROM);
    await usage({ hour: '2026-10-26T10:00:00.000Z', requestCount: 3 });

    await expect(summaryRequests(beforeCoverage)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });

    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(NOW) + 60 * 1000);
    await expect(summaryRequests(beforeCoverage)).resolves.toBe(3);
  });

  test('refuses only a window before the rollup start when nothing is built', async () => {
    await db.delete(usage_hourly_hours).where(sql`true`);
    await backdate('kilocode_users', user.id);

    await expect(callerFor().getSummary(beforeCoverage)).resolves.toMatchObject({
      requestCount: 0,
    });

    await db.execute(
      sql`UPDATE kilocode_users SET created_at = '2025-01-01T00:00:00Z' WHERE id = ${user.id}`
    );
    await expect(
      callerFor().getSummary({ ...beforeCoverage, startDate: '2025-03-01T00:00:00.000Z' })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining(USAGE_HOURLY_START),
    });
  });
});

describe('getSummary measures', () => {
  beforeEach(async () => {
    await usage({
      requestCount: 4,
      errorCount: 1,
      cancelledCount: 1,
      inputTokens: 1000,
      outputTokens: 500,
      cacheWriteTokens: 50,
      cacheHitTokens: 200,
      cost: 300,
      marketCost: 700,
      latencyMsSum: 400,
      latencyCount: 4,
      generationTimeMsSum: 3000,
      generationTimeCount: 3,
    });
    await usage({
      hour: '2026-11-10T11:00:00.000Z',
      requestCount: 2,
      isFree: true,
      inputTokens: 100,
      outputTokens: 50,
      marketCost: 20,
      latencyMsSum: 200,
      latencyCount: 2,
    });
    await usage({
      hour: '2026-11-10T12:00:00.000Z',
      requestCount: 3,
      isUserByok: true,
      inputTokens: 10,
      outputTokens: 5,
      cost: 5,
    });
  });

  test('sums the measures and derives the ratios', async () => {
    await expect(callerFor().getSummary(baseInput)).resolves.toEqual({
      costMicrodollars: 305,
      requestCount: 9,
      inputTokens: 1110,
      outputTokens: 555,
      cacheWriteTokens: 50,
      cacheHitTokens: 200,
      errorCount: 1,
      cancelledCount: 1,
      freeRequestCount: 2,
      byokRequestCount: 3,
      totalLatencyMs: 600,
      totalGenerationTimeMs: 3000,
      latencyCount: 6,
      generationTimeCount: 3,
      totalTokens: 1665,
      distinctUsers: 1,
      distinctBots: 0,
      errorRate: 1 / 9,
      avgLatencyMs: 100,
      avgGenerationTimeMs: 1000,
      costPerRequest: 305 / 9,
      tokensPerRequest: 1665 / 9,
      cacheHitRatio: 200 / 1310,
      outputInputRatio: 555 / 1110,
      effectiveGranularity: 'day',
    });
  });

  test('uses the market cost when selected', async () => {
    const summary = await callerFor().getSummary({ ...baseInput, costSource: 'market' });

    expect(summary.costMicrodollars).toBe(720);
    expect(summary.costPerRequest).toBe(720 / 9);
  });

  test('is all zeros for a window with no usage', async () => {
    const summary = await callerFor().getSummary({
      startDate: '2026-11-20T00:00:00.000Z',
      endDate: '2026-11-21T00:00:00.000Z',
      granularity: 'day',
    });

    expect(summary).toMatchObject({
      requestCount: 0,
      totalTokens: 0,
      distinctUsers: 0,
      errorRate: 0,
      avgLatencyMs: 0,
      cacheHitRatio: 0,
    });
  });

  test.each([
    ['cost', 305],
    ['requests', 9],
    ['tokens', 1665],
    ['inputTokens', 1110],
    ['outputTokens', 555],
    ['errorRate', 1 / 9],
    ['avgLatencyMs', 100],
    ['avgGenerationTimeMs', 1000],
    ['costPerRequest', 305 / 9],
    ['tokensPerRequest', 1665 / 9],
    ['cacheHitRatio', 200 / 1310],
    ['outputInputRatio', 555 / 1110],
  ] as const)('timeseries metric %s', async (metric, expected) => {
    const { timeseries } = await callerFor().getTimeseries({ ...baseInput, metric });

    expect(timeseries).toHaveLength(1);
    expect(timeseries[0].datetime).toBe('2026-11-10');
    expect(timeseries[0].value).toBeCloseTo(expected, 9);
  });
});

describe('getTimeseries buckets', () => {
  async function bucketRequests(input: Record<string, unknown>) {
    const { timeseries } = await callerFor().getTimeseries({
      ...baseInput,
      metric: 'requests',
      ...input,
    });
    return timeseries.map(point => [point.datetime, point.value]);
  }

  test('hour buckets use the exact window and a timestamp format', async () => {
    await usage({ hour: '2026-11-10T09:00:00.000Z', requestCount: 1 });
    await usage({ hour: '2026-11-10T10:00:00.000Z', requestCount: 2 });
    await usage({ hour: '2026-11-10T11:00:00.000Z', requestCount: 4 });
    await usage({ hour: '2026-11-10T12:00:00.000Z', requestCount: 8 });

    await expect(
      bucketRequests({
        startDate: '2026-11-10T10:00:00.000Z',
        endDate: '2026-11-10T12:00:00.000Z',
        granularity: 'hour',
      })
    ).resolves.toEqual([
      ['2026-11-10 10:00:00', 2],
      ['2026-11-10 11:00:00', 4],
    ]);
  });

  test('day buckets widen the window to whole UTC days', async () => {
    await usage({ hour: '2026-11-09T23:00:00.000Z', requestCount: 1 });
    await usage({ hour: '2026-11-10T03:00:00.000Z', requestCount: 2 });
    await usage({ hour: '2026-11-11T10:00:00.000Z', requestCount: 4 });
    await usage({ hour: '2026-11-12T00:00:00.000Z', requestCount: 8 });

    await expect(
      bucketRequests({
        startDate: '2026-11-10T12:00:00.000Z',
        endDate: '2026-11-11T06:00:00.000Z',
        granularity: 'day',
      })
    ).resolves.toEqual([
      ['2026-11-10', 2],
      ['2026-11-11', 4],
    ]);
  });

  test('week buckets start on Monday', async () => {
    await usage({ hour: '2026-11-04T10:00:00.000Z', requestCount: 1 });
    await usage({ hour: '2026-11-08T23:00:00.000Z', requestCount: 2 });
    await usage({ hour: '2026-11-09T00:00:00.000Z', requestCount: 4 });

    await expect(
      bucketRequests({
        startDate: '2026-11-02T00:00:00.000Z',
        endDate: '2026-11-16T00:00:00.000Z',
        granularity: 'week',
      })
    ).resolves.toEqual([
      ['2026-11-02', 3],
      ['2026-11-09', 4],
    ]);
  });

  test('month buckets widen the window to whole UTC months', async () => {
    await usage({ hour: '2026-11-01T00:00:00.000Z', requestCount: 1 });
    await usage({ hour: '2026-11-30T23:00:00.000Z', requestCount: 2 });
    await usage({ hour: '2026-12-01T00:00:00.000Z', requestCount: 4 });
    await usage({ hour: '2026-12-15T11:00:00.000Z', requestCount: 8 });

    await expect(
      bucketRequests({
        startDate: '2026-11-20T00:00:00.000Z',
        endDate: '2026-12-05T00:00:00.000Z',
        granularity: 'month',
      })
    ).resolves.toEqual([
      ['2026-11-01', 3],
      ['2026-12-01', 12],
    ]);
  });

  test.each(['hour', 'day', 'week', 'month'] as const)(
    'echoes the requested %s granularity for a window older than eight days',
    async granularity => {
      await usage();
      const input = { ...baseInput, granularity };

      await expect(callerFor().getSummary(input)).resolves.toMatchObject({
        effectiveGranularity: granularity,
      });
      await expect(callerFor().getTimeseries({ ...input, metric: 'cost' })).resolves.toMatchObject({
        effectiveGranularity: granularity,
      });
      await expect(
        callerFor().getBreakdown({ ...input, dimension: 'model', metric: 'cost' })
      ).resolves.toMatchObject({ effectiveGranularity: granularity });
      await expect(callerFor().getTable({ ...input, groupBy: [] })).resolves.toMatchObject({
        effectiveGranularity: granularity,
      });
    }
  );

  test('splits by a dimension, ordered by bucket then label', async () => {
    await usage({ hour: '2026-11-10T10:00:00.000Z', feature: 'cli', requestCount: 1 });
    await usage({ hour: '2026-11-10T10:00:00.000Z', feature: 'slack', requestCount: 2 });
    await usage({ hour: '2026-11-11T10:00:00.000Z', feature: 'cli', requestCount: 4 });

    const { timeseries } = await callerFor().getTimeseries({
      ...baseInput,
      endDate: '2026-11-12T00:00:00.000Z',
      metric: 'requests',
      splitBy: 'feature',
    });

    expect(timeseries).toEqual([
      { datetime: '2026-11-10', label: 'cli', value: 1 },
      { datetime: '2026-11-10', label: 'kilo_bot', value: 2 },
      { datetime: '2026-11-11', label: 'cli', value: 4 },
    ]);
  });
});

describe('canonical features', () => {
  const RAW_FEATURES = [
    'vscode-extension',
    'slack',
    'bot',
    'discord',
    'kilo-claw',
    'kiloclaw',
    'cloud-agent',
    'cloud-agent-web',
    'direct-gateway',
    'openclaw',
    'gas-town',
    'gastown',
    'cli',
    null,
  ];

  beforeEach(async () => {
    for (const feature of RAW_FEATURES) await usage({ feature });
  });

  test('breakdown reports canonical names and merges aliases', async () => {
    await expect(breakdownOf('feature')).resolves.toEqual({
      vscode: 1,
      kilo_bot: 3,
      kilo_claw: 2,
      cloud_agents: 2,
      kilo_gateway: 2,
      gas_town: 2,
      cli: 1,
      unknown: 1,
    });
  });

  test('table rows report canonical names', async () => {
    const { rows } = await callerFor().getTable({ ...baseInput, groupBy: ['feature'] });

    expect(rows.map(row => row.dimensions.feature).sort()).toEqual(
      [
        'vscode',
        'kilo_bot',
        'kilo_claw',
        'cloud_agents',
        'kilo_gateway',
        'gas_town',
        'cli',
        'unknown',
      ].sort()
    );
  });

  test('a canonical filter value matches every raw alias', async () => {
    await expect(summaryRequests({ features: ['kilo_bot'] })).resolves.toBe(3);
    await expect(summaryRequests({ features: ['vscode'] })).resolves.toBe(1);
    await expect(summaryRequests({ features: ['gas_town', 'cli'] })).resolves.toBe(3);
  });

  test('an alias name matches nothing', async () => {
    await expect(summaryRequests({ features: ['vscode-extension'] })).resolves.toBe(0);
    await expect(summaryRequests({ features: ['slack'] })).resolves.toBe(0);
  });

  test('excluding a canonical value excludes every raw alias and keeps unknown usage', async () => {
    await expect(summaryRequests({ excludedFeatures: ['kilo_bot'] })).resolves.toBe(11);
  });

  test('excluding an alias name excludes nothing', async () => {
    await expect(summaryRequests({ excludedFeatures: ['slack'] })).resolves.toBe(14);
  });

  test('unknown matches usage without a feature', async () => {
    await expect(summaryRequests({ features: ['unknown'] })).resolves.toBe(1);
    await expect(summaryRequests({ features: ['unknown', 'cli'] })).resolves.toBe(2);
    await expect(summaryRequests({ excludedFeatures: ['unknown'] })).resolves.toBe(13);
  });
});

describe('dimension placeholders', () => {
  // Rows: one with named values, one with every dimension missing, and one that
  // stores the placeholder itself.
  beforeEach(async () => {
    await usage({
      model: 'acme/model',
      provider: 'acme-gateway',
      inferenceProvider: 'acme-cloud',
      mode: 'code',
      project: 'my-project',
      autoModel: 'auto/smart',
    });
    await usage({});
    await usage({
      feature: 'unknown',
      model: 'unknown',
      provider: 'unknown',
      inferenceProvider: 'unknown',
      mode: 'unknown',
      project: '',
      autoModel: '',
    });
  });

  test.each([
    ['model', 'models', 'excludedModels', 'acme/model', 'unknown'],
    ['provider', 'providers', 'excludedProviders', 'acme-gateway', 'unknown'],
    [
      'inferenceProvider',
      'inferenceProviders',
      'excludedInferenceProviders',
      'acme-cloud',
      'unknown',
    ],
    ['mode', 'modes', 'excludedModes', 'code', 'unknown'],
    ['project', 'projects', 'excludedProjects', 'my-project', ''],
    ['autoModel', 'autoModels', 'excludedAutoModels', 'auto/smart', ''],
  ] as const)(
    '%s: missing values read as the placeholder in breakdowns and filters',
    async (dimension, includeKey, excludeKey, named, placeholder) => {
      await expect(breakdownOf(dimension)).resolves.toEqual({ [named]: 1, [placeholder]: 2 });

      await expect(summaryRequests({ [includeKey]: [named] })).resolves.toBe(1);
      // The placeholder matches both the missing row and a stored identical value.
      await expect(summaryRequests({ [includeKey]: [placeholder] })).resolves.toBe(2);
      // Excluding a named value keeps the missing row.
      await expect(summaryRequests({ [excludeKey]: [named] })).resolves.toBe(2);
      // Excluding the placeholder removes the missing row and the stored value.
      await expect(summaryRequests({ [excludeKey]: [placeholder] })).resolves.toBe(1);
    }
  );

  test('table rows carry the placeholders', async () => {
    const { rows } = await callerFor().getTable({
      ...baseInput,
      groupBy: ['model', 'project'],
    });

    expect(rows.map(row => row.dimensions).sort((a, b) => a.model.localeCompare(b.model))).toEqual([
      { model: 'acme/model', project: 'my-project' },
      { model: 'unknown', project: '' },
    ]);
  });
});

describe('model and provider dimensions', () => {
  beforeEach(async () => {
    await usage({
      model: 'served/model',
      requestedModel: 'requested/model',
      provider: 'gateway-provider',
      inferenceProvider: 'serving-provider',
    });
  });

  test('model is the requested model, provider the gateway provider and inferenceProvider the serving one', async () => {
    await expect(breakdownOf('model')).resolves.toEqual({ 'requested/model': 1 });
    await expect(breakdownOf('provider')).resolves.toEqual({ 'gateway-provider': 1 });
    await expect(breakdownOf('inferenceProvider')).resolves.toEqual({ 'serving-provider': 1 });
  });

  test('filters read the matching column', async () => {
    await expect(summaryRequests({ models: ['requested/model'] })).resolves.toBe(1);
    await expect(summaryRequests({ models: ['served/model'] })).resolves.toBe(0);
    await expect(summaryRequests({ providers: ['gateway-provider'] })).resolves.toBe(1);
    await expect(summaryRequests({ providers: ['serving-provider'] })).resolves.toBe(0);
    await expect(summaryRequests({ inferenceProviders: ['serving-provider'] })).resolves.toBe(1);
    await expect(summaryRequests({ inferenceProviders: ['gateway-provider'] })).resolves.toBe(0);
  });

  test('timeseries split and table group use the same dimensions', async () => {
    const { timeseries } = await callerFor().getTimeseries({
      ...baseInput,
      metric: 'requests',
      splitBy: 'inferenceProvider',
    });
    const { rows } = await callerFor().getTable({
      ...baseInput,
      groupBy: ['provider', 'inferenceProvider'],
    });

    expect(timeseries).toEqual([{ datetime: '2026-11-10', label: 'serving-provider', value: 1 }]);
    expect(rows[0].dimensions).toEqual({
      provider: 'gateway-provider',
      inferenceProvider: 'serving-provider',
    });
  });
});

describe('inference provider dimension', () => {
  beforeEach(async () => {
    await usage({ inferenceProvider: 'bedrock', requestCount: 1 });
    await usage({ inferenceProvider: 'amazon-bedrock', requestCount: 2 });
    await usage({ inferenceProvider: 'Amazon Bedrock', requestCount: 4 });
    await usage({ inferenceProvider: ' Acme_Labs ', requestCount: 8 });
    await usage({ inferenceProvider: 'private-a1b2c3d4e5', requestCount: 6 });
    await usage({ inferenceProvider: 'private-f6g7h8i9j0', requestCount: 10 });
    await usage({ inferenceProvider: '', requestCount: 32 });
  });

  test('merges the spellings of one provider, and private providers', async () => {
    await expect(breakdownOf('inferenceProvider')).resolves.toEqual({
      bedrock: 7,
      'acme-labs': 8,
      private: 16,
      unknown: 32,
    });
  });

  test.each(['bedrock', 'amazon-bedrock'])('filters every spelling by %s', async provider => {
    await expect(summaryRequests({ inferenceProviders: [provider] })).resolves.toBe(7);
    await expect(summaryRequests({ excludedInferenceProviders: [provider] })).resolves.toBe(56);
  });
});

describe('model dimension', () => {
  test('filters a missing model as unknown even without an unknown lookup entry', async () => {
    await usage({ requestedModel: null, model: null, requestCount: 2 });
    await usage({ requestedModel: 'acme/model', model: 'acme/model', requestCount: 1 });
    await expect(summaryRequests({ models: ['unknown'] })).resolves.toBe(2);
    await expect(summaryRequests({ excludedModels: ['unknown'] })).resolves.toBe(1);
  });

  test('reports the model the gateway response reports', async () => {
    await usage({ requestedModel: 'kilo/alias', model: 'acme/concrete', requestCount: 1 });
    // Routed models report the model that served them, like the gateway response.
    await usage({ requestedModel: 'openrouter/auto', model: 'acme/routed-a', requestCount: 2 });
    await usage({ requestedModel: '~acme/latest', model: 'acme/routed-b', requestCount: 3 });
    await usage({ requestedModel: 'nvidia/switchyard', model: 'acme/routed-c', requestCount: 4 });
    await usage({ requestedModel: 'typesafe/jev-1.13', model: 'acme/routed-d', requestCount: 5 });
    // Kilo Auto inference is recorded under its resolved model; only classifier
    // overhead keeps the router id as its requested model.
    await usage({ requestedModel: 'acme/resolved', model: 'acme/resolved', requestCount: 8 });
    await usage({
      requestedModel: 'kilo-auto/balanced',
      model: 'auto-routing/classifier',
      requestCount: 9,
    });
    // Rows missing one of the two fall back to the other.
    await usage({ requestedModel: null, model: 'acme/served-only', requestCount: 6 });
    await usage({ requestedModel: 'openrouter/auto', model: null, requestCount: 7 });

    await expect(breakdownOf('model')).resolves.toEqual({
      'kilo/alias': 1,
      'acme/routed-a': 2,
      'acme/routed-b': 3,
      'acme/routed-c': 4,
      'typesafe/jev-1.13': 5,
      'acme/served-only': 6,
      'openrouter/auto': 7,
      'acme/resolved': 8,
      'auto-routing/classifier': 9,
    });
  });

  test('filters, splits and groups by the reported model', async () => {
    await usage({ requestedModel: 'kilo/alias', model: 'acme/concrete', requestCount: 1 });
    await usage({ requestedModel: 'openrouter/auto', model: 'acme/concrete', requestCount: 2 });

    await expect(summaryRequests({ models: ['acme/concrete'] })).resolves.toBe(2);
    await expect(summaryRequests({ models: ['kilo/alias'] })).resolves.toBe(1);
    await expect(summaryRequests({ models: ['openrouter/auto'] })).resolves.toBe(0);
    await expect(summaryRequests({ excludedModels: ['acme/concrete'] })).resolves.toBe(1);

    const { timeseries } = await callerFor().getTimeseries({
      ...baseInput,
      metric: 'requests',
      splitBy: 'model',
    });
    const { rows } = await callerFor().getTable({ ...baseInput, groupBy: ['model'] });

    expect(timeseries.sort((a, b) => (a.label ?? '').localeCompare(b.label ?? ''))).toEqual([
      { datetime: '2026-11-10', label: 'acme/concrete', value: 2 },
      { datetime: '2026-11-10', label: 'kilo/alias', value: 1 },
    ]);
    expect(
      rows.map(row => [row.dimensions.model, row.requestCount] as const).sort((a, b) => b[1] - a[1])
    ).toEqual([
      ['acme/concrete', 2],
      ['kilo/alias', 1],
    ]);
  });
});

describe('breakdown and table limits', () => {
  test('breakdown limit keeps the largest values in descending order', async () => {
    await usage({ model: 'small', requestCount: 1 });
    await usage({ model: 'large', requestCount: 30 });
    await usage({ model: 'medium', requestCount: 20 });
    await usage({ model: 'tiny', requestCount: 1, hour: '2026-11-10T11:00:00.000Z' });

    const result = await callerFor().getBreakdown({
      ...baseInput,
      dimension: 'model',
      metric: 'requests',
      limit: 2,
    });

    expect(result.breakdown.map(item => [item.key, item.label, item.value])).toEqual([
      ['large', 'large', 30],
      ['medium', 'medium', 20],
    ]);
    expect(result.totalValue).toBe(50);
    expect(result.breakdown.map(item => item.percentage)).toEqual([60, 40]);
  });

  test('breakdown supports the cost and token metrics', async () => {
    await usage({ model: 'a', cost: 10, inputTokens: 100, outputTokens: 50 });
    await usage({ model: 'b', cost: 30, inputTokens: 10, outputTokens: 5 });

    const byCost = await callerFor().getBreakdown({
      ...baseInput,
      dimension: 'model',
      metric: 'cost',
    });
    const byTokens = await callerFor().getBreakdown({
      ...baseInput,
      dimension: 'model',
      metric: 'tokens',
    });

    expect(byCost.breakdown.map(item => [item.key, item.value])).toEqual([
      ['b', 30],
      ['a', 10],
    ]);
    expect(byTokens.breakdown.map(item => [item.key, item.value])).toEqual([
      ['a', 150],
      ['b', 15],
    ]);
  });

  test('table limit keeps the latest rows', async () => {
    await usage({ hour: '2026-11-10T10:00:00.000Z', requestCount: 1 });
    await usage({ hour: '2026-11-11T10:00:00.000Z', requestCount: 2 });
    await usage({ hour: '2026-11-12T10:00:00.000Z', requestCount: 4 });

    const { rows } = await callerFor().getTable({
      ...baseInput,
      endDate: '2026-11-13T00:00:00.000Z',
      groupBy: [],
      limit: 2,
    });

    expect(rows.map(row => [row.datetime, row.requestCount])).toEqual([
      ['2026-11-12', 4],
      ['2026-11-11', 2],
    ]);
  });

  test('table rows carry every measure per bucket and group', async () => {
    await usage({
      feature: 'cli',
      model: 'a',
      requestCount: 3,
      errorCount: 1,
      inputTokens: 10,
      outputTokens: 20,
      cacheWriteTokens: 30,
      cacheHitTokens: 40,
      cost: 50,
    });
    await usage({
      hour: '2026-11-10T11:00:00.000Z',
      feature: 'cli',
      model: 'a',
      requestCount: 1,
      inputTokens: 1,
      cost: 5,
    });

    const { rows } = await callerFor().getTable({
      ...baseInput,
      groupBy: ['feature', 'model'],
    });

    expect(rows).toEqual([
      {
        datetime: '2026-11-10',
        dimensions: { feature: 'cli', model: 'a' },
        costMicrodollars: 55,
        requestCount: 4,
        inputTokens: 11,
        outputTokens: 20,
        cacheWriteTokens: 30,
        cacheHitTokens: 40,
        errorCount: 1,
      },
    ]);
  });
});

describe('scopes', () => {
  let orgA: Awaited<ReturnType<typeof createTestOrganization>>;
  let orgB: Awaited<ReturnType<typeof createTestOrganization>>;
  let orgC: Awaited<ReturnType<typeof createTestOrganization>>;

  async function orgUsage(
    testUser: TestUser | null,
    organization: { organization_numeric_id: number | null } | null,
    requestCount: number
  ) {
    await insertUsageHourly({
      hour: HOUR_10,
      userNumericId: testUser ? numericId(testUser) : null,
      organizationNumericId: organization?.organization_numeric_id ?? null,
      requestCount,
    });
  }

  // `user` owns A and B and is only a member of C, which `other` owns. Every
  // row has its own power-of-two request count, so a sum names the rows read.
  beforeEach(async () => {
    orgA = await createTestOrganization('Scope A', user.id, 0);
    orgB = await createTestOrganization('Scope B', user.id, 0);
    orgC = await createTestOrganization('Scope C', other.id, 0);
    await db.insert(organization_memberships).values([
      { organization_id: orgA.id, kilo_user_id: other.id, role: 'member' },
      { organization_id: orgC.id, kilo_user_id: user.id, role: 'member' },
    ]);

    await orgUsage(user, null, 1);
    await orgUsage(user, orgA, 2);
    await orgUsage(user, orgB, 4);
    await orgUsage(other, orgA, 8);
    await orgUsage(null, null, 16);
    await orgUsage(null, orgA, 32);
    await orgUsage(other, null, 64);
    await orgUsage(user, orgC, 128);
  });

  test('personal-only reads the caller usage without an organization', async () => {
    await expect(summaryRequests({})).resolves.toBe(1);
    await expect(summaryRequests({ personalScope: 'personal-only' }, other)).resolves.toBe(64);
  });

  test('account type separates people from current and former bots', async () => {
    const bot = await insertTestUser({ is_bot: true });
    const productBot = await insertTestUser({
      id: productBotUserId(orgA.id, 'code-review'),
      is_bot: true,
    });
    await db
      .insert(organization_memberships)
      .values({ organization_id: orgA.id, kilo_user_id: bot.id, role: 'member' });
    await orgUsage(bot, orgA, 256);
    // Not a member, as after the bot was removed from the organization.
    await orgUsage(productBot, orgA, 512);

    const scope = { organizationId: orgA.id, viewAs: 'org-wide' as const };
    await expect(callerFor().getSummary({ ...baseInput, ...scope })).resolves.toMatchObject({
      requestCount: 2 + 8 + 256 + 512,
      distinctUsers: 4,
      distinctBots: 2,
    });
    await expect(
      callerFor().getSummary({ ...baseInput, ...scope, accountType: 'people' })
    ).resolves.toMatchObject({ distinctUsers: 2, distinctBots: 0 });
    await expect(
      callerFor().getScopeOrganizations({ organizationId: orgA.id })
    ).resolves.toMatchObject({ hasBots: true });
    await expect(
      callerFor().getScopeOrganizations({ organizationId: orgB.id })
    ).resolves.toMatchObject({ hasBots: false });
    await expect(summaryRequests({ ...scope, accountType: 'people' })).resolves.toBe(2 + 8);
    await expect(summaryRequests({ ...scope, accountType: 'bots' })).resolves.toBe(256 + 512);
    await expect(breakdownOf('user', { ...scope, accountType: 'bots' })).resolves.toEqual({
      [bot.id]: 256,
      [productBot.id]: 512,
    });
    await expect(
      summaryRequests({ organizationIds: [orgA.id, orgB.id], accountType: 'people' })
    ).resolves.toBe(2 + 4 + 8);
  });

  test('hasBots covers child organizations only for a caller who may read them', async () => {
    const bot = await insertTestUser({ is_bot: true });
    await db
      .update(organizations)
      .set({ parent_organization_id: orgA.id })
      .where(eq(organizations.id, orgB.id));
    await db
      .insert(organization_memberships)
      .values({ organization_id: orgB.id, kilo_user_id: bot.id, role: 'member' });

    const input = { organizationId: orgA.id };
    await expect(callerFor().getScopeOrganizations(input)).resolves.toMatchObject({
      hasBots: true,
    });
    await expect(
      createCaller({ user, signedOrganizationId: orgA.id }).getScopeOrganizations(input)
    ).resolves.toMatchObject({ hasBots: false });
  });

  test('a bot reading its own usage is not counted in distinctBots', async () => {
    const bot = await insertTestUser({ is_bot: true });
    await db
      .insert(organization_memberships)
      .values({ organization_id: orgA.id, kilo_user_id: bot.id, role: 'member' });
    await orgUsage(bot, orgA, 256);

    await expect(
      callerFor(bot).getSummary({
        ...baseInput,
        organizationId: orgA.id,
        viewAs: 'self',
        accountType: 'bots',
      })
    ).resolves.toMatchObject({ requestCount: 256, distinctUsers: 1, distinctBots: 0 });
  });

  test('account type counts removed bots and service accounts as bots', async () => {
    const removedBot = await insertTestUser({ is_bot: true });
    const serviceAccount = await insertTestUser({ is_bot: true });
    await db.insert(organization_membership_removals).values({
      organization_id: orgA.id,
      kilo_user_id: removedBot.id,
      removed_at: NOW,
      removed_by: user.id,
      previous_role: 'member',
    });
    await db.insert(organization_service_accounts).values({
      organization_id: orgA.id,
      kilo_user_id: serviceAccount.id,
      name: 'CI',
      deleted_at: NOW,
    });
    await orgUsage(removedBot, orgA, 256);
    await orgUsage(serviceAccount, orgA, 512);

    const scope = { organizationId: orgA.id, viewAs: 'org-wide' as const };
    await expect(summaryRequests({ ...scope, accountType: 'bots' })).resolves.toBe(256 + 512);
    await expect(summaryRequests({ ...scope, accountType: 'people' })).resolves.toBe(2 + 8);
  });

  test('account type matches nothing or everything in an organization without bots', async () => {
    const scope = { organizationId: orgB.id, viewAs: 'org-wide' as const };
    await expect(summaryRequests({ ...scope, accountType: 'bots' })).resolves.toBe(0);
    await expect(summaryRequests({ ...scope, accountType: 'people' })).resolves.toBe(4);
  });

  test('account type is ignored for a single user', async () => {
    await expect(summaryRequests({ accountType: 'bots' })).resolves.toBe(1);
    await expect(
      summaryRequests({ organizationId: orgA.id, viewAs: 'self', accountType: 'bots' })
    ).resolves.toBe(2);
  });

  test('include-orgs reads all of the caller usage', async () => {
    await expect(summaryRequests({ personalScope: 'include-orgs' })).resolves.toBe(135);
  });

  test('include-orgs excludes usage from organizations whose membership was revoked', async () => {
    await db
      .delete(organization_memberships)
      .where(sql`organization_id = ${orgC.id} AND kilo_user_id = ${user.id}`);

    await expect(summaryRequests({ personalScope: 'include-orgs' })).resolves.toBe(7);
    await expect(breakdownOf('organization', { personalScope: 'include-orgs' })).resolves.toEqual({
      '': 1,
      [orgA.id]: 2,
      [orgB.id]: 4,
    });
  });

  test('include-orgs excludes usage from soft-deleted organizations', async () => {
    await db.update(organizations).set({ deleted_at: NOW }).where(eq(organizations.id, orgC.id));

    await expect(summaryRequests({ personalScope: 'include-orgs' })).resolves.toBe(7);
    await expect(breakdownOf('organization', { personalScope: 'include-orgs' })).resolves.toEqual({
      '': 1,
      [orgA.id]: 2,
      [orgB.id]: 4,
    });
  });

  test('an organization in self view reads only the caller usage in it', async () => {
    await expect(summaryRequests({ organizationId: orgA.id })).resolves.toBe(2);
    await expect(summaryRequests({ organizationId: orgC.id })).resolves.toBe(128);
    await expect(summaryRequests({ organizationId: orgA.id }, other)).resolves.toBe(8);
  });

  test('an organization in org-wide view reads every member but never anonymous usage', async () => {
    const summary = await callerFor().getSummary({
      ...baseInput,
      organizationId: orgA.id,
      viewAs: 'org-wide',
    });

    expect(summary.requestCount).toBe(10);
    expect(summary.distinctUsers).toBe(2);
  });

  test('a billing manager may read org-wide', async () => {
    await db
      .update(organization_memberships)
      .set({ role: 'billing_manager' })
      .where(sql`kilo_user_id = ${other.id} AND organization_id = ${orgA.id}`);

    await expect(
      summaryRequests({ organizationId: orgA.id, viewAs: 'org-wide' }, other)
    ).resolves.toBe(10);
  });

  test('org-wide view filters to or excludes users', async () => {
    const orgWide = { organizationId: orgA.id, viewAs: 'org-wide' };

    await expect(summaryRequests({ ...orgWide, userIds: [other.id] })).resolves.toBe(8);
    await expect(summaryRequests({ ...orgWide, excludedUserIds: [other.id] })).resolves.toBe(2);
    await expect(summaryRequests({ ...orgWide, userIds: [user.id, other.id] })).resolves.toBe(10);
  });

  test('user ids that do not exist match nothing', async () => {
    const orgWide = { organizationId: orgA.id, viewAs: 'org-wide' };

    await expect(summaryRequests({ ...orgWide, userIds: ['no-such-user'] })).resolves.toBe(0);
    await expect(summaryRequests({ ...orgWide, excludedUserIds: ['no-such-user'] })).resolves.toBe(
      10
    );
  });

  test('organizationIds aggregate org-wide across the organizations', async () => {
    const summary = await callerFor().getSummary({
      ...baseInput,
      organizationIds: [orgA.id, orgB.id],
    });

    expect(summary.requestCount).toBe(14);
    expect(summary.distinctUsers).toBe(2);
  });

  /** A verified UTS user bearer, with the tenant facts its token signed. */
  function utsCallerFor(
    testUser: TestUser,
    extra: {
      signedOrganizationId?: string;
      utsInteractiveSso?: { amr: readonly string[] | undefined };
    }
  ) {
    return createCaller({ user: testUser, userBearerFamily: 'uts' as const, ...extra });
  }

  test('a scalar organizationId refuses a bearer signed for another organization', async () => {
    await expect(
      utsCallerFor(user, { signedOrganizationId: orgA.id }).getSummary({
        ...baseInput,
        organizationId: orgB.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // The organization the bearer signs keeps the ordinary read.
    await expect(
      utsCallerFor(user, { signedOrganizationId: orgA.id }).getSummary({
        ...baseInput,
        organizationId: orgA.id,
      })
    ).resolves.toMatchObject({ requestCount: 2 });
  });

  test('organizationIds refuse a bearer signed for another organization', async () => {
    await expect(
      utsCallerFor(user, { signedOrganizationId: orgA.id }).getSummary({
        ...baseInput,
        organizationIds: [orgB.id],
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('an account-wide scope refuses a bearer signed for an organization', async () => {
    // No organization filter means the caller's personal usage, or that plus every
    // organization it belongs to. Neither is the organization the credential signs.
    for (const personalScope of ['personal-only', 'include-orgs'] as const) {
      await expect(
        utsCallerFor(user, { signedOrganizationId: orgA.id }).getSummary({
          ...baseInput,
          personalScope,
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
    }

    // An unbound caller keeps the account-wide breakdown.
    await expect(summaryRequests({ personalScope: 'include-orgs' })).resolves.toBe(135);
    await expect(
      utsCallerFor(user, { signedOrganizationId: orgA.id }).getBreakdown({
        ...baseInput,
        dimension: 'organization',
        metric: 'requests',
        limit: 100,
        personalScope: 'include-orgs',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(
      utsCallerFor(user, { signedOrganizationId: orgA.id }).getCoverage({})
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(
      utsCallerFor(user, { signedOrganizationId: orgA.id }).getCoverage({ organizationIds: [] })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    const orgCoverage = await utsCallerFor(user, { signedOrganizationId: orgA.id }).getCoverage({
      organizationId: orgA.id,
    });
    expect(orgCoverage).toHaveProperty('historyIncomplete');
  });
  test('a personal-only grant refuses include-orgs but keeps personal-only', async () => {
    const personalGrant = createCaller({
      user,
      userBearerFamily: 'uts' as const,
      utsPersonalScopeOnly: true as const,
    });

    await expect(
      personalGrant.getSummary({ ...baseInput, personalScope: 'include-orgs' })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(
      personalGrant.getBreakdown({
        ...baseInput,
        dimension: 'organization',
        metric: 'requests',
        limit: 100,
        personalScope: 'include-orgs',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(
      personalGrant.getSummary({ ...baseInput, personalScope: 'personal-only' })
    ).resolves.toMatchObject({ requestCount: 1 });
  });

  test('reads the organization usage spelled in either case', async () => {
    const lowerSummary = await callerFor().getSummary({
      ...baseInput,
      organizationId: orgA.id,
      viewAs: 'org-wide',
    });
    const upperSummary = await callerFor().getSummary({
      ...baseInput,
      organizationId: orgA.id.toUpperCase(),
      viewAs: 'org-wide',
    });

    expect(lowerSummary.requestCount).toBe(10);
    expect(upperSummary).toEqual(lowerSummary);

    const breakdownQuery = {
      ...baseInput,
      dimension: 'organization' as const,
      metric: 'requests' as const,
      limit: 100,
    };
    const lowerBreakdown = await callerFor().getBreakdown({
      ...breakdownQuery,
      organizationIds: [orgA.id, orgB.id],
    });
    const upperBreakdown = await callerFor().getBreakdown({
      ...breakdownQuery,
      organizationIds: [orgA.id.toUpperCase(), orgB.id.toUpperCase()],
    });

    expect(lowerBreakdown.totalValue).toBe(14);
    expect(upperBreakdown).toEqual(lowerBreakdown);
    expect(
      Object.fromEntries(upperBreakdown.breakdown.map(item => [item.key, item.value]))
    ).toEqual({ [orgA.id]: 10, [orgB.id]: 4 });
  });

  test('resolveOrgUsers refuses a signed bearer for an organization it does not sign', async () => {
    const signed = utsCallerFor(user, { signedOrganizationId: orgA.id });

    const own = await signed.resolveOrgUsers({ organizationIds: [orgA.id], userIds: [user.id] });
    expect(own.users).toEqual([expect.objectContaining({ id: user.id })]);

    const preload = await signed.resolveOrgUsers({ organizationIds: [orgA.id] });
    expect(preload.users).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: user.id }),
        expect.objectContaining({ id: other.id }),
      ])
    );
    expect(preload.users).toHaveLength(2);

    for (const organizationIds of [[orgB.id], [orgA.id, orgB.id]]) {
      await expect(
        signed.resolveOrgUsers({ organizationIds, userIds: [user.id] })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
      await expect(signed.resolveOrgUsers({ organizationIds })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
    }

    // An unbound browser keeps the multi-organization lookup.
    const unbound = await callerFor().resolveOrgUsers({
      organizationIds: [orgA.id, orgB.id],
      userIds: [user.id],
    });
    expect(unbound.users).toEqual([expect.objectContaining({ id: user.id })]);
  });

  test('resolveOrgUsers accepts the organization UUID in either case', async () => {
    const signed = utsCallerFor(user, { signedOrganizationId: orgA.id });

    const lower = await signed.resolveOrgUsers({ organizationIds: [orgA.id], userIds: [user.id] });
    const upper = await signed.resolveOrgUsers({
      organizationIds: [orgA.id.toUpperCase()],
      userIds: [user.id],
    });

    // One canonical spelling resolves the same members, not an access refusal.
    expect(lower.users).toEqual([expect.objectContaining({ id: user.id })]);
    expect(upper).toEqual(lower);

    // A genuinely different organization still refuses a credential that does not sign it.
    await expect(
      signed.resolveOrgUsers({ organizationIds: [orgB.id.toUpperCase()], userIds: [user.id] })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
  });

  test('organizationIds refuse a personal bearer on an SSO-required organization', async () => {
    await db.insert(organization_sso_domains).values({
      organization_id: orgA.id,
      domain: `analytics-sso-${crypto.randomUUID()}.example.test`,
    });
    try {
      const withoutSso = utsCallerFor(user, { utsInteractiveSso: { amr: undefined } });
      const withSso = utsCallerFor(user, { utsInteractiveSso: { amr: ['sso'] } });
      for (const organizationIds of [
        [orgA.id],
        [orgA.id, orgA.id.toUpperCase()],
        [orgB.id, orgA.id],
      ]) {
        for (const labels of [{ organizationIds, userIds: [user.id] }, { organizationIds }]) {
          await expect(withoutSso.resolveOrgUsers(labels)).rejects.toMatchObject({
            code: 'FORBIDDEN',
          });
          await expect(withSso.resolveOrgUsers(labels)).resolves.toEqual({
            users: expect.arrayContaining([expect.objectContaining({ id: user.id })]),
          });
        }
      }
      await expect(
        utsCallerFor(user, { utsInteractiveSso: { amr: undefined } }).getSummary({
          ...baseInput,
          organizationIds: [orgA.id, orgB.id],
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // An SSO sign-in record covers the policy, so the batch reads as before.
      await expect(
        utsCallerFor(user, { utsInteractiveSso: { amr: ['sso'] } }).getSummary({
          ...baseInput,
          organizationIds: [orgA.id, orgB.id],
        })
      ).resolves.toMatchObject({ requestCount: 14 });
    } finally {
      await db
        .delete(organization_sso_domains)
        .where(eq(organization_sso_domains.organization_id, orgA.id));
    }
  });

  test('include-orgs enforces SSO for organizations that require it', async () => {
    await db.insert(organization_sso_domains).values({
      organization_id: orgC.id,
      domain: `analytics-include-sso-${crypto.randomUUID()}.example.test`,
    });
    try {
      await expect(summaryRequests({ personalScope: 'include-orgs' })).resolves.toBe(7);
      await expect(breakdownOf('organization', { personalScope: 'include-orgs' })).resolves.toEqual(
        { '': 1, [orgA.id]: 2, [orgB.id]: 4 }
      );

      await expect(
        utsCallerFor(user, { utsInteractiveSso: { amr: ['sso'] } }).getSummary({
          ...baseInput,
          personalScope: 'include-orgs',
        })
      ).resolves.toMatchObject({ requestCount: 135 });
    } finally {
      await db
        .delete(organization_sso_domains)
        .where(eq(organization_sso_domains.organization_id, orgC.id));
    }
  });

  test('organizationIds take precedence over organizationId and honor user filters', async () => {
    await expect(
      summaryRequests({ organizationId: orgC.id, organizationIds: [orgA.id, orgB.id] })
    ).resolves.toBe(14);
    await expect(
      summaryRequests({ organizationIds: [orgA.id, orgB.id], excludedUserIds: [user.id] })
    ).resolves.toBe(8);
    await expect(
      summaryRequests({ organizationIds: [orgA.id, orgB.id], userIds: [user.id] })
    ).resolves.toBe(6);
  });

  test('account type intersects with included and excluded user filters', async () => {
    const bot = await insertTestUser({ is_bot: true });
    await db
      .insert(organization_memberships)
      .values({ organization_id: orgA.id, kilo_user_id: bot.id, role: 'member' });
    await orgUsage(bot, orgA, 256);

    const scope = { organizationId: orgA.id, viewAs: 'org-wide' as const };
    await expect(
      summaryRequests({ ...scope, accountType: 'bots', userIds: [bot.id] })
    ).resolves.toBe(256);
    await expect(
      summaryRequests({ ...scope, accountType: 'bots', userIds: [other.id] })
    ).resolves.toBe(0);
    await expect(
      summaryRequests({ ...scope, accountType: 'bots', excludedUserIds: [other.id] })
    ).resolves.toBe(256);
    await expect(
      summaryRequests({ ...scope, accountType: 'people', userIds: [other.id] })
    ).resolves.toBe(8);
    await expect(
      summaryRequests({ ...scope, accountType: 'people', excludedUserIds: [other.id] })
    ).resolves.toBe(2);
    await expect(
      summaryRequests({
        organizationIds: [orgA.id, orgB.id],
        accountType: 'bots',
        excludedUserIds: [user.id],
      })
    ).resolves.toBe(256);
  });

  test('resolves bots across every organization regardless of order', async () => {
    const memberBot = await insertTestUser({ is_bot: true });
    const productBot = await insertTestUser({
      id: productBotUserId(orgB.id, 'code-review'),
      is_bot: true,
    });
    await db
      .insert(organization_memberships)
      .values({ organization_id: orgB.id, kilo_user_id: memberBot.id, role: 'member' });
    await orgUsage(memberBot, orgB, 256);
    await orgUsage(productBot, orgB, 512);

    await expect(
      summaryRequests({ organizationIds: [orgA.id, orgB.id], accountType: 'bots' })
    ).resolves.toBe(256 + 512);
    await expect(
      breakdownOf('user', { organizationIds: [orgA.id, orgB.id], accountType: 'bots' })
    ).resolves.toEqual({ [memberBot.id]: 256, [productBot.id]: 512 });
    await expect(
      summaryRequests({ organizationIds: [orgA.id, orgB.id], accountType: 'people' })
    ).resolves.toBe(2 + 4 + 8);
  });

  test('breakdown keys are the text user and organization ids', async () => {
    await expect(
      breakdownOf('user', { organizationId: orgA.id, viewAs: 'org-wide' })
    ).resolves.toEqual({ [other.id]: 8, [user.id]: 2 });
    await expect(breakdownOf('user', { personalScope: 'include-orgs' })).resolves.toEqual({
      [user.id]: 135,
    });
    await expect(breakdownOf('organization', { personalScope: 'include-orgs' })).resolves.toEqual({
      '': 1,
      [orgA.id]: 2,
      [orgB.id]: 4,
      [orgC.id]: 128,
    });
  });

  test('table groups by user', async () => {
    const { rows, users } = await callerFor().getTable({
      ...baseInput,
      organizationIds: [orgA.id, orgB.id],
      groupBy: ['user'],
    });

    expect(Object.fromEntries(rows.map(row => [row.dimensions.user, row.requestCount]))).toEqual({
      [user.id]: 6,
      [other.id]: 8,
    });
    expect(users).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: user.id }),
        expect.objectContaining({ id: other.id }),
      ])
    );
  });

  describe('authorization', () => {
    const procedures = {
      getSummary: (input: Record<string, unknown>, as: TestUser = user) =>
        callerFor(as).getSummary({ ...baseInput, ...input }),
      getTimeseries: (input: Record<string, unknown>, as: TestUser = user) =>
        callerFor(as).getTimeseries({ ...baseInput, metric: 'cost', ...input }),
      getBreakdown: (input: Record<string, unknown>, as: TestUser = user) =>
        callerFor(as).getBreakdown({ ...baseInput, dimension: 'model', metric: 'cost', ...input }),
      getTable: (input: Record<string, unknown>, as: TestUser = user) =>
        callerFor(as).getTable({ ...baseInput, groupBy: [], ...input }),
      getBenchmarkCharges: (input: Record<string, unknown>, as: TestUser = user) =>
        callerFor(as).getBenchmarkCharges({ ...baseInput, ...input }),
    };

    function queriesRun(): number {
      return jest
        .mocked(console.log)
        .mock.calls.filter(([line]) => String(line).includes('"type":"usage_query"')).length;
    }

    describe.each(Object.entries(procedures))('%s', (_name, run) => {
      test('rejects org-wide view for a plain member before querying', async () => {
        await expect(run({ organizationId: orgC.id, viewAs: 'org-wide' })).rejects.toMatchObject({
          code: 'UNAUTHORIZED',
        });
        expect(queriesRun()).toBe(0);
      });

      test('rejects an organization the caller does not belong to', async () => {
        const stranger = await insertTestUser();
        await expect(run({ organizationId: orgA.id }, stranger)).rejects.toMatchObject({
          code: 'UNAUTHORIZED',
        });
        expect(queriesRun()).toBe(0);
      });

      test('rejects organizationIds that the caller cannot all administer', async () => {
        await expect(run({ organizationIds: [orgA.id, orgC.id] })).rejects.toMatchObject({
          code: 'UNAUTHORIZED',
        });
        expect(queriesRun()).toBe(0);
      });

      test('rejects another user in the personal scope', async () => {
        await expect(run({ userIds: [other.id] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(run({ excludedUserIds: [other.id] })).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        expect(queriesRun()).toBe(0);
      });

      test('rejects another user in the self view of an organization', async () => {
        await expect(run({ organizationId: orgA.id, userIds: [other.id] })).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        expect(queriesRun()).toBe(0);
      });
    });

    test('allows the caller own id in the personal scope', async () => {
      await expect(summaryRequests({ userIds: [user.id] })).resolves.toBe(1);
    });
  });
});

describe('getBreakdown user labels', () => {
  test('resolves org-wide user labels, self labels, and leaves personal labels as keys', async () => {
    const org = await createTestOrganization('Labels org', user.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: org.id,
      kilo_user_id: other.id,
      role: 'member',
    });
    const memberOrg = await createTestOrganization('Member labels org', other.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: memberOrg.id,
      kilo_user_id: user.id,
      role: 'member',
    });
    await usage({ requestCount: 1 });
    await usage({
      userNumericId: numericId(user),
      organizationNumericId: org.organization_numeric_id ?? null,
      requestCount: 2,
    });
    await usage({
      userNumericId: numericId(other),
      organizationNumericId: org.organization_numeric_id ?? null,
      requestCount: 3,
    });
    await usage({
      userNumericId: numericId(user),
      organizationNumericId: memberOrg.organization_numeric_id ?? null,
      requestCount: 4,
    });
    await usage({
      userNumericId: numericId(other),
      organizationNumericId: memberOrg.organization_numeric_id ?? null,
      requestCount: 5,
    });

    const orgWide = await callerFor().getBreakdown({
      ...baseInput,
      organizationId: org.id,
      viewAs: 'org-wide',
      dimension: 'user',
      metric: 'requests',
      limit: 100,
    });
    expect(Object.fromEntries(orgWide.breakdown.map(item => [item.key, item.label]))).toEqual({
      [user.id]: user.google_user_email,
      [other.id]: other.google_user_email,
    });

    const self = await callerFor().getBreakdown({
      ...baseInput,
      organizationId: memberOrg.id,
      viewAs: 'self',
      dimension: 'user',
      metric: 'requests',
      limit: 100,
    });
    expect(
      self.breakdown.map(item => ({ key: item.key, label: item.label, value: item.value }))
    ).toEqual([{ key: user.id, label: user.google_user_email, value: 4 }]);

    const personal = await callerFor().getBreakdown({
      ...baseInput,
      dimension: 'user',
      metric: 'requests',
      limit: 100,
    });
    expect(
      personal.breakdown.map(item => ({ key: item.key, label: item.label, value: item.value }))
    ).toEqual([{ key: user.id, label: user.id, value: 1 }]);
  });

  test('hides other members’ labels from an admin breakdown caller', async () => {
    const org = await createTestOrganization('Admin labels org', user.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: org.id,
      kilo_user_id: other.id,
      role: 'admin',
    });
    await usage({
      userNumericId: numericId(user),
      organizationNumericId: org.organization_numeric_id ?? null,
      requestCount: 2,
    });
    await usage({
      userNumericId: numericId(other),
      organizationNumericId: org.organization_numeric_id ?? null,
      requestCount: 3,
    });

    for (const scope of [
      { organizationId: org.id, viewAs: 'org-wide' as const },
      { organizationIds: [org.id] },
    ]) {
      const breakdown = await callerFor(other).getBreakdown({
        ...baseInput,
        ...scope,
        dimension: 'user',
        metric: 'requests',
        limit: 100,
      });
      expect(Object.fromEntries(breakdown.breakdown.map(item => [item.key, item.label]))).toEqual({
        [user.id]: user.id,
        [other.id]: other.google_user_email,
      });
    }
  });
});

describe('getTimeseries and getTable inline user labels', () => {
  async function setupOrgUsage() {
    const org = await createTestOrganization('Inline labels org', user.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: org.id,
      kilo_user_id: other.id,
      role: 'admin',
    });
    const organizationNumericId = org.organization_numeric_id ?? null;
    await insertUsageHourly({
      hour: HOUR_10,
      userNumericId: numericId(user),
      organizationNumericId,
      requestCount: 2,
    });
    await insertUsageHourly({
      hour: HOUR_10,
      userNumericId: numericId(other),
      organizationNumericId,
      requestCount: 3,
    });
    return org;
  }

  test('getTimeseries resolves inline labels only for org-wide user splits', async () => {
    const org = await setupOrgUsage();
    const userSplit = await callerFor().getTimeseries({
      ...baseInput,
      organizationId: org.id,
      viewAs: 'org-wide',
      metric: 'requests',
      splitBy: 'user',
    });
    expect(userSplit.users).toHaveLength(2);
    expect(userSplit.users).toEqual(
      expect.arrayContaining([
        { id: user.id, name: user.google_user_name, email: user.google_user_email },
        { id: other.id, name: other.google_user_name, email: other.google_user_email },
      ])
    );

    const modelSplit = await callerFor().getTimeseries({
      ...baseInput,
      organizationId: org.id,
      viewAs: 'org-wide',
      metric: 'requests',
      splitBy: 'model',
    });
    expect(modelSplit).not.toHaveProperty('users');

    const personal = await callerFor().getTimeseries({
      ...baseInput,
      metric: 'requests',
      splitBy: 'user',
    });
    expect(personal).not.toHaveProperty('users');
  });

  test('getTable resolves inline labels only for org-scoped user grouping', async () => {
    const org = await setupOrgUsage();
    const userGrouped = await callerFor().getTable({
      ...baseInput,
      organizationId: org.id,
      viewAs: 'org-wide',
      groupBy: ['user'],
    });
    expect(userGrouped.users).toHaveLength(2);
    expect(userGrouped.users).toEqual(
      expect.arrayContaining([
        { id: user.id, name: user.google_user_name, email: user.google_user_email },
        { id: other.id, name: other.google_user_name, email: other.google_user_email },
      ])
    );

    const modelGrouped = await callerFor().getTable({
      ...baseInput,
      organizationId: org.id,
      viewAs: 'org-wide',
      groupBy: ['model'],
    });
    expect(modelGrouped).not.toHaveProperty('users');

    const personal = await callerFor().getTable({
      ...baseInput,
      groupBy: ['user'],
    });
    expect(personal).not.toHaveProperty('users');
  });

  test('getTimeseries and getTable skip inline labels when includeUserLabels is false', async () => {
    const org = await setupOrgUsage();
    const timeseries = await callerFor().getTimeseries({
      ...baseInput,
      organizationId: org.id,
      viewAs: 'org-wide',
      metric: 'requests',
      splitBy: 'user',
      includeUserLabels: false,
    });
    expect(timeseries).not.toHaveProperty('users');

    const table = await callerFor().getTable({
      ...baseInput,
      organizationId: org.id,
      viewAs: 'org-wide',
      groupBy: ['user'],
      includeUserLabels: false,
    });
    expect(table).not.toHaveProperty('users');
  });

  test('non-owner callers only resolve their own user label inline', async () => {
    const org = await setupOrgUsage();
    const timeseries = await callerFor(other).getTimeseries({
      ...baseInput,
      organizationId: org.id,
      viewAs: 'org-wide',
      metric: 'requests',
      splitBy: 'user',
    });
    expect(timeseries.users).toEqual([
      { id: other.id, name: other.google_user_name, email: other.google_user_email },
    ]);

    const table = await callerFor(other).getTable({
      ...baseInput,
      organizationId: org.id,
      viewAs: 'org-wide',
      groupBy: ['user'],
    });
    expect(table.users).toEqual([
      { id: other.id, name: other.google_user_name, email: other.google_user_email },
    ]);
  });

  test('getDashboard resolves labels once instead of in each widget payload', async () => {
    const org = await setupOrgUsage();
    const dashboard = await callerFor().getDashboard({
      ...baseInput,
      organizationId: org.id,
      viewAs: 'org-wide',
      metric: 'requests',
      splitBy: 'user',
      tableGroupBy: ['user'],
      includeUserBreakdown: true,
    });

    expect(dashboard.users).toHaveLength(2);
    expect(dashboard.users).toEqual(
      expect.arrayContaining([
        { id: user.id, name: user.google_user_name, email: user.google_user_email },
        { id: other.id, name: other.google_user_name, email: other.google_user_email },
      ])
    );
    expect(dashboard.timeseries).not.toHaveProperty('users');
    expect(dashboard.table).not.toHaveProperty('users');
  });

  test.each([
    {
      name: 'the user breakdown',
      input: { includeUserBreakdown: true },
      widget: 'userBreakdown' as const,
    },
    {
      name: 'the user-split timeseries',
      input: { includeUserBreakdown: false, metric: 'requests' as const, splitBy: 'user' as const },
      widget: 'timeseries' as const,
    },
    {
      name: 'the user-grouped table',
      input: { includeUserBreakdown: false, tableGroupBy: ['user' as const] },
      widget: 'table' as const,
    },
  ])('getDashboard resolves labels when only $name supplies users', async ({ input, widget }) => {
    const org = await setupOrgUsage();
    const dashboard = await callerFor().getDashboard({
      ...baseInput,
      organizationId: org.id,
      viewAs: 'org-wide',
      ...input,
    });

    expect(dashboard.users).toHaveLength(2);
    expect(dashboard.users).toEqual(
      expect.arrayContaining([
        { id: user.id, name: user.google_user_name, email: user.google_user_email },
        { id: other.id, name: other.google_user_name, email: other.google_user_email },
      ])
    );
    if (widget === 'userBreakdown') {
      expect(dashboard.userBreakdown?.breakdown).toHaveLength(2);
    } else if (widget === 'timeseries') {
      expect(dashboard.timeseries).toBeDefined();
      expect(dashboard.timeseries).not.toHaveProperty('users');
    } else {
      expect(dashboard.table).toBeDefined();
      expect(dashboard.table).not.toHaveProperty('users');
    }
  });
});

describe('resolveOrgUsers', () => {
  async function createChildOrganization(name: string, parentId: string) {
    const child = await createTestOrganization(name, user.id, 0);
    await db
      .update(organizations)
      .set({ parent_organization_id: parentId })
      .where(eq(organizations.id, child.id));
    return child;
  }

  function legacyId(testUser: TestUser): string {
    return `oauth/google:google-${testUser.id}`;
  }

  function resolvedUser(testUser: TestUser, id = testUser.id) {
    return { id, name: testUser.google_user_name, email: testUser.google_user_email };
  }

  test('returns current child members and former child members who still belong to its parent', async () => {
    const parent = await createTestOrganization('Parent', user.id, 0);
    const child = await createChildOrganization('Selected child', parent.id);
    const currentMember = await insertTestUserAndGoogleAuth({ google_user_name: 'Current member' });
    const formerMember = await insertTestUserAndGoogleAuth({ google_user_name: 'Former member' });
    await db.insert(organization_memberships).values([
      { organization_id: child.id, kilo_user_id: currentMember.id, role: 'member' },
      { organization_id: parent.id, kilo_user_id: formerMember.id, role: 'member' },
      { organization_id: parent.id, kilo_user_id: other.id, role: 'billing_manager' },
    ]);
    await db.insert(organization_membership_removals).values({
      organization_id: child.id,
      kilo_user_id: formerMember.id,
      previous_role: 'member',
    });

    await expect(
      callerFor(other).resolveOrgUsers({
        organizationIds: [child.id],
        userIds: [
          currentMember.id,
          legacyId(formerMember),
          formerMember.id,
          legacyId(currentMember),
        ],
      })
    ).resolves.toEqual({
      users: [
        resolvedUser(currentMember),
        resolvedUser(formerMember, legacyId(formerMember)),
        resolvedUser(formerMember),
        resolvedUser(currentMember, legacyId(currentMember)),
      ],
    });
    await expect(
      callerFor().resolveOrgUsers({
        organizationIds: [child.id],
        userIds: [legacyId(formerMember)],
      })
    ).resolves.toEqual({ users: [resolvedUser(formerMember, legacyId(formerMember))] });
  });

  test('requires a removal from a selected child and current membership in its own parent', async () => {
    const firstParent = await createTestOrganization('First parent', user.id, 0);
    const secondParent = await createTestOrganization('Second parent', user.id, 0);
    const firstChild = await createChildOrganization('First selected child', firstParent.id);
    const secondChild = await createChildOrganization('Second selected child', secondParent.id);
    const sibling = await createChildOrganization('Unselected sibling', firstParent.id);
    const parentOnly = await insertTestUserAndGoogleAuth();
    const removedFromSibling = await insertTestUserAndGoogleAuth();
    const wrongParent = await insertTestUserAndGoogleAuth();
    const formerMember = await insertTestUserAndGoogleAuth();
    await db.insert(organization_memberships).values([
      { organization_id: firstParent.id, kilo_user_id: parentOnly.id, role: 'member' },
      { organization_id: firstParent.id, kilo_user_id: removedFromSibling.id, role: 'member' },
      { organization_id: secondParent.id, kilo_user_id: wrongParent.id, role: 'member' },
    ]);
    await db.insert(organization_membership_removals).values([
      { organization_id: sibling.id, kilo_user_id: removedFromSibling.id, previous_role: 'member' },
      { organization_id: firstChild.id, kilo_user_id: wrongParent.id, previous_role: 'member' },
      { organization_id: firstChild.id, kilo_user_id: formerMember.id, previous_role: 'member' },
    ]);

    await expect(
      callerFor().resolveOrgUsers({
        organizationIds: [firstChild.id, secondChild.id],
        userIds: [parentOnly, removedFromSibling, wrongParent, formerMember].flatMap(member => [
          member.id,
          legacyId(member),
        ]),
      })
    ).resolves.toEqual({ users: [] });
  });

  test('does not resolve a former member through a deleted parent', async () => {
    const parent = await createTestOrganization('Deleted parent', other.id, 0);
    const child = await createChildOrganization('Live child', parent.id);
    const formerMember = await insertTestUserAndGoogleAuth();
    await db.insert(organization_memberships).values({
      organization_id: parent.id,
      kilo_user_id: formerMember.id,
      role: 'member',
    });
    await db.insert(organization_membership_removals).values({
      organization_id: child.id,
      kilo_user_id: formerMember.id,
      previous_role: 'member',
    });
    const input = {
      organizationIds: [child.id],
      userIds: [formerMember.id, legacyId(formerMember)],
    };
    await expect(callerFor().resolveOrgUsers(input)).resolves.toEqual({
      users: [resolvedUser(formerMember), resolvedUser(formerMember, legacyId(formerMember))],
    });

    await db.update(organizations).set({ deleted_at: NOW }).where(eq(organizations.id, parent.id));

    await expect(callerFor().resolveOrgUsers(input)).resolves.toEqual({ users: [] });
  });

  test.each(['admin', 'member'] as const)(
    'returns only the caller when they are an owner in one org but %s in another',
    async role => {
      const parent = await createTestOrganization('Parent', user.id, 0);
      const child = await createChildOrganization('Selected child', parent.id);
      const anotherOrg = await createTestOrganization('Another selected org', other.id, 0);
      const formerMember = await insertTestUserAndGoogleAuth();
      await db.insert(organization_memberships).values([
        { organization_id: anotherOrg.id, kilo_user_id: user.id, role },
        { organization_id: parent.id, kilo_user_id: formerMember.id, role: 'member' },
      ]);
      await db.insert(organization_membership_removals).values({
        organization_id: child.id,
        kilo_user_id: formerMember.id,
        previous_role: 'member',
      });

      await expect(
        callerFor().resolveOrgUsers({
          organizationIds: [child.id, anotherOrg.id],
          userIds: [user.id, other.id, formerMember.id, legacyId(formerMember)],
        })
      ).resolves.toEqual({ users: [resolvedUser(user)] });
    }
  );

  test('requires access to every selected organization', async () => {
    const org = await createTestOrganization('Caller organization', user.id, 0);
    const inaccessibleOrg = await createTestOrganization('Inaccessible organization', other.id, 0);

    await expect(
      callerFor().resolveOrgUsers({
        organizationIds: [org.id, inaccessibleOrg.id],
        userIds: [user.id],
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('does not use legacy aliases for self-only lookups', async () => {
    const parent = await createTestOrganization('Parent', user.id, 0);
    const child = await createChildOrganization('Selected child', parent.id);
    const formerMember = await insertTestUserAndGoogleAuth();
    const viewer = await insertTestUser({ id: legacyId(formerMember) });
    await db.insert(organization_memberships).values([
      { organization_id: parent.id, kilo_user_id: viewer.id, role: 'admin' },
      { organization_id: parent.id, kilo_user_id: formerMember.id, role: 'member' },
    ]);
    await db.insert(organization_membership_removals).values({
      organization_id: child.id,
      kilo_user_id: formerMember.id,
      previous_role: 'member',
    });

    await expect(
      callerFor(viewer).resolveOrgUsers({ organizationIds: [child.id], userIds: [viewer.id] })
    ).resolves.toEqual({ users: [] });
  });

  test.each(['owner', 'billing_manager'] as const)(
    'preloads visible members when userIds is omitted for %s callers',
    async role => {
      const parent = await createTestOrganization('Preload parent', user.id, 0);
      const child = await createChildOrganization('Preload child', parent.id);
      if (role === 'billing_manager') {
        await db
          .update(organization_memberships)
          .set({ role })
          .where(
            and(
              eq(organization_memberships.organization_id, child.id),
              eq(organization_memberships.kilo_user_id, user.id)
            )
          );
      }
      const currentMember = await insertTestUserAndGoogleAuth({ google_user_name: 'Current' });
      const formerMember = await insertTestUserAndGoogleAuth({ google_user_name: 'Former' });
      const unrelated = await insertTestUserAndGoogleAuth({ google_user_name: 'Unrelated' });
      await db.insert(organization_memberships).values([
        { organization_id: child.id, kilo_user_id: currentMember.id, role: 'member' },
        { organization_id: parent.id, kilo_user_id: formerMember.id, role: 'member' },
      ]);
      await db.insert(organization_membership_removals).values({
        organization_id: child.id,
        kilo_user_id: formerMember.id,
        previous_role: 'member',
      });

      const result = await callerFor().resolveOrgUsers({ organizationIds: [child.id] });

      expect(result.users).toEqual(
        expect.arrayContaining([
          resolvedUser(user),
          resolvedUser(currentMember),
          resolvedUser(formerMember),
        ])
      );
      expect(result.users).toHaveLength(3);
      expect(result.users.map(member => member.id)).not.toContain(unrelated.id);
    }
  );

  test.each(['admin', 'member'] as const)(
    'preloads only the caller when userIds is omitted for %s callers',
    async role => {
      const org = await createTestOrganization('Preload self org', other.id, 0);
      await db.insert(organization_memberships).values({
        organization_id: org.id,
        kilo_user_id: user.id,
        role,
      });

      await expect(callerFor().resolveOrgUsers({ organizationIds: [org.id] })).resolves.toEqual({
        users: [resolvedUser(user)],
      });
    }
  );

  test('preload does not return legacy alias ids when userIds is omitted', async () => {
    const org = await createTestOrganization('Preload alias org', user.id, 0);
    const member = await insertTestUserAndGoogleAuth();
    await db.insert(organization_memberships).values({
      organization_id: org.id,
      kilo_user_id: member.id,
      role: 'member',
    });

    const result = await callerFor().resolveOrgUsers({ organizationIds: [org.id] });

    expect(result.users).toEqual(
      expect.arrayContaining([resolvedUser(user), resolvedUser(member)])
    );
    expect(result.users).toHaveLength(2);
    expect(result.users.map(entry => entry.id)).not.toContain(legacyId(member));
  });

  test('caps an omitted-userIds preload at the lookup limit', async () => {
    const org = await createTestOrganization('Preload cap org', user.id, 0);
    const members = Array.from({ length: 1_000 }, (_, index) => ({
      id: `preload-cap-user-${index}`,
      google_user_email: `preload-cap-user-${index}@example.test`,
      google_user_name: `Cap user ${index}`,
    }));
    for (let index = 0; index < members.length; index += 250) {
      await db
        .insert(kilocode_users)
        .values(members.slice(index, index + 250).map(member => defineTestUserInsert(member)));
    }
    await db.insert(organization_memberships).values(
      members.map(member => ({
        organization_id: org.id,
        kilo_user_id: member.id,
        role: 'member' as const,
      }))
    );

    const result = await callerFor().resolveOrgUsers({ organizationIds: [org.id] });

    expect(result.users).toHaveLength(1_000);
  });
});

describe('query failures', () => {
  const originalTimeout = process.env.USAGE_QUERY_TIMEOUT_USER_MS;

  afterEach(() => {
    if (originalTimeout === undefined) delete process.env.USAGE_QUERY_TIMEOUT_USER_MS;
    else process.env.USAGE_QUERY_TIMEOUT_USER_MS = originalTimeout;
  });

  test('a statement timeout surfaces a generic error and logs it without the database message', async () => {
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    process.env.USAGE_QUERY_TIMEOUT_USER_MS = '200';

    // Another connection holds the table, so the usage statement waits for its lock until it times out.
    await db.transaction(async tx => {
      await tx.execute(sql`LOCK TABLE usage_hourly IN ACCESS EXCLUSIVE MODE`);
      await expect(callerFor().getSummary(baseInput)).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Usage data temporarily unavailable',
      });
    });

    const entries = errorLog.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(entries).toEqual([
      expect.objectContaining({
        type: 'usage_query_error',
        route: 'usageAnalytics.getSummary',
        queryLabel: 'summary',
        scope: 'user',
        reason: 'timeout',
      }),
    ]);
    expect(entries[0]).not.toHaveProperty('message');
  });
});

describe('getDashboard read scope', () => {
  test('reuses the active read scope so widgets inherit its deadline and lookup cache', async () => {
    await usage();

    await withUsageReadScope(
      async () => {
        const scope = currentUsageReadScope();
        const result = await callerFor().getDashboard(baseInput);

        expect(result.errors).toBeUndefined();
        expect(result.summary.requestCount).toBe(1);
        expect(currentUsageReadScope()).toBe(scope);
        expect(scope!.size).toBeGreaterThan(0);
      },
      { deadlineAt: Date.parse(NOW) + 1500 }
    );
  });

  test('does not escape an elapsed active read scope deadline', async () => {
    await usage();

    const result = await withUsageReadScope(() => callerFor().getDashboard(baseInput), {
      deadlineAt: Date.parse(NOW),
    });

    expect(result.summary.requestCount).toBe(0);
    expect(result.errors).toMatchObject({
      summary: { code: 'TIMEOUT' },
      featureBreakdown: { code: 'TIMEOUT' },
      modelBreakdown: { code: 'TIMEOUT' },
      projectBreakdown: { code: 'TIMEOUT' },
      benchmarkCharges: { code: 'TIMEOUT' },
    });
  });

  test('skips opted-out widgets instead of querying them', async () => {
    await usage();

    const result = await withUsageReadScope(
      () =>
        callerFor().getDashboard({
          ...baseInput,
          includeProjectBreakdown: false,
          includeBenchmarkCharges: false,
        }),
      { deadlineAt: Date.parse(NOW) }
    );

    expect(result.errors).toMatchObject({
      summary: { code: 'TIMEOUT' },
      featureBreakdown: { code: 'TIMEOUT' },
      modelBreakdown: { code: 'TIMEOUT' },
    });
    expect(result.errors).not.toHaveProperty('projectBreakdown');
    expect(result.errors).not.toHaveProperty('benchmarkCharges');
  });
});

describe('input validation', () => {
  const makeValues = (n: number) => Array.from({ length: n }, (_, i) => `value-${i}`);
  const FILTER_KEYS = [
    'features',
    'models',
    'autoModels',
    'modes',
    'userIds',
    'providers',
    'inferenceProviders',
    'projects',
    'excludedFeatures',
    'excludedModels',
    'excludedAutoModels',
    'excludedModes',
    'excludedUserIds',
    'excludedProviders',
    'excludedInferenceProviders',
    'excludedProjects',
  ] as const;

  test('cost source defaults to billable cost and rejects arbitrary values', () => {
    expect(UsageAnalyticsFiltersSchema.parse(baseInput).costSource).toBe('cost');
    expect(
      UsageAnalyticsFiltersSchema.parse({ ...baseInput, costSource: 'market' }).costSource
    ).toBe('market');
    expect(
      CostSourceSchema.safeParse('cost_microdollars); DROP TABLE usage_hourly; --').success
    ).toBe(false);
  });

  test.each(FILTER_KEYS)('caps %s element count at the boundary', key => {
    expect(
      UsageAnalyticsFiltersSchema.safeParse({ ...baseInput, [key]: makeValues(MAX_FILTER_VALUES) })
        .success
    ).toBe(true);

    const rejected = UsageAnalyticsFiltersSchema.safeParse({
      ...baseInput,
      [key]: makeValues(MAX_FILTER_VALUES + 1),
    });
    expect(rejected.success).toBe(false);
    expect(rejected.error?.issues).toEqual([
      expect.objectContaining({ code: 'too_big', path: [key] }),
    ]);
  });

  test.each(FILTER_KEYS)('caps %s value length at the boundary', key => {
    expect(
      UsageAnalyticsFiltersSchema.safeParse({
        ...baseInput,
        [key]: ['x'.repeat(MAX_FILTER_VALUE_LENGTH)],
      }).success
    ).toBe(true);

    const rejected = UsageAnalyticsFiltersSchema.safeParse({
      ...baseInput,
      [key]: ['x'.repeat(MAX_FILTER_VALUE_LENGTH + 1)],
    });
    expect(rejected.success).toBe(false);
    expect(rejected.error?.issues).toEqual([
      expect.objectContaining({ code: 'too_big', path: [key, 0] }),
    ]);
  });

  test('caps organizationIds at the scope limit', () => {
    const makeIds = (n: number) =>
      Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);

    expect(
      UsageAnalyticsFiltersSchema.safeParse({
        ...baseInput,
        organizationIds: makeIds(MAX_SCOPE_ORGANIZATION_IDS),
      }).success
    ).toBe(true);
    expect(
      UsageAnalyticsFiltersSchema.safeParse({
        ...baseInput,
        organizationIds: makeIds(MAX_SCOPE_ORGANIZATION_IDS + 1),
      }).success
    ).toBe(false);
  });

  test('allows organization only as a breakdown dimension', () => {
    const breakdown = { ...baseInput, dimension: 'organization', metric: 'cost' };

    expect(BreakdownInputSchema.safeParse(breakdown).success).toBe(true);
    expect(
      TimeseriesInputSchema.safeParse({ ...baseInput, metric: 'cost', splitBy: 'organization' })
        .success
    ).toBe(false);
    expect(TableInputSchema.safeParse({ ...baseInput, groupBy: ['organization'] }).success).toBe(
      false
    );
  });

  test('allows organization breakdown limits up to the scope cap and others up to 100', () => {
    const breakdown = { ...baseInput, dimension: 'organization', metric: 'cost' };

    expect(
      BreakdownInputSchema.safeParse({ ...breakdown, limit: MAX_SCOPE_ORGANIZATION_IDS }).success
    ).toBe(true);
    expect(
      BreakdownInputSchema.safeParse({ ...breakdown, limit: MAX_SCOPE_ORGANIZATION_IDS + 1 })
        .success
    ).toBe(false);
    expect(
      BreakdownInputSchema.safeParse({ ...breakdown, dimension: 'model', limit: 100 }).success
    ).toBe(true);
    expect(
      BreakdownInputSchema.safeParse({ ...breakdown, dimension: 'model', limit: 101 }).success
    ).toBe(false);
  });

  test('caps groupBy at three dimensions', () => {
    expect(
      TableInputSchema.safeParse({
        ...baseInput,
        groupBy: ['provider', 'inferenceProvider', 'project'],
      }).success
    ).toBe(true);
    expect(
      TableInputSchema.safeParse({
        ...baseInput,
        groupBy: ['provider', 'inferenceProvider', 'project', 'feature'],
      }).success
    ).toBe(false);
  });

  test('bounds the timeseries window per granularity', () => {
    const accepts = (granularity: string, startDate: string) =>
      TimeseriesInputSchema.safeParse({
        ...baseInput,
        metric: 'cost',
        granularity,
        startDate,
        endDate: '2026-01-01T00:00:00.000Z',
      }).success;

    expect(accepts('hour', '2025-10-01T00:00:00.000Z')).toBe(true);
    expect(accepts('hour', '2025-01-01T00:00:00.000Z')).toBe(false);
    expect(accepts('day', '2025-01-01T00:00:00.000Z')).toBe(true);
    expect(accepts('day', '2020-01-01T00:00:00.000Z')).toBe(false);
    expect(accepts('month', '2020-01-01T00:00:00.000Z')).toBe(true);
    expect(accepts('month', '2000-01-01T00:00:00.000Z')).toBe(false);
  });

  test('refuses a timeseries answer past the row cap', () => {
    expect(() => assertTimeseriesRowLimit(TIMESERIES_QUERY_LIMIT - 1)).not.toThrow();
    expect(() => assertTimeseriesRowLimit(TIMESERIES_QUERY_LIMIT)).toThrow('Too many data points');
  });

  test('requires an ordered date window on every procedure', async () => {
    const unordered = {
      ...baseInput,
      startDate: baseInput.endDate,
      endDate: baseInput.startDate,
    };

    await expect(callerFor().getSummary(unordered)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(callerFor().getTimeseries({ ...unordered, metric: 'cost' })).rejects.toMatchObject(
      { code: 'BAD_REQUEST' }
    );
    await expect(
      callerFor().getBreakdown({ ...unordered, dimension: 'model', metric: 'cost' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(callerFor().getTable({ ...unordered, groupBy: [] })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  test('equal start and end widen to the containing bucket', async () => {
    await usage({ requestCount: 3 });
    const instant = {
      startDate: '2026-11-10T10:00:00.000Z',
      endDate: '2026-11-10T10:00:00.000Z',
    };

    // A day window spans the whole UTC day; an hour window is exact and empty.
    await expect(summaryRequests({ ...instant, granularity: 'day' })).resolves.toBe(3);
    await expect(summaryRequests({ ...instant, granularity: 'month' })).resolves.toBe(3);
    await expect(summaryRequests({ ...instant, granularity: 'hour' })).resolves.toBe(0);
  });
});
