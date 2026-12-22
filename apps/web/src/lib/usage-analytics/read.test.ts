import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';

import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import {
  dimensionColumn,
  groupedUsageSql,
  metricSql,
  USAGE_DIMENSIONS,
  usageSourceSql,
  type UsageDimensionRegistry,
  type UsageRowSource,
} from '@/lib/usage-analytics/query';
import {
  authorizeAndPlan,
  ensureScopeAccess,
  queryUsage,
  stringValue,
  toSafeNumber,
} from '@/lib/usage-analytics/read';
import {
  UsageAnalyticsFiltersSchema,
  type BreakdownDimension,
} from '@/routers/usage-analytics-schemas';
import { insertUsageHourly, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';

const NOW = '2026-12-15T12:30:00.000Z';
const HOUR = '2026-11-10T10:00:00.000Z';

/** A row source that adds a `tier_id` column to the usage rows: 1 for free usage, 2 otherwise. */
const tierSource: UsageRowSource = (rows, conditions) => {
  const source = usageSourceSql(rows, conditions);
  return {
    mode: source.mode,
    from: sql`(SELECT u.*, CASE WHEN u.is_free THEN 1 ELSE 2 END AS tier_id FROM ${source.from}) u`,
  };
};

const TIER_DIMENSIONS = {
  ...USAGE_DIMENSIONS,
  tier: {
    idColumn: 'tier_id',
    table: "(VALUES (1, 'free'), (2, 'paid'))",
    tableId: 'column1',
    tableValue: 'column2',
    placeholder: 'unknown',
  },
} satisfies UsageDimensionRegistry<BreakdownDimension | 'tier'>;

beforeEach(async () => {
  await cleanupDbForTest();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(NOW));
  clearUsageCoverageCacheForTest();
  await recordUsageHours('2026-11-01T00:00:00.000Z', '2026-12-15T12:00:00.000Z');
});

afterEach(() => {
  jest.restoreAllMocks();
  clearUsageCoverageCacheForTest();
});

describe('ensureScopeAccess', () => {
  test('a personal-only grant refuses include-orgs but keeps personal-only', async () => {
    const user = await insertTestUser();
    const filters = UsageAnalyticsFiltersSchema.parse({
      startDate: '2026-11-10T00:00:00.000Z',
      endDate: '2026-11-11T00:00:00.000Z',
      granularity: 'day',
      personalScope: 'include-orgs',
    });
    const ctx = { user, utsPersonalScopeOnly: true as const };

    await expect(ensureScopeAccess(ctx, filters)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(
      ensureScopeAccess(ctx, { ...filters, personalScope: 'personal-only' })
    ).resolves.toBeUndefined();
  });
});

describe('queryUsage', () => {
  test('groups the rows of a custom row source by an extra dimension', async () => {
    const user = await insertTestUser();
    const userNumericId = user.user_numeric_id;
    await insertUsageHourly({ hour: HOUR, userNumericId, model: 'acme/alpha', isFree: true });
    await insertUsageHourly({ hour: HOUR, userNumericId, model: 'acme/alpha', requestCount: 3 });
    await insertUsageHourly({ hour: HOUR, userNumericId, model: 'acme/beta', requestCount: 5 });
    const ctx = { user };
    const filters = UsageAnalyticsFiltersSchema.parse({
      startDate: '2026-11-10T00:00:00.000Z',
      endDate: '2026-11-11T00:00:00.000Z',
      granularity: 'day',
    });
    const plan = await authorizeAndPlan(ctx, filters, 'test');
    if (!plan) throw new Error('Expected a plan');

    const rows = await queryUsage(
      {
        ctx,
        filters,
        plan,
        route: 'test',
        queryLabel: 'tier',
        groupsByHour: false,
        source: tierSource,
      },
      source =>
        groupedUsageSql({
          source,
          costSource: filters.costSource,
          granularity: null,
          dimensions: ['tier', 'model'],
          registry: TIER_DIMENSIONS,
          select: sql`${metricSql('requests')} AS value`,
          orderBy: sql`1, 2`,
        })
    );

    expect(
      rows.map(row => ({
        tier: stringValue(row[dimensionColumn('tier')]),
        model: stringValue(row[dimensionColumn('model')]),
        value: toSafeNumber(row.value),
      }))
    ).toEqual([
      { tier: 'free', model: 'acme/alpha', value: 1 },
      { tier: 'paid', model: 'acme/alpha', value: 3 },
      { tier: 'paid', model: 'acme/beta', value: 5 },
    ]);
  });
});
