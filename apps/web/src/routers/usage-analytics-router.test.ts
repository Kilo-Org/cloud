import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';

import {
  organization_membership_removals,
  organization_memberships,
  organizations,
  routing_usage_hourly_hours,
  usage_hourly_hours,
} from '@kilocode/db/schema';
import {
  ROUTING_OUTCOME_CODES,
  SUBTASK_TYPE_CODES,
  TASK_TYPE_CODES,
} from '@kilocode/usage-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  insertTestUser,
  insertTestUserAndGoogleAuth,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import { ROUTING_CLASSIFIER_MODEL } from '@/lib/usage-analytics/routing-usage-cohort';
import {
  insertUsageHourly,
  insertRoutingUsageHourly,
  recordUsageHours,
  type RoutingUsageHourlyFixture,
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

const createCaller = createCallerFactory(usageAnalyticsRouter);

type TestUser = Awaited<ReturnType<typeof insertTestUser>>;

// 'Now' for coverage: every hour from the rollup start up to 12:00 is built.
const NOW = '2026-12-15T12:30:00.000Z';
const BUILT_FROM = '2026-11-01T00:00:00.000Z';
const BUILT_UNTIL = '2026-12-15T12:00:00.000Z';

const HOUR_10 = '2026-11-10T10:00:00.000Z';
const HOUR_11 = '2026-11-10T11:00:00.000Z';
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

async function usageInBothRollups(overrides: Partial<RoutingUsageHourlyFixture> = {}) {
  const fixture = {
    hour: HOUR_10,
    userNumericId: numericId(user),
    autoModel: 'kilo-auto/efficient',
    ...overrides,
  };
  await insertUsageHourly(fixture);
  await insertRoutingUsageHourly(fixture);
}

async function recordRoutingHourComparison(hour: string, rows: number, matches = true) {
  await db.insert(routing_usage_hourly_hours).values({
    hour,
    rows,
    general_usage_built_at: sql`(SELECT built_at FROM ${usage_hourly_hours} WHERE hour = ${hour})`,
    general_usage_matches: matches,
  });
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
  test('reports the built window', async () => {
    await expect(callerFor().getCoverage()).resolves.toEqual({
      startDate: BUILT_FROM,
      endDate: BUILT_UNTIL,
      historyIncomplete: false,
    });
  });

  test('starts after the latest missing hour', async () => {
    await db.execute(sql`DELETE FROM usage_hourly_hours WHERE hour = '2026-11-20T05:00:00Z'`);

    await expect(callerFor().getCoverage()).resolves.toMatchObject({
      startDate: '2026-11-20T06:00:00.000Z',
      endDate: BUILT_UNTIL,
    });
  });

  test('is null before any hour is built', async () => {
    await db.delete(usage_hourly_hours).where(sql`true`);

    await expect(callerFor().getCoverage()).resolves.toEqual({
      startDate: null,
      endDate: null,
      historyIncomplete: true,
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
    await expect(callerFor().getCoverage()).resolves.toMatchObject({ endDate: BUILT_UNTIL });
    await recordUsageHours(BUILT_UNTIL, '2026-12-15T13:00:00.000Z');

    await expect(callerFor().getCoverage()).resolves.toMatchObject({ endDate: BUILT_UNTIL });

    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(NOW) + 6 * 60 * 1000);
    await expect(callerFor().getCoverage()).resolves.toMatchObject({
      endDate: '2026-12-15T13:00:00.000Z',
    });
  });
});

describe('coverage clamping', () => {
  test('does not count hours after the latest recorded hour', async () => {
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
      dataAvailableSince: null,
    });
    await expect(
      callerFor().getBreakdown({ ...input, dimension: 'model', metric: 'cost' })
    ).resolves.toEqual({
      breakdown: [],
      totalValue: 0,
      effectiveGranularity: 'day',
      dataAvailableSince: null,
    });
    await expect(callerFor().getTable({ ...input, groupBy: ['model'] })).resolves.toEqual({
      rows: [],
      effectiveGranularity: 'day',
      dataAvailableSince: null,
    });
  });

  test('returns empty results when nothing is built', async () => {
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

  test('refuses any window for an existing account when nothing is built', async () => {
    await db.delete(usage_hourly_hours).where(sql`true`);

    await expect(callerFor().getSummary(baseInput)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining('No usage history is available yet'),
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

describe('model dimension', () => {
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

describe('task and subtask groupings', () => {
  const firstHour = '2026-11-10 10:00:00';
  const secondHour = '2026-11-10 11:00:00';
  const date = '2026-11-10';
  const implementation = TASK_TYPE_CODES.implementation;
  const development = SUBTASK_TYPE_CODES.feature_development;

  beforeEach(async () => {
    const model = 'served/model';
    await usageInBothRollups({
      taskType: implementation,
      subtaskType: development,
      requestCount: 2,
      cost: 20,
      marketCost: 40,
      model,
    });
    await usageInBothRollups({
      hour: HOUR_11,
      taskType: implementation,
      subtaskType: development,
      requestCount: 3,
      cost: 30,
      marketCost: 70,
      model,
    });
    await usageInBothRollups({
      taskType: implementation,
      subtaskType: null,
      cost: 4,
      marketCost: 8,
      model,
    });
    await usageInBothRollups({
      taskType: null,
      subtaskType: SUBTASK_TYPE_CODES.bug_fixing,
      cost: 9,
      marketCost: 18,
      model,
    });
    await usageInBothRollups({ cost: 6, marketCost: 12, model });
    await usageInBothRollups({
      taskType: 32_767,
      subtaskType: 32_767,
      cost: 7,
      marketCost: 14,
      model,
    });
    await usageInBothRollups({
      taskType: implementation,
      subtaskType: development,
      cost: 5,
      marketCost: 10,
      model: 'other/model',
    });
    await usageInBothRollups({
      taskType: implementation,
      subtaskType: development,
      requestCount: 100,
      cost: 1000,
      userNumericId: numericId(other),
      model,
    });
    await recordRoutingHourComparison(HOUR_10, 7);
    await recordRoutingHourComparison(HOUR_11, 1);
  });

  test.each([
    {
      granularity: 'hour',
      costSource: 'cost',
      expected: [
        [secondHour, 'implementation', 'feature_development', 'served/model', 3, 30],
        [firstHour, 'implementation', 'feature_development', 'served/model', 2, 20],
        [firstHour, 'unknown', 'unknown', 'served/model', 2, 13],
        [firstHour, 'unknown', 'bug_fixing', 'served/model', 1, 9],
        [firstHour, 'implementation', 'feature_development', 'other/model', 1, 5],
        [firstHour, 'implementation', 'unknown', 'served/model', 1, 4],
      ],
    },
    {
      granularity: 'day',
      costSource: 'market',
      expected: [
        [date, 'implementation', 'feature_development', 'served/model', 5, 110],
        [date, 'unknown', 'unknown', 'served/model', 2, 26],
        [date, 'unknown', 'bug_fixing', 'served/model', 1, 18],
        [date, 'implementation', 'feature_development', 'other/model', 1, 10],
        [date, 'implementation', 'unknown', 'served/model', 1, 8],
      ],
    },
  ] as const)(
    'reconciles $granularity $costSource across two task dimensions and a model',
    async ({ granularity, costSource, expected }) => {
      const input = { ...baseInput, granularity, costSource };
      const { rows, dataAvailableSince } = await callerFor().getTable({
        ...input,
        groupBy: ['taskType', 'subtaskType', 'model'],
      });
      expect(dataAvailableSince).toBeNull();

      expect(
        rows.map(row => [
          row.datetime,
          row.dimensions.taskType,
          row.dimensions.subtaskType,
          row.dimensions.model,
          row.requestCount,
          row.costMicrodollars,
        ])
      ).toEqual(expected);

      const { requestCount, costMicrodollars } = await callerFor().getSummary(input);
      expect(rows.reduce((sum, row) => sum + row.requestCount, 0)).toBe(requestCount);
      expect(rows.reduce((sum, row) => sum + row.costMicrodollars, 0)).toBe(costMicrodollars);
    }
  );

  test('uses the same labels in split series and a single-dimension breakdown', async () => {
    await expect(
      callerFor().getTimeseries({
        ...baseInput,
        metric: 'requests',
        splitBy: 'taskType',
      })
    ).resolves.toEqual({
      timeseries: [
        { datetime: date, label: 'implementation', value: 7 },
        { datetime: date, label: 'unknown', value: 3 },
      ],
      effectiveGranularity: 'day',
      dataAvailableSince: null,
    });
    await expect(breakdownOf('subtaskType')).resolves.toEqual({
      feature_development: 6,
      unknown: 3,
      bug_fixing: 1,
    });
  });
});

test('task groupings preserve filtered totals when routing parity is missing or stale', async () => {
  const hour12 = '2026-11-10T12:00:00.000Z';
  const hour13 = '2026-11-10T13:00:00.000Z';
  const hour14 = '2026-11-10T14:00:00.000Z';
  const hour15 = '2026-11-10T15:00:00.000Z';
  const hour16 = '2026-11-10T16:00:00.000Z';
  const requestedModel = 'requested/model';
  const model = { requestedModel, model: 'served/model' };
  const routed = { ...model, taskType: TASK_TYPE_CODES.implementation };

  await usage({ ...model, cost: 10, marketCost: 25 });
  await usageInBothRollups({
    ...routed,
    hour: HOUR_11,
    autoModel: 'kilo-auto/custom/router',
    routingOutcome: ROUTING_OUTCOME_CODES.fallback,
    requestCount: 2,
    cost: 20,
    marketCost: 51,
  });
  await usage({ ...model, hour: HOUR_11, cost: 11, marketCost: 24 });
  await usageInBothRollups({
    ...routed,
    hour: hour12,
    requestCount: 3,
    cost: 30,
    marketCost: 60,
  });
  await usageInBothRollups({
    ...routed,
    hour: hour13,
    requestCount: 4,
    cost: 40,
    marketCost: 90,
  });
  await usage({ ...model, hour: hour14, requestCount: 5, cost: 50, marketCost: 105 });
  await usageInBothRollups({
    ...routed,
    hour: hour16,
    requestCount: 6,
    cost: 60,
    marketCost: 131,
  });
  await usage({ model: 'excluded/model', requestCount: 100, cost: 1000 });
  await usageInBothRollups({
    ...routed,
    hour: HOUR_11,
    model: 'excluded/model',
    requestedModel: 'excluded/model',
    requestCount: 100,
    cost: 1000,
  });

  await recordRoutingHourComparison(HOUR_11, 2);
  await recordRoutingHourComparison(hour13, 1, false);
  await recordRoutingHourComparison(hour14, 0);
  await recordRoutingHourComparison(hour15, 0);
  await recordRoutingHourComparison(hour16, 1);
  await usage({
    ...model,
    hour: hour16,
    autoModel: 'kilo-auto/efficient',
    cost: 9,
    marketCost: 16,
  });
  await db
    .update(usage_hourly_hours)
    .set({ built_at: sql`${usage_hourly_hours.built_at} + interval '1 microsecond'` })
    .where(eq(usage_hourly_hours.hour, hour16));

  const cases = [
    { costSource: 'cost', knownCost: 20, unknownCost: 210 },
    { costSource: 'market', knownCost: 51, unknownCost: 451 },
  ] as const;
  for (const { costSource, knownCost, unknownCost } of cases) {
    const input = { ...baseInput, models: [requestedModel], costSource };
    const { rows } = await callerFor().getTable({
      ...input,
      groupBy: ['model', 'taskType'],
    });
    expect(rows).toMatchObject([
      {
        dimensions: { model: requestedModel, taskType: 'unknown' },
        requestCount: 21,
        costMicrodollars: unknownCost,
      },
      {
        dimensions: { model: requestedModel, taskType: 'implementation' },
        requestCount: 2,
        costMicrodollars: knownCost,
      },
    ]);
    await expect(callerFor().getTable({ ...input, groupBy: ['model'] })).resolves.toMatchObject({
      rows: [
        {
          dimensions: { model: requestedModel },
          requestCount: 23,
          costMicrodollars: knownCost + unknownCost,
        },
      ],
    });
  }

  await expect(
    callerFor().getTimeseries({
      ...baseInput,
      models: [requestedModel],
      costSource: 'market',
      metric: 'costPerRequest',
      splitBy: 'taskType',
    })
  ).resolves.toMatchObject({
    timeseries: [
      { label: 'implementation', value: 51 / 2 },
      { label: 'unknown', value: 451 / 21 },
    ],
  });
});

test('an aliasless classifier at a compatible hour contributes its measures once', async () => {
  await usageInBothRollups({
    autoModel: null,
    model: ROUTING_CLASSIFIER_MODEL,
    cost: 15,
  });
  await usage({ model: null, requestCount: 2, cost: 4 });
  await recordRoutingHourComparison(HOUR_10, 1);

  const result = await callerFor().getTable({ ...baseInput, groupBy: ['taskType', 'model'] });
  expect(result.rows).toMatchObject([
    {
      dimensions: { taskType: 'unknown', model: ROUTING_CLASSIFIER_MODEL },
      requestCount: 1,
      costMicrodollars: 15,
    },
    { dimensions: { taskType: 'unknown', model: 'unknown' }, requestCount: 2, costMicrodollars: 4 },
  ]);
});

describe('breakdown and table limits', () => {
  test('default subtask breakdown includes every label and the least-used unknown group', async () => {
    for (const subtaskType of Object.values(SUBTASK_TYPE_CODES)) {
      await usageInBothRollups({ subtaskType, requestCount: 2, cost: 10 });
    }
    await usageInBothRollups({ cost: 1 });
    await recordRoutingHourComparison(HOUR_10, Object.keys(SUBTASK_TYPE_CODES).length + 1);

    const result = await callerFor().getBreakdown({
      ...baseInput,
      dimension: 'subtaskType',
      metric: 'cost',
    });

    expect(result.breakdown.map(item => item.key).sort()).toEqual(
      [...Object.keys(SUBTASK_TYPE_CODES), 'unknown'].sort()
    );
    expect(result.totalValue).toBe((await callerFor().getSummary(baseInput)).costMicrodollars);
    expect(result.dataAvailableSince).toBeNull();
  });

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

  test('include-orgs reads all of the caller usage', async () => {
    await expect(summaryRequests({ personalScope: 'include-orgs' })).resolves.toBe(135);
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

  test('task breakdowns retain the requested organization and user scope', async () => {
    const routed = { hour: HOUR_11, taskType: TASK_TYPE_CODES.implementation };
    await usageInBothRollups({
      ...routed,
      organizationNumericId: orgA.organization_numeric_id,
      requestCount: 4,
      cost: 40,
    });
    await usageInBothRollups({
      ...routed,
      organizationNumericId: orgA.organization_numeric_id,
      userNumericId: numericId(other),
      requestCount: 16,
      cost: 160,
    });
    await usageInBothRollups({
      ...routed,
      organizationNumericId: orgB.organization_numeric_id,
      requestCount: 32,
      cost: 320,
    });
    await recordRoutingHourComparison(HOUR_11, 3);

    const input = { ...baseInput, organizationId: orgA.id };
    await expect(callerFor().getTable({ ...input, groupBy: ['taskType'] })).resolves.toMatchObject({
      rows: [
        { dimensions: { taskType: 'implementation' }, requestCount: 4 },
        { dimensions: { taskType: 'unknown' }, requestCount: 2 },
      ],
    });
    await expect(
      callerFor().getTable({
        ...input,
        groupBy: ['taskType'],
        viewAs: 'org-wide',
      })
    ).resolves.toMatchObject({
      rows: [
        { dimensions: { taskType: 'implementation' }, requestCount: 20 },
        { dimensions: { taskType: 'unknown' }, requestCount: 10 },
      ],
    });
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
    const { rows } = await callerFor().getTable({
      ...baseInput,
      organizationIds: [orgA.id, orgB.id],
      groupBy: ['user'],
    });

    expect(Object.fromEntries(rows.map(row => [row.dimensions.user, row.requestCount]))).toEqual({
      [user.id]: 6,
      [other.id]: 8,
    });
  });

  describe('authorization', () => {
    const procedures = {
      getSummary: (input: Record<string, unknown>, as: TestUser = user) =>
        callerFor(as).getSummary({ ...baseInput, ...input }),
      getTimeseries: (input: Record<string, unknown>, as: TestUser = user) =>
        callerFor(as).getTimeseries({
          ...baseInput,
          metric: 'cost',
          splitBy: 'taskType',
          ...input,
        }),
      getBreakdown: (input: Record<string, unknown>, as: TestUser = user) =>
        callerFor(as).getBreakdown({
          ...baseInput,
          dimension: 'subtaskType',
          metric: 'cost',
          ...input,
        }),
      getTable: (input: Record<string, unknown>, as: TestUser = user) =>
        callerFor(as).getTable({ ...baseInput, groupBy: ['taskType', 'subtaskType'], ...input }),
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
        groupBy: ['taskType', 'subtaskType', 'project'],
      }).success
    ).toBe(true);
    expect(
      TableInputSchema.safeParse({
        ...baseInput,
        groupBy: ['taskType', 'subtaskType', 'project', 'feature'],
      }).success
    ).toBe(false);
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
