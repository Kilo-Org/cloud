import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';

import {
  auto_routing_usage_hourly_hours,
  kilocode_users,
  organization_memberships,
  usage_hourly_hours,
} from '@kilocode/db/schema';
import { SOFT_DELETED_BLOCK_REASON_PREFIX } from '@kilocode/db/user-soft-delete-reasons';
import { SUBTASK_TYPE_CODES, TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { TRPCError } from '@trpc/server';
import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { getTaskLabelsAvailableSince } from '@/lib/auto-routing-analytics/task-labels-available-since';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import { ROUTING_CLASSIFIER_MODEL } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import {
  insertRoutingUsageHourly,
  insertUsageHourly,
  recordUsageHours,
  type RoutingUsageHourlyFixture,
  type UsageHourlyFixture,
} from '@/tests/helpers/usage-hourly.helper';
import { autoRoutingAnalyticsRouter } from './auto-routing-analytics-router';
import {
  AutoRoutingBreakdownInputSchema,
  AutoRoutingTableInputSchema,
  AutoRoutingTableOutputSchema,
  AutoRoutingTimeseriesOutputSchema,
  DEFAULT_AUTO_ROUTING_BREAKDOWN_LIMIT,
  type AutoRoutingDimension,
} from './auto-routing-analytics-schemas';
import {
  BreakdownInputSchema,
  MAX_FILTER_VALUES,
  MAX_SCOPE_ORGANIZATION_IDS,
} from './usage-analytics-schemas';
import { usageAnalyticsRouter } from './usage-analytics-router';

jest.mock('@/lib/auto-routing-analytics/task-labels-available-since', () => {
  const actual: { getTaskLabelsAvailableSince: typeof getTaskLabelsAvailableSince } =
    jest.requireActual('@/lib/auto-routing-analytics/task-labels-available-since');
  return { getTaskLabelsAvailableSince: jest.fn(actual.getTaskLabelsAvailableSince) };
});
jest.mock('@/lib/auto-routing-analytics/savings-baseline-cache', () => ({
  getCachedSavingsBaselines: async () => ({ status: 'unavailable', reason: 'benchmark' }),
}));

const createCaller = createCallerFactory(autoRoutingAnalyticsRouter);
const createUsageCaller = createCallerFactory(usageAnalyticsRouter);

type TestUser = Awaited<ReturnType<typeof insertTestUser>>;
type TestOrganization = Awaited<ReturnType<typeof createTestOrganization>>;

// 'Now' for coverage: every hour from the rollup start up to 12:00 is built,
// and the current hour after it is read live.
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

const IMPLEMENTATION = TASK_TYPE_CODES.implementation;
const FEATURE_DEVELOPMENT = SUBTASK_TYPE_CODES.feature_development;

let user: TestUser;
let other: TestUser;

function numericId(testUser: TestUser): number {
  return testUser.user_numeric_id as number;
}

function callerFor(testUser: TestUser = user) {
  return createCaller({ user: testUser });
}

function usageCallerFor(testUser: TestUser = user) {
  return createUsageCaller({ user: testUser });
}

/** A general usage row of `user` in the personal scope, at 10:00 on Nov 10 unless overridden. */
function usage(overrides: Partial<UsageHourlyFixture> = {}): Promise<void> {
  return insertUsageHourly({ hour: HOUR_10, userNumericId: numericId(user), ...overrides });
}

/** Routed usage, as both rollups store it. */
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

/** Records the routing build of `hour` as compared with the current general build. */
async function recordRoutingHourComparison(hour: string, rows: number, matches = true) {
  await db.insert(auto_routing_usage_hourly_hours).values({
    hour,
    rows,
    general_usage_built_at: sql`(SELECT built_at FROM ${usage_hourly_hours} WHERE hour = ${hour})`,
    general_usage_matches: matches,
  });
}

async function summaryOf(input: Record<string, unknown>, as: TestUser = user) {
  return usageCallerFor(as).getSummary({ ...baseInput, ...input });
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

/** Task rows of a table read, and whether they reconcile with the Usage summary. */
async function taskRows(input: Record<string, unknown>, as: TestUser = user) {
  const { rows } = await callerFor(as).getTable({
    ...baseInput,
    groupBy: ['taskType', 'subtaskType'],
    ...input,
  });
  const summary = await summaryOf(input, as);
  return {
    rows: rows.map(row => [
      row.dimensions.taskType,
      row.dimensions.subtaskType,
      row.requestCount,
      row.costMicrodollars,
    ]),
    reconciles:
      rows.reduce((sum, row) => sum + row.requestCount, 0) === summary.requestCount &&
      rows.reduce((sum, row) => sum + row.costMicrodollars, 0) === summary.costMicrodollars,
  };
}

/** Marks an account deleted the way account erasure does. */
async function deleteAccount(testUser: TestUser) {
  await db
    .update(kilocode_users)
    .set({
      google_user_email: `deleted+${testUser.id}@deleted.invalid`,
      blocked_reason: `${SOFT_DELETED_BLOCK_REASON_PREFIX}2026-11-12T00:00:00.000Z`,
    })
    .where(eq(kilocode_users.id, testUser.id));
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

describe('task and subtask groupings', () => {
  const firstHour = '2026-11-10 10:00:00';
  const secondHour = '2026-11-10 11:00:00';
  const date = '2026-11-10';

  beforeEach(async () => {
    const model = 'served/model';
    await usageInBothRollups({
      taskType: IMPLEMENTATION,
      subtaskType: FEATURE_DEVELOPMENT,
      requestCount: 2,
      cost: 20,
      marketCost: 40,
      model,
    });
    await usageInBothRollups({
      hour: HOUR_11,
      taskType: IMPLEMENTATION,
      subtaskType: FEATURE_DEVELOPMENT,
      requestCount: 3,
      cost: 30,
      marketCost: 70,
      model,
    });
    await usageInBothRollups({
      taskType: IMPLEMENTATION,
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
      taskType: IMPLEMENTATION,
      subtaskType: FEATURE_DEVELOPMENT,
      cost: 5,
      marketCost: 10,
      model: 'other/model',
    });
    await usageInBothRollups({
      taskType: IMPLEMENTATION,
      subtaskType: FEATURE_DEVELOPMENT,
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
      const result = await callerFor().getTable({
        ...input,
        groupBy: ['taskType', 'subtaskType', 'model'],
      });
      expect(result.taskLabelsAvailableSince).toBe(HOUR_10);

      expect(
        result.rows.map(row => [
          row.datetime,
          row.dimensions.taskType,
          row.dimensions.subtaskType,
          row.dimensions.model,
          row.requestCount,
          row.costMicrodollars,
        ])
      ).toEqual(expected);

      const { requestCount, costMicrodollars } = await summaryOf(input);
      expect(result.rows.reduce((sum, row) => sum + row.requestCount, 0)).toBe(requestCount);
      expect(result.rows.reduce((sum, row) => sum + row.costMicrodollars, 0)).toBe(
        costMicrodollars
      );
    }
  );

  test('uses the same labels in split series and a single-dimension breakdown', async () => {
    await expect(
      callerFor().getTimeseries({ ...baseInput, metric: 'requests', splitBy: 'taskType' })
    ).resolves.toEqual({
      timeseries: [
        { datetime: date, label: 'implementation', value: 7 },
        { datetime: date, label: 'unknown', value: 3 },
      ],
      effectiveGranularity: 'day',
      taskLabelsAvailableSince: HOUR_10,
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
  const routed = { ...model, taskType: IMPLEMENTATION };

  await usage({ ...model, cost: 10, marketCost: 25 });
  // A custom router's fallback is routed usage like any Auto model.
  await usageInBothRollups({
    ...routed,
    hour: HOUR_11,
    autoModel: 'kilo-auto/custom/router',
    requestCount: 2,
    cost: 20,
    marketCost: 51,
  });
  await usage({ ...model, hour: HOUR_11, cost: 11, marketCost: 24 });
  // No routing marker: unknown.
  await usageInBothRollups({ ...routed, hour: hour12, requestCount: 3, cost: 30, marketCost: 60 });
  // A failed comparison: unknown.
  await usageInBothRollups({ ...routed, hour: hour13, requestCount: 4, cost: 40, marketCost: 90 });
  await usage({ ...model, hour: hour14, requestCount: 5, cost: 50, marketCost: 105 });
  // General usage rebuilt after the comparison: unknown.
  await usageInBothRollups({ ...routed, hour: hour16, requestCount: 6, cost: 60, marketCost: 131 });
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
    const { rows } = await callerFor().getTable({ ...input, groupBy: ['model', 'taskType'] });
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
    await expect(summaryOf(input)).resolves.toMatchObject({
      requestCount: 23,
      costMicrodollars: knownCost + unknownCost,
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
  await usageInBothRollups({ autoModel: null, model: ROUTING_CLASSIFIER_MODEL, cost: 15 });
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
  await expect(summaryOf({})).resolves.toMatchObject({ requestCount: 3, costMicrodollars: 19 });
});

describe('task and subtask filters', () => {
  beforeEach(async () => {
    const model = 'served/model';
    await usageInBothRollups({
      taskType: IMPLEMENTATION,
      subtaskType: FEATURE_DEVELOPMENT,
      requestCount: 2,
      cost: 20,
      model,
    });
    await usageInBothRollups({
      hour: HOUR_11,
      taskType: IMPLEMENTATION,
      subtaskType: FEATURE_DEVELOPMENT,
      requestCount: 3,
      cost: 30,
      model,
    });
    await usageInBothRollups({ taskType: IMPLEMENTATION, subtaskType: null, cost: 4, model });
    await usageInBothRollups({
      taskType: null,
      subtaskType: SUBTASK_TYPE_CODES.bug_fixing,
      cost: 9,
      model,
    });
    await usageInBothRollups({ taskType: 32_767, subtaskType: 32_767, cost: 7, model });
    await usageInBothRollups({
      taskType: IMPLEMENTATION,
      subtaskType: FEATURE_DEVELOPMENT,
      cost: 5,
      model: 'other/model',
    });
    // Another user's usage, outside the personal scope.
    await usageInBothRollups({
      taskType: IMPLEMENTATION,
      subtaskType: FEATURE_DEVELOPMENT,
      requestCount: 100,
      userNumericId: numericId(other),
      model,
    });
    // General usage outside the routing cohort, always `unknown`.
    await usage({ model, requestCount: 4, cost: 40 });
    await recordRoutingHourComparison(HOUR_10, 6);
    await recordRoutingHourComparison(HOUR_11, 1);
  });

  test('an include filter returns only the listed labels on every procedure', async () => {
    const taskTypes: ['implementation'] = ['implementation'];
    await expect(breakdownOf('taskType')).resolves.toEqual({ implementation: 7, unknown: 6 });
    await expect(breakdownOf('taskType', { taskTypes })).resolves.toEqual({ implementation: 7 });
    await expect(
      callerFor().getTimeseries({ ...baseInput, metric: 'requests', taskTypes })
    ).resolves.toMatchObject({ timeseries: [{ datetime: '2026-11-10', value: 7 }] });
    await expect(
      callerFor().getTable({ ...baseInput, groupBy: [], taskTypes })
    ).resolves.toMatchObject({ rows: [{ requestCount: 7, costMicrodollars: 59 }] });
  });

  test('an exclude filter keeps unknown usage', async () => {
    await expect(
      breakdownOf('taskType', { excludedTaskTypes: ['implementation'] })
    ).resolves.toEqual({ unknown: 6 });
    await expect(breakdownOf('subtaskType')).resolves.toEqual({
      feature_development: 6,
      unknown: 6,
      bug_fixing: 1,
    });
    await expect(
      breakdownOf('subtaskType', { excludedSubtaskTypes: ['feature_development'] })
    ).resolves.toEqual({ unknown: 6, bug_fixing: 1 });
  });

  test('unknown matches only when listed, like the breakdown key', async () => {
    await expect(breakdownOf('taskType', { taskTypes: ['unknown'] })).resolves.toEqual({
      unknown: 6,
    });
    await expect(breakdownOf('taskType', { excludedTaskTypes: ['unknown'] })).resolves.toEqual({
      implementation: 7,
    });
    await expect(
      breakdownOf('subtaskType', { subtaskTypes: ['unknown', 'bug_fixing'] })
    ).resolves.toEqual({ unknown: 6, bug_fixing: 1 });
    await expect(breakdownOf('subtaskType', { subtaskTypes: ['bug_fixing'] })).resolves.toEqual({
      bug_fixing: 1,
    });
  });

  test('a task filter groups by subtask', async () => {
    const { rows } = await callerFor().getTable({
      ...baseInput,
      groupBy: ['subtaskType'],
      taskTypes: ['implementation'],
    });
    expect(rows.map(row => [row.dimensions.subtaskType, row.requestCount])).toEqual([
      ['feature_development', 6],
      ['unknown', 1],
    ]);
  });

  test('a task filter combines with a model filter', async () => {
    await expect(
      breakdownOf('subtaskType', { taskTypes: ['implementation'], models: ['other/model'] })
    ).resolves.toEqual({ feature_development: 1 });
    await expect(
      breakdownOf('model', { taskTypes: ['implementation'], excludedModels: ['other/model'] })
    ).resolves.toEqual({ 'served/model': 6 });
  });

  test('a task filter alone returns taskLabelsAvailableSince', async () => {
    const taskTypes: ['implementation'] = ['implementation'];
    const reads = await Promise.all([
      callerFor().getTimeseries({ ...baseInput, metric: 'requests', taskTypes }),
      callerFor().getBreakdown({ ...baseInput, dimension: 'model', metric: 'requests', taskTypes }),
      callerFor().getTable({ ...baseInput, groupBy: ['model'], taskTypes }),
      callerFor().getTable({ ...baseInput, groupBy: [], excludedSubtaskTypes: ['unknown'] }),
    ]);
    for (const read of reads) expect(read.taskLabelsAvailableSince).toBe(HOUR_10);
  });

  test('usageAnalytics ignores task filters', async () => {
    const filters = { taskTypes: ['implementation'], excludedSubtaskTypes: ['unknown'] };
    await expect(summaryOf(filters)).resolves.toEqual(await summaryOf({}));
    await expect(
      usageCallerFor().getBreakdown({
        ...baseInput,
        dimension: 'model',
        metric: 'requests',
        ...filters,
      })
    ).resolves.toEqual(
      await usageCallerFor().getBreakdown({ ...baseInput, dimension: 'model', metric: 'requests' })
    );
  });
});

describe('breakdown limit', () => {
  test('defaults to 100 in the schema, while the Usage breakdown keeps 15', () => {
    const breakdown = { ...baseInput, dimension: 'subtaskType', metric: 'cost' };
    expect(AutoRoutingBreakdownInputSchema.parse(breakdown).limit).toBe(100);
    expect(DEFAULT_AUTO_ROUTING_BREAKDOWN_LIMIT).toBe(100);
    expect(BreakdownInputSchema.parse({ ...breakdown, dimension: 'model' }).limit).toBe(15);
  });

  test('the default subtask breakdown includes every label and the least-used unknown group', async () => {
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
    expect(result.breakdown.at(-1)).toMatchObject({ key: 'unknown', value: 1 });
    expect(result.totalValue).toBe((await summaryOf({})).costMicrodollars);
    expect(result.taskLabelsAvailableSince).toBe(HOUR_10);
  });

  test('an explicit limit keeps the largest values in descending order', async () => {
    await usageInBothRollups({ taskType: IMPLEMENTATION, requestCount: 30 });
    await usageInBothRollups({ taskType: TASK_TYPE_CODES.debugging, requestCount: 20 });
    await usageInBothRollups({ taskType: TASK_TYPE_CODES.planning_design, requestCount: 1 });
    await recordRoutingHourComparison(HOUR_10, 3);

    const result = await callerFor().getBreakdown({
      ...baseInput,
      dimension: 'taskType',
      metric: 'requests',
      limit: 2,
    });
    expect(result.breakdown.map(item => [item.key, item.value, item.percentage])).toEqual([
      ['implementation', 30, 60],
      ['debugging', 20, 40],
    ]);
  });
});

describe('taskLabelsAvailableSince', () => {
  beforeEach(async () => {
    await usageInBothRollups({ taskType: IMPLEMENTATION });
    await usageInBothRollups({ hour: HOUR_11, taskType: IMPLEMENTATION });
    await recordRoutingHourComparison(HOUR_10, 1, false);
    await recordRoutingHourComparison(HOUR_11, 1);
  });

  // A window after the readable coverage leaves no plan, so the read returns early.
  const futureWindow = {
    startDate: '2027-01-01T00:00:00.000Z',
    endDate: '2027-01-02T00:00:00.000Z',
  };

  test('getTimeseries reports the first verified hour when split by a task label', async () => {
    const read = (input: Record<string, unknown>) =>
      callerFor().getTimeseries({ ...baseInput, metric: 'requests', ...input });

    const result = await read({ splitBy: 'subtaskType' });
    expect(result.taskLabelsAvailableSince).toBe(HOUR_11);
    await expect(read({ ...futureWindow, splitBy: 'taskType' })).resolves.toEqual({
      timeseries: [],
      effectiveGranularity: 'day',
      taskLabelsAvailableSince: HOUR_11,
    });
    expect(await read({})).not.toHaveProperty('taskLabelsAvailableSince');
    expect(await read({ splitBy: 'model' })).not.toHaveProperty('taskLabelsAvailableSince');
  });

  test('getBreakdown reports the first verified hour for a task dimension', async () => {
    const read = (input: Record<string, unknown> & { dimension: 'taskType' | 'model' }) =>
      callerFor().getBreakdown({ ...baseInput, metric: 'requests', ...input });

    const result = await read({ dimension: 'taskType' });
    expect(result.taskLabelsAvailableSince).toBe(HOUR_11);
    await expect(read({ ...futureWindow, dimension: 'taskType' })).resolves.toEqual({
      breakdown: [],
      totalValue: 0,
      effectiveGranularity: 'day',
      taskLabelsAvailableSince: HOUR_11,
    });
    expect(await read({ dimension: 'model' })).not.toHaveProperty('taskLabelsAvailableSince');
  });

  test('getTable reports the first verified hour when grouped by a task label', async () => {
    const read = (input: Record<string, unknown> & { groupBy: AutoRoutingDimension[] }) =>
      callerFor().getTable({ ...baseInput, ...input });

    const result = await read({ groupBy: ['model', 'subtaskType'] });
    expect(result.taskLabelsAvailableSince).toBe(HOUR_11);
    await expect(read({ ...futureWindow, groupBy: ['taskType'] })).resolves.toEqual({
      rows: [],
      effectiveGranularity: 'day',
      taskLabelsAvailableSince: HOUR_11,
    });
    expect(await read({ groupBy: [] })).not.toHaveProperty('taskLabelsAvailableSince');
    expect(await read({ groupBy: ['model'] })).not.toHaveProperty('taskLabelsAvailableSince');
  });

  test('is null in task reads, including early returns, when no hour is verified', async () => {
    await db
      .delete(auto_routing_usage_hourly_hours)
      .where(eq(auto_routing_usage_hourly_hours.hour, HOUR_11));
    const caller = callerFor();

    for (const window of [{}, futureWindow]) {
      const reads = await Promise.all([
        caller.getTimeseries({ ...baseInput, ...window, metric: 'requests', splitBy: 'taskType' }),
        caller.getBreakdown({ ...baseInput, ...window, metric: 'requests', dimension: 'taskType' }),
        caller.getTable({ ...baseInput, ...window, groupBy: ['subtaskType'] }),
        caller.getTable({ ...baseInput, ...window, groupBy: [], taskTypes: ['implementation'] }),
      ]);
      for (const read of reads) {
        expect(read).toHaveProperty('taskLabelsAvailableSince');
        expect(read.taskLabelsAvailableSince).toBeNull();
      }
    }
  });

  test('is left out when only the lookup fails, and the reads still return their usage', async () => {
    const caller = callerFor();
    const reads = (window: Record<string, string>) =>
      Promise.all([
        caller.getTimeseries({ ...baseInput, ...window, metric: 'requests', splitBy: 'taskType' }),
        caller.getBreakdown({ ...baseInput, ...window, metric: 'requests', dimension: 'taskType' }),
        caller.getTable({ ...baseInput, ...window, groupBy: ['taskType'] }),
        caller.getTable({ ...baseInput, ...window, groupBy: [], taskTypes: ['implementation'] }),
      ]);
    const expected = await Promise.all(
      [{}, futureWindow].map(async window =>
        (await reads(window)).map(({ taskLabelsAvailableSince, ...rest }) => {
          expect(taskLabelsAvailableSince).toBe(HOUR_11);
          return rest;
        })
      )
    );
    // The normal reads hold usage under a task label or filter; the early returns are empty.
    for (const read of expected[0].slice(0, 3)) {
      expect(JSON.stringify(Object.values(read)[0])).toContain('implementation');
    }
    expect(expected[0][3]).toMatchObject({ rows: [expect.anything()] });

    const lookup = jest.mocked(getTaskLabelsAvailableSince);
    lookup.mockRejectedValue(new Error('lookup failed'));
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [index, window] of [{}, futureWindow].entries()) {
        logged.mockClear();
        const results = await reads(window);
        for (const read of results) expect(read).not.toHaveProperty('taskLabelsAvailableSince');
        expect(results).toEqual(expected[index]);
        // One line per read; the reads run concurrently, so their order varies.
        expect(logged.mock.calls.map(([line]) => line).sort()).toEqual(
          ['getBreakdown', 'getTable', 'getTable', 'getTimeseries'].map(procedure =>
            JSON.stringify({
              type: 'task_labels_available_since_omitted',
              route: `autoRoutingAnalytics.${procedure}`,
              reason: 'Error',
            })
          )
        );
      }
    } finally {
      logged.mockRestore();
      const actual: { getTaskLabelsAvailableSince: typeof getTaskLabelsAvailableSince } =
        jest.requireActual('@/lib/auto-routing-analytics/task-labels-available-since');
      lookup.mockImplementation(actual.getTaskLabelsAvailableSince);
    }
  });

  test('logs only the error code of a failed lookup, never its message', async () => {
    const lookup = jest.mocked(getTaskLabelsAvailableSince);
    lookup.mockRejectedValue(
      new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'secret detail' })
    );
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const read = await callerFor().getTable({ ...baseInput, groupBy: ['taskType'] });
      expect(read).not.toHaveProperty('taskLabelsAvailableSince');
      expect(logged.mock.calls).toEqual([
        [
          JSON.stringify({
            type: 'task_labels_available_since_omitted',
            route: 'autoRoutingAnalytics.getTable',
            reason: 'INTERNAL_SERVER_ERROR',
          }),
        ],
      ]);
    } finally {
      logged.mockRestore();
      const actual: { getTaskLabelsAvailableSince: typeof getTaskLabelsAvailableSince } =
        jest.requireActual('@/lib/auto-routing-analytics/task-labels-available-since');
      lookup.mockImplementation(actual.getTaskLabelsAvailableSince);
    }
  });

  test('a failed usage read still fails the read when the lookup succeeds', async () => {
    const lookup = jest.mocked(getTaskLabelsAvailableSince);
    lookup.mockClear();
    // The usage read runs in a repeatable-read snapshot; the lookup does not.
    const transaction = readDb.transaction.bind(readDb);
    jest
      .spyOn(readDb, 'transaction')
      .mockImplementation((run, config) =>
        config?.isolationLevel === 'repeatable read'
          ? Promise.reject(new Error('usage read failed'))
          : transaction(run, config)
      );
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    const caller = callerFor();

    const reads = await Promise.allSettled([
      caller.getTimeseries({ ...baseInput, metric: 'requests', splitBy: 'taskType' }),
      caller.getBreakdown({ ...baseInput, metric: 'requests', dimension: 'taskType' }),
      caller.getTable({ ...baseInput, groupBy: ['taskType'] }),
    ]);
    for (const read of reads) {
      expect(read).toMatchObject({
        status: 'rejected',
        reason: expect.objectContaining({ code: 'INTERNAL_SERVER_ERROR' }),
      });
    }
    expect(lookup).toHaveBeenCalledTimes(3);
    await expect(lookup.mock.results[0]?.value).resolves.toBe(HOUR_11);
    expect(logged.mock.calls.filter(([line]) => String(line).includes('_omitted'))).toHaveLength(0);
  });

  test('is left out of reads without a task dimension, including early returns', async () => {
    const caller = callerFor();
    const orgA = await createTestOrganization('Availability A', user.id, 0);
    const orgB = await createTestOrganization('Availability B', user.id, 0);

    for (const window of [{}, futureWindow]) {
      const reads = await Promise.all([
        caller.getTimeseries({ ...baseInput, ...window, metric: 'requests' }),
        caller.getTimeseries({ ...baseInput, ...window, metric: 'requests', splitBy: 'model' }),
        caller.getBreakdown({ ...baseInput, ...window, metric: 'requests', dimension: 'model' }),
        caller.getBreakdown({
          ...baseInput,
          ...window,
          metric: 'requests',
          dimension: 'organization',
          organizationIds: [orgA.id, orgB.id],
        }),
        caller.getTable({ ...baseInput, ...window, groupBy: [] }),
        caller.getTable({ ...baseInput, ...window, groupBy: ['model'] }),
      ]);
      for (const read of reads) expect(read).not.toHaveProperty('taskLabelsAvailableSince');
    }
  });

  test('is not added to usageAnalytics reads', async () => {
    const usageCaller = usageCallerFor();
    const reads = await Promise.all([
      usageCaller.getTimeseries({ ...baseInput, metric: 'requests', splitBy: 'model' }),
      usageCaller.getBreakdown({ ...baseInput, dimension: 'model', metric: 'requests' }),
      usageCaller.getTable({ ...baseInput, groupBy: ['model'] }),
    ]);
    for (const read of reads) expect(read).not.toHaveProperty('taskLabelsAvailableSince');
  });
});

describe('dimensions shared with Usage Analytics', () => {
  let organization: TestOrganization;

  beforeEach(async () => {
    organization = await createTestOrganization('Dimensions', user.id, 0);
    await db
      .insert(organization_memberships)
      .values({ organization_id: organization.id, kilo_user_id: other.id, role: 'member' });
    const organizationNumericId = organization.organization_numeric_id;
    const variants = [
      { model: 'acme/alpha', feature: 'cli', mode: 'code', provider: 'gw-a', project: 'p1' },
      { model: 'acme/beta', feature: 'vscode', mode: 'ask', provider: 'gw-b', project: 'p2' },
      { model: 'acme/gamma', feature: 'cli', mode: 'ask', provider: 'gw-a', project: null },
    ];
    for (const [index, variant] of variants.entries()) {
      await usageInBothRollups({
        ...variant,
        organizationNumericId,
        inferenceProvider: `infra-${index}`,
        autoModel: index === 2 ? 'kilo-auto/frontier' : 'kilo-auto/efficient',
        taskType: index === 0 ? IMPLEMENTATION : TASK_TYPE_CODES.debugging,
        subtaskType: index === 0 ? FEATURE_DEVELOPMENT : SUBTASK_TYPE_CODES.bug_fixing,
        requestCount: 2 ** index,
        cost: 10 * 2 ** index,
      });
    }
    await usage({
      ...variants[0],
      organizationNumericId,
      inferenceProvider: 'infra-0',
      requestCount: 8,
      cost: 80,
    });
    await usage({
      ...variants[1],
      organizationNumericId,
      inferenceProvider: 'infra-1',
      userNumericId: numericId(other),
      requestCount: 16,
      cost: 160,
    });
    await recordRoutingHourComparison(HOUR_10, 3);
  });

  const orgWide = () => ({ organizationId: organization.id, viewAs: 'org-wide' as const });

  test.each([
    'model',
    'user',
    'project',
    'feature',
    'mode',
    'provider',
    'autoModel',
    'inferenceProvider',
    'organization',
  ] as const)('a %s breakdown equals the Usage breakdown', async dimension => {
    for (const scope of [orgWide(), { organizationIds: [organization.id] }]) {
      const input = { ...baseInput, ...scope, dimension, metric: 'cost' as const, limit: 100 };
      const amv = await callerFor().getBreakdown(input);
      const general = await usageCallerFor().getBreakdown(input);
      expect(amv).toEqual(general);
      expect(amv.breakdown.length).toBeGreaterThan(0);
    }
  });

  test('a table without dimensions and a series without a split equal the Usage reads', async () => {
    for (const granularity of ['hour', 'day', 'month'] as const) {
      const input = { ...baseInput, ...orgWide(), granularity };
      await expect(callerFor().getTable({ ...input, groupBy: [] })).resolves.toEqual(
        await usageCallerFor().getTable({ ...input, groupBy: [] })
      );
      await expect(callerFor().getTimeseries({ ...input, metric: 'cost' })).resolves.toEqual(
        await usageCallerFor().getTimeseries({ ...input, metric: 'cost' })
      );
    }
  });

  test('groups task labels with general dimensions', async () => {
    const { rows } = await callerFor().getTable({
      ...baseInput,
      ...orgWide(),
      groupBy: ['taskType', 'user', 'project'],
    });
    expect(
      rows.map(row => [
        row.dimensions.taskType,
        row.dimensions.user,
        row.dimensions.project,
        row.requestCount,
      ])
    ).toEqual([
      ['unknown', other.id, 'p2', 16],
      ['unknown', user.id, 'p1', 8],
      ['debugging', user.id, '', 4],
      ['debugging', user.id, 'p2', 2],
      ['implementation', user.id, 'p1', 1],
    ]);
    await expect(summaryOf(orgWide())).resolves.toMatchObject({ requestCount: 31 });

    await expect(
      callerFor().getTable({
        ...baseInput,
        ...orgWide(),
        groupBy: ['subtaskType', 'autoModel', 'inferenceProvider'],
      })
    ).resolves.toMatchObject({
      rows: [
        { dimensions: { subtaskType: 'unknown', inferenceProvider: 'infra-1' }, requestCount: 16 },
        { dimensions: { subtaskType: 'unknown', inferenceProvider: 'infra-0' }, requestCount: 8 },
        {
          dimensions: {
            subtaskType: 'bug_fixing',
            autoModel: 'kilo-auto/frontier',
            inferenceProvider: 'infra-2',
          },
          requestCount: 4,
        },
        {
          dimensions: {
            subtaskType: 'bug_fixing',
            autoModel: 'kilo-auto/efficient',
            inferenceProvider: 'infra-1',
          },
          requestCount: 2,
        },
        {
          dimensions: {
            subtaskType: 'feature_development',
            autoModel: 'kilo-auto/efficient',
            inferenceProvider: 'infra-0',
          },
          requestCount: 1,
        },
      ],
    });
  });

  test('general filters narrow task rows like Usage reads', async () => {
    const filters = { ...orgWide(), features: ['cli'], excludedModels: ['acme/gamma'] };
    await expect(taskRows(filters)).resolves.toEqual({
      rows: [
        ['unknown', 'unknown', 8, 80],
        ['implementation', 'feature_development', 1, 10],
      ],
      reconciles: true,
    });
  });
});

describe('scopes', () => {
  let orgA: TestOrganization;
  let orgB: TestOrganization;
  let orgC: TestOrganization;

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
  // general row has its own power-of-two request count, so a sum names the
  // rows read.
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

  test('personal reads only the caller', async () => {
    await expect(taskRows({})).resolves.toEqual({
      rows: [['unknown', 'unknown', 1, 0]],
      reconciles: true,
    });
    await expect(taskRows({ personalScope: 'include-orgs' })).resolves.toEqual({
      rows: [['unknown', 'unknown', 135, 0]],
      reconciles: true,
    });
    await expect(taskRows({}, other)).resolves.toEqual({
      rows: [['unknown', 'unknown', 64, 0]],
      reconciles: true,
    });
  });

  test('task breakdowns retain the requested organization and user scope', async () => {
    const routed = { hour: HOUR_11, taskType: IMPLEMENTATION };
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
      requestCount: 256,
      cost: 2560,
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
      callerFor().getTable({ ...input, groupBy: ['taskType'], viewAs: 'org-wide' })
    ).resolves.toMatchObject({
      rows: [
        { dimensions: { taskType: 'implementation' }, requestCount: 20 },
        { dimensions: { taskType: 'unknown' }, requestCount: 10 },
      ],
    });
  });

  test('an organization read never returns another organization rows from any branch', async () => {
    // Routing rows and the general complement of organization B. The sources
    // suite covers another organization's live usage.
    const orgBNumericId = orgB.organization_numeric_id;
    await usageInBothRollups({
      hour: HOUR_11,
      taskType: IMPLEMENTATION,
      organizationNumericId: orgBNumericId,
      requestCount: 1024,
    });
    await usageInBothRollups({
      hour: '2026-11-10T12:00:00.000Z',
      taskType: IMPLEMENTATION,
      organizationNumericId: orgBNumericId,
      requestCount: 2048,
    });
    await recordRoutingHourComparison(HOUR_11, 1);

    for (const granularity of ['hour', 'day'] as const) {
      for (const scope of [
        { organizationId: orgA.id, viewAs: 'org-wide' as const },
        { organizationIds: [orgA.id] },
        { organizationId: orgA.id },
      ]) {
        const input = { ...scope, granularity };
        const { rows } = await callerFor().getTable({
          ...baseInput,
          ...input,
          groupBy: ['taskType', 'subtaskType', 'user'],
        });
        expect(rows.every(row => row.requestCount < 1024)).toBe(true);
        const { reconciles } = await taskRows(input);
        expect(reconciles).toBe(true);
      }
    }
    await expect(
      breakdownOf('organization', { organizationIds: [orgA.id, orgB.id] })
    ).resolves.toEqual({ [orgA.id]: 10, [orgB.id]: 4 + 1024 + 2048 });
  }, 30_000);

  test('anonymous routed usage is left out like in Usage reads, without changing labels', async () => {
    const routed = {
      hour: HOUR_11,
      taskType: IMPLEMENTATION,
      organizationNumericId: orgA.organization_numeric_id,
    };
    await usageInBothRollups({ ...routed, requestCount: 4, cost: 40 });
    await usageInBothRollups({ ...routed, userNumericId: null, requestCount: 64, cost: 640 });
    await usageInBothRollups({
      ...routed,
      organizationNumericId: orgB.organization_numeric_id,
      requestCount: 256,
      cost: 2560,
    });
    await recordRoutingHourComparison(HOUR_11, 3);

    for (const scope of [
      { organizationIds: [orgA.id, orgB.id] },
      { organizationId: orgA.id, viewAs: 'org-wide' as const },
    ]) {
      const input = { ...baseInput, ...scope };
      const { rows } = await callerFor().getTable({ ...input, groupBy: ['taskType', 'user'] });
      expect(rows.every(row => row.dimensions.user !== '')).toBe(true);
      await expect(taskRows(scope)).resolves.toMatchObject({ reconciles: true });
    }
    await expect(taskRows({ organizationIds: [orgA.id, orgB.id] })).resolves.toEqual({
      rows: [
        ['implementation', 'unknown', 260, 2600],
        ['unknown', 'unknown', 14, 0],
      ],
      reconciles: true,
    });
  });

  describe('deleted users', () => {
    const labels = {
      hour: HOUR_11,
      taskType: IMPLEMENTATION,
      subtaskType: FEATURE_DEVELOPMENT,
    };

    // The routing rollup keeps a deleted user's id, as general usage does.
    beforeEach(async () => {
      await usageInBothRollups({
        ...labels,
        organizationNumericId: orgA.organization_numeric_id,
        requestCount: 4,
        cost: 40,
      });
      await usageInBothRollups({
        ...labels,
        organizationNumericId: orgA.organization_numeric_id,
        userNumericId: numericId(other),
        requestCount: 16,
        cost: 160,
      });
      await usageInBothRollups({
        ...labels,
        organizationNumericId: orgB.organization_numeric_id,
        requestCount: 32,
        cost: 320,
      });
      await recordRoutingHourComparison(HOUR_11, 3);
      await deleteAccount(other);
    });

    type Scope = { orgA: string; orgB: string; user: string; other: string };

    test.each([
      {
        name: 'organization-wide counts deleted usage under its labels',
        input: (s: Scope) => ({ organizationId: s.orgA, viewAs: 'org-wide' }),
        rows: [
          ['implementation', 'feature_development', 20, 200],
          ['unknown', 'unknown', 10, 0],
        ],
      },
      {
        name: 'a filter naming the deleted user matches its usage',
        input: (s: Scope) => ({ organizationId: s.orgA, viewAs: 'org-wide', userIds: [s.other] }),
        rows: [
          ['implementation', 'feature_development', 16, 160],
          ['unknown', 'unknown', 8, 0],
        ],
      },
      {
        name: 'a filter naming both users matches both',
        input: (s: Scope) => ({
          organizationId: s.orgA,
          viewAs: 'org-wide',
          userIds: [s.user, s.other],
        }),
        rows: [
          ['implementation', 'feature_development', 20, 200],
          ['unknown', 'unknown', 10, 0],
        ],
      },
      {
        name: 'a surviving user filter leaves out deleted usage',
        input: (s: Scope) => ({ organizationId: s.orgA, viewAs: 'org-wide', userIds: [s.user] }),
        rows: [
          ['implementation', 'feature_development', 4, 40],
          ['unknown', 'unknown', 2, 0],
        ],
      },
      {
        name: 'excluding the deleted user removes its usage',
        input: (s: Scope) => ({
          organizationId: s.orgA,
          viewAs: 'org-wide',
          excludedUserIds: [s.other],
        }),
        rows: [
          ['implementation', 'feature_development', 4, 40],
          ['unknown', 'unknown', 2, 0],
        ],
      },
      {
        name: 'excluding a surviving user keeps deleted usage',
        input: (s: Scope) => ({
          organizationId: s.orgA,
          viewAs: 'org-wide',
          excludedUserIds: [s.user],
        }),
        rows: [
          ['implementation', 'feature_development', 16, 160],
          ['unknown', 'unknown', 8, 0],
        ],
      },
      {
        name: 'self view reads only the caller',
        input: (s: Scope) => ({ organizationId: s.orgA }),
        rows: [
          ['implementation', 'feature_development', 4, 40],
          ['unknown', 'unknown', 2, 0],
        ],
      },
      {
        name: 'a multi-organization scope keeps each organization once',
        input: (s: Scope) => ({ organizationIds: [s.orgA, s.orgB] }),
        rows: [
          ['implementation', 'feature_development', 52, 520],
          ['unknown', 'unknown', 14, 0],
        ],
      },
    ])('$name, matching Usage totals', async ({ input, rows }) => {
      const scope = { orgA: orgA.id, orgB: orgB.id, user: user.id, other: other.id };
      await expect(taskRows(input(scope))).resolves.toEqual({ rows, reconciles: true });
    });

    test('grouping by user names the deleted user like the Usage breakdown', async () => {
      const input = { organizationId: orgA.id, viewAs: 'org-wide' as const };
      const { rows } = await callerFor().getTable({
        ...baseInput,
        ...input,
        groupBy: ['user', 'taskType'],
      });
      expect(
        rows
          .map(row => [row.dimensions.user, row.dimensions.taskType, row.requestCount])
          .sort((a, b) => Number(b[2]) - Number(a[2]))
      ).toEqual([
        [other.id, 'implementation', 16],
        [other.id, 'unknown', 8],
        [user.id, 'implementation', 4],
        [user.id, 'unknown', 2],
      ]);
      const breakdown = {
        ...baseInput,
        ...input,
        dimension: 'user' as const,
        metric: 'cost' as const,
      };
      await expect(callerFor().getBreakdown(breakdown)).resolves.toEqual(
        await usageCallerFor().getBreakdown(breakdown)
      );
    });

    test.each([
      {
        marker: 'missing',
        apply: () =>
          db
            .delete(auto_routing_usage_hourly_hours)
            .where(eq(auto_routing_usage_hourly_hours.hour, HOUR_11)),
      },
      {
        marker: 'stale',
        apply: () =>
          db
            .update(usage_hourly_hours)
            .set({ built_at: sql`${usage_hourly_hours.built_at} + interval '1 second'` })
            .where(eq(usage_hourly_hours.hour, HOUR_11)),
      },
    ])('with a $marker routing marker, deleted usage reads as unknown', async ({ apply }) => {
      await apply();
      const orgWide = { organizationId: orgA.id, viewAs: 'org-wide' };
      await expect(taskRows(orgWide)).resolves.toEqual({
        rows: [['unknown', 'unknown', 30, 200]],
        reconciles: true,
      });
      await expect(taskRows({ ...orgWide, userIds: [other.id] })).resolves.toEqual({
        rows: [['unknown', 'unknown', 24, 160]],
        reconciles: true,
      });
    });
  });

  describe('authorization', () => {
    const procedures = {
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
      getDailySavings: (input: Record<string, unknown>, as: TestUser = user) =>
        callerFor(as).getDailySavings({ ...baseInput, ...input }),
      getSavingsBreakdown: (input: Record<string, unknown>, as: TestUser = user) =>
        callerFor(as).getSavingsBreakdown({ ...baseInput, splitBy: 'mode', ...input }),
    };

    beforeEach(() => {
      jest.mocked(getTaskLabelsAvailableSince).mockClear();
    });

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
        expect(getTaskLabelsAvailableSince).not.toHaveBeenCalled();
      });

      test('rejects an organization the caller does not belong to', async () => {
        const stranger = await insertTestUser();
        await expect(run({ organizationId: orgA.id }, stranger)).rejects.toMatchObject({
          code: 'UNAUTHORIZED',
        });
        expect(queriesRun()).toBe(0);
        expect(getTaskLabelsAvailableSince).not.toHaveBeenCalled();
      });

      test('rejects organizationIds that the caller cannot all administer', async () => {
        await expect(run({ organizationIds: [orgA.id, orgC.id] })).rejects.toMatchObject({
          code: 'UNAUTHORIZED',
        });
        expect(queriesRun()).toBe(0);
        expect(getTaskLabelsAvailableSince).not.toHaveBeenCalled();
      });

      test('rejects another user in the personal scope', async () => {
        await expect(run({ userIds: [other.id] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(run({ excludedUserIds: [other.id] })).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        expect(queriesRun()).toBe(0);
        expect(getTaskLabelsAvailableSince).not.toHaveBeenCalled();
      });

      test('rejects another user in the self view of an organization', async () => {
        await expect(run({ organizationId: orgA.id, userIds: [other.id] })).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        expect(queriesRun()).toBe(0);
        expect(getTaskLabelsAvailableSince).not.toHaveBeenCalled();
      });

      test('refuses a bearer signed for another organization', async () => {
        const signed = createCaller({
          user,
          userBearerFamily: 'uts' as const,
          signedOrganizationId: orgA.id,
        });
        const call = (input: Record<string, unknown>) =>
          _name === 'getSavingsBreakdown'
            ? signed.getSavingsBreakdown({ ...baseInput, splitBy: 'servedModel', ...input })
            : _name === 'getDailySavings'
              ? signed.getDailySavings({ ...baseInput, ...input })
              : _name === 'getTable'
                ? signed.getTable({ ...baseInput, groupBy: ['taskType'], ...input })
                : _name === 'getBreakdown'
                  ? signed.getBreakdown({
                      ...baseInput,
                      dimension: 'taskType',
                      metric: 'cost',
                      ...input,
                    })
                  : signed.getTimeseries({ ...baseInput, metric: 'cost', ...input });
        await expect(call({ organizationId: orgB.id })).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        await expect(call({ personalScope: 'include-orgs' })).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        expect(getTaskLabelsAvailableSince).not.toHaveBeenCalled();
        await expect(call({ organizationId: orgA.id })).resolves.toBeDefined();
      });
    });

    test('owners and billing managers may read org-wide', async () => {
      await expect(taskRows({ organizationId: orgA.id, viewAs: 'org-wide' })).resolves.toEqual({
        rows: [['unknown', 'unknown', 10, 0]],
        reconciles: true,
      });
      await db
        .update(organization_memberships)
        .set({ role: 'billing_manager' })
        .where(sql`kilo_user_id = ${other.id} AND organization_id = ${orgA.id}`);
      await expect(
        taskRows({ organizationId: orgA.id, viewAs: 'org-wide' }, other)
      ).resolves.toEqual({ rows: [['unknown', 'unknown', 10, 0]], reconciles: true });
    });

    test('a member reads only their own usage in the self view', async () => {
      await expect(taskRows({ organizationId: orgC.id })).resolves.toEqual({
        rows: [['unknown', 'unknown', 128, 0]],
        reconciles: true,
      });
      await expect(taskRows({ organizationId: orgA.id }, other)).resolves.toEqual({
        rows: [['unknown', 'unknown', 8, 0]],
        reconciles: true,
      });
    });
  });
});

describe('input validation', () => {
  test('auto-routing outputs do not advertise the Usage-only inline user labels', () => {
    expect(Object.keys(AutoRoutingTimeseriesOutputSchema.shape)).not.toContain('users');
    expect(Object.keys(AutoRoutingTableOutputSchema.shape)).not.toContain('users');
  });

  test('caps groupBy at three dimensions', () => {
    expect(
      AutoRoutingTableInputSchema.safeParse({
        ...baseInput,
        groupBy: ['taskType', 'subtaskType', 'project'],
      }).success
    ).toBe(true);
    expect(
      AutoRoutingTableInputSchema.safeParse({
        ...baseInput,
        groupBy: ['taskType', 'subtaskType', 'project', 'feature'],
      }).success
    ).toBe(false);
    expect(
      AutoRoutingTableInputSchema.safeParse({ ...baseInput, groupBy: ['organization'] }).success
    ).toBe(false);
  });

  test('allows organization breakdown limits up to the scope cap and others up to 100', () => {
    const breakdown = { ...baseInput, dimension: 'organization', metric: 'cost' };
    const parse = (input: Record<string, unknown>) =>
      AutoRoutingBreakdownInputSchema.safeParse({ ...breakdown, ...input }).success;

    expect(parse({ limit: MAX_SCOPE_ORGANIZATION_IDS })).toBe(true);
    expect(parse({ limit: MAX_SCOPE_ORGANIZATION_IDS + 1 })).toBe(false);
    expect(parse({ dimension: 'subtaskType', limit: 100 })).toBe(true);
    expect(parse({ dimension: 'subtaskType', limit: 101 })).toBe(false);
  });

  test('task filters accept the taxonomy labels and unknown, and nothing else', () => {
    const parse = (input: Record<string, unknown>) =>
      AutoRoutingTableInputSchema.safeParse({ ...baseInput, groupBy: [], ...input }).success;

    for (const key of ['taskTypes', 'excludedTaskTypes']) {
      expect(parse({ [key]: [...Object.keys(TASK_TYPE_CODES), 'unknown'] })).toBe(true);
      expect(parse({ [key]: ['bug_fixing'] })).toBe(false);
      expect(parse({ [key]: ['Implementation'] })).toBe(false);
    }
    for (const key of ['subtaskTypes', 'excludedSubtaskTypes']) {
      expect(parse({ [key]: [...Object.keys(SUBTASK_TYPE_CODES), 'unknown'] })).toBe(true);
      expect(parse({ [key]: ['implementation'] })).toBe(false);
    }
    expect(parse({ taskTypes: Array(MAX_FILTER_VALUES).fill('implementation') })).toBe(true);
    expect(parse({ taskTypes: Array(MAX_FILTER_VALUES + 1).fill('implementation') })).toBe(false);
  });

  test('usageAnalytics inputs strip task filters', () => {
    const parsed = BreakdownInputSchema.parse({
      ...baseInput,
      dimension: 'model',
      metric: 'cost',
      taskTypes: ['implementation'],
      subtaskTypes: ['bug_fixing'],
      excludedTaskTypes: ['debugging'],
      excludedSubtaskTypes: ['unknown'],
    });
    for (const key of ['taskTypes', 'subtaskTypes', 'excludedTaskTypes', 'excludedSubtaskTypes']) {
      expect(parsed).not.toHaveProperty(key);
    }
  });

  test('requires an ordered date window on every procedure', async () => {
    const unordered = { ...baseInput, startDate: baseInput.endDate, endDate: baseInput.startDate };

    await expect(callerFor().getTimeseries({ ...unordered, metric: 'cost' })).rejects.toMatchObject(
      { code: 'BAD_REQUEST' }
    );
    await expect(
      callerFor().getBreakdown({ ...unordered, dimension: 'taskType', metric: 'cost' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(callerFor().getTable({ ...unordered, groupBy: [] })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(callerFor().getDailySavings(unordered)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(
      callerFor().getSavingsBreakdown({ ...unordered, splitBy: 'mode' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});
