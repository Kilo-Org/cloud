/**
 * Which rows Auto routing analytics reads in live, mixed and daily windows,
 * and that its task breakdowns reconcile with the Usage Analytics totals of
 * the same window, which may read `usage_daily`.
 */
import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';

import { microdollar_usage, microdollar_usage_metadata } from '@kilocode/db/schema';
import { SUBTASK_TYPE_CODES, TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import { loadDailyDays } from '@/lib/usage-analytics/query';
import { rebuildAutoRoutingUsageHour } from '@/lib/auto-routing-usage-hourly-rollup';
import { rebuildUsageDailyDay } from '@/lib/usage-daily-rollup';
import { rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';
import { lookupId, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import { autoRoutingAnalyticsRouter } from './auto-routing-analytics-router';
import { usageAnalyticsRouter } from './usage-analytics-router';

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/utils.server'),
  errorExceptInTest: jest.fn(),
  logExceptInTest: jest.fn(),
}));

const createCaller = createCallerFactory(autoRoutingAnalyticsRouter);
const createUsageCaller = createCallerFactory(usageAnalyticsRouter);

type TestUser = Awaited<ReturnType<typeof insertTestUser>>;

const NOW = '2026-12-15T12:30:00.000Z';
const BUILT_FROM = '2026-10-01T00:00:00.000Z';
const BUILT_UNTIL = '2026-12-15T12:00:00.000Z';
const CURRENT_HOUR_END = '2026-12-15T13:00:00.000Z';

let user: TestUser;
let other: TestUser;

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

type RawUsage = {
  createdAt: string;
  userId: string;
  organizationId: string | null;
  requestedModel?: string;
  autoModel?: string;
  taskType?: number;
  subtaskType?: number;
  cost: number;
  marketCost?: number;
};

async function insertRawUsage(raw: RawUsage): Promise<void> {
  const id = randomUUID();
  await db.insert(microdollar_usage).values({
    id,
    kilo_user_id: raw.userId,
    organization_id: raw.organizationId,
    cost: raw.cost,
    input_tokens: 1_000,
    output_tokens: 500,
    cache_write_tokens: 50,
    cache_hit_tokens: 200,
    created_at: raw.createdAt,
    provider: 'gateway-a',
    model: 'acme/alpha',
    requested_model: raw.requestedModel ?? 'acme/alpha',
    inference_provider: 'infra-1',
    has_error: false,
  });
  await db.insert(microdollar_usage_metadata).values({
    id,
    created_at: raw.createdAt,
    auto_model_id: await lookupId('autoModel', raw.autoModel),
    is_user_byok: false,
    is_free: false,
    cancelled: false,
    market_cost: raw.marketCost ?? null,
    task_type: raw.taskType,
    subtask_type: raw.subtaskType,
  });
}

test('task breakdowns reconcile across live, mixed, and complete daily windows', async () => {
  const organization = await createTestOrganization('Task usage', user.id, 0);
  const outside = await createTestOrganization('Outside task usage', other.id, 0);
  const dailyStart = '2026-12-14T00:00:00.000Z';
  const dailyEnd = '2026-12-15T00:00:00.000Z';
  const builtHour = '2026-12-14T10:00:00.000Z';
  const liveCall = '2026-12-15T12:10:00.000Z';
  const classified = {
    userId: user.id,
    organizationId: organization.id,
    autoModel: 'kilo-auto/efficient',
    taskType: TASK_TYPE_CODES.implementation,
    subtaskType: SUBTASK_TYPE_CODES.feature_development,
  };
  await insertRawUsage({ ...classified, createdAt: builtHour, cost: 10, marketCost: 100 });
  await insertRawUsage({
    userId: user.id,
    organizationId: organization.id,
    createdAt: builtHour,
    cost: 20,
    marketCost: 200,
  });
  await insertRawUsage({ ...classified, createdAt: liveCall, cost: 30, marketCost: 300 });
  await insertRawUsage({
    ...classified,
    createdAt: liveCall,
    requestedModel: 'excluded/model',
    cost: 40,
  });
  await insertRawUsage({
    ...classified,
    createdAt: liveCall,
    userId: other.id,
    organizationId: outside.id,
    cost: 50,
  });
  await rebuildUsageHourlyHour(builtHour, { db });
  await expect(rebuildAutoRoutingUsageHour(builtHour, { db })).resolves.toBe(1);
  await rebuildUsageDailyDay('2026-12-14', { db });
  await expect(loadDailyDays(db, { start: dailyStart, end: dailyEnd })).resolves.toEqual(
    new Set(['2026-12-14'])
  );

  const windows = [
    {
      startDate: BUILT_UNTIL,
      endDate: CURRENT_HOUR_END,
      granularity: 'hour',
      counts: { unknown: 1 },
      billed: 30,
    },
    {
      startDate: dailyStart,
      endDate: CURRENT_HOUR_END,
      granularity: 'day',
      counts: { implementation: 1, unknown: 2 },
      billed: 60,
    },
    {
      startDate: dailyStart,
      endDate: dailyEnd,
      granularity: 'day',
      counts: { implementation: 1, unknown: 1 },
      billed: 30,
    },
  ] as const;
  const caller = createCaller({ user });
  const usageCaller = createUsageCaller({ user });
  for (const { startDate, endDate, granularity, counts, billed } of windows) {
    const input = {
      startDate,
      endDate,
      granularity,
      organizationId: organization.id,
      models: ['acme/alpha'],
    };
    const { breakdown } = await caller.getBreakdown({
      ...input,
      dimension: 'taskType',
      metric: 'requests',
    });
    expect(Object.fromEntries(breakdown.map(item => [item.key, item.value]))).toEqual(counts);
    const requestCount = Object.values(counts).reduce((sum, count) => sum + (count ?? 0), 0);
    for (const costSource of ['cost', 'market'] as const) {
      const filters = { ...input, costSource };
      const summary = await usageCaller.getSummary(filters);
      expect(summary).toMatchObject({
        requestCount,
        costMicrodollars: costSource === 'cost' ? billed : billed * 10,
      });
      const { rows } = await caller.getTable({ ...filters, groupBy: ['model', 'subtaskType'] });
      expect(rows.every(row => row.dimensions.model === 'acme/alpha')).toBe(true);
      expect(rows.reduce((sum, row) => sum + row.requestCount, 0)).toBe(summary.requestCount);
      expect(rows.reduce((sum, row) => sum + row.costMicrodollars, 0)).toBe(
        summary.costMicrodollars
      );
      expect(
        rows
          .filter(row => row.dimensions.subtaskType === 'feature_development')
          .reduce((sum, row) => sum + row.requestCount, 0)
      ).toBe('implementation' in counts ? counts.implementation : 0);

      // The Usage totals read the complete day from `usage_daily`; task reads stay hourly.
      const { timeseries } = await caller.getTimeseries({ ...filters, metric: 'cost' });
      const general = await usageCaller.getTimeseries({ ...filters, metric: 'cost' });
      expect(timeseries).toEqual(general.timeseries);
    }
  }

  // An include filter leaves out live usage, which is unknown, unless unknown is listed.
  for (const [{ startDate, endDate, granularity }, taskTypes, counts] of [
    [windows[0], ['implementation'], {}],
    [windows[0], ['unknown'], { unknown: 1 }],
    [windows[1], ['implementation'], { implementation: 1 }],
    [windows[1], ['implementation', 'unknown'], { implementation: 1, unknown: 2 }],
  ] as const) {
    const { breakdown } = await caller.getBreakdown({
      startDate,
      endDate,
      granularity,
      organizationId: organization.id,
      models: ['acme/alpha'],
      taskTypes: [...taskTypes],
      dimension: 'taskType',
      metric: 'requests',
    });
    expect(Object.fromEntries(breakdown.map(item => [item.key, item.value]))).toEqual(counts);
  }

  const dailyInput = {
    startDate: dailyStart,
    endDate: dailyEnd,
    granularity: 'day' as const,
    organizationId: organization.id,
    models: ['acme/alpha'],
  };
  // Once the hourly rows are gone, only a read routed to `usage_daily` still sees the day.
  await db.execute(sql`DELETE FROM usage_hourly`);
  await db.execute(sql`DELETE FROM auto_routing_usage_hourly`);
  const dailyModel = await caller.getBreakdown({
    ...dailyInput,
    dimension: 'model',
    metric: 'requests',
  });
  expect(Object.fromEntries(dailyModel.breakdown.map(item => [item.key, item.value]))).toEqual({
    'acme/alpha': 2,
  });
  const dailyTimeseries = await caller.getTimeseries({ ...dailyInput, metric: 'requests' });
  expect(dailyTimeseries.timeseries).toEqual([
    { datetime: '2026-12-14', value: 2, label: undefined },
  ]);
  const dailyTable = await caller.getTable({ ...dailyInput, groupBy: ['model'] });
  expect(dailyTable.rows.reduce((sum, row) => sum + row.requestCount, 0)).toBe(2);
  const dailyTask = await caller.getBreakdown({
    ...dailyInput,
    dimension: 'taskType',
    metric: 'requests',
  });
  expect(dailyTask.breakdown).toEqual([]);
  const filteredTask = await caller.getBreakdown({
    ...dailyInput,
    dimension: 'model',
    metric: 'requests',
    taskTypes: ['implementation'],
  });
  expect(filteredTask.breakdown).toEqual([]);
});
