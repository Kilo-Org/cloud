import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';

import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import {
  dimensionColumn,
  groupedUsageSql,
  loadDailyDays,
  metricSql,
  resolveBotNumericIds,
  resolveNumericIds,
  USAGE_DIMENSIONS,
  usageSourceSql,
  type UsageDimensionRegistry,
  type UsageRowSource,
} from '@/lib/usage-analytics/query';
import type * as UsageQueryModule from '@/lib/usage-analytics/query';
import { withUsageReadScope } from '@/lib/usage-analytics/read-scope';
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

const mockResolveEffectiveOrganizationSsoPolicies = jest.fn<Promise<unknown>, unknown[]>();

jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  return {
    ...actual,
    resolveEffectiveOrganizationSsoPolicies: (...args: unknown[]) =>
      mockResolveEffectiveOrganizationSsoPolicies(...args),
  };
});

jest.mock('@/lib/usage-analytics/query', () => {
  const actual = jest.requireActual<typeof UsageQueryModule>('@/lib/usage-analytics/query');
  return {
    ...actual,
    loadDailyDays: jest.fn(actual.loadDailyDays),
    resolveBotNumericIds: jest.fn(actual.resolveBotNumericIds),
    resolveNumericIds: jest.fn(actual.resolveNumericIds),
  };
});

const actualResolveEffectiveOrganizationSsoPolicies = jest.requireActual<{
  resolveEffectiveOrganizationSsoPolicies: (...args: unknown[]) => Promise<unknown>;
}>(
  '@kilocode/web-shared/lib/organizations/organization-sso-policy'
).resolveEffectiveOrganizationSsoPolicies;

const NOW = '2026-12-15T12:30:00.000Z';
const HOUR = '2026-11-10T10:00:00.000Z';
let currentNow = Date.parse(NOW);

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
  mockResolveEffectiveOrganizationSsoPolicies.mockReset();
  mockResolveEffectiveOrganizationSsoPolicies.mockImplementation((...args: unknown[]) =>
    actualResolveEffectiveOrganizationSsoPolicies(...args)
  );
  await cleanupDbForTest();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  currentNow = Date.parse(NOW);
  jest.spyOn(Date, 'now').mockImplementation(() => currentNow);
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

describe('authorizeAndPlan', () => {
  test('include-orgs fails closed when organization SSO policies cannot be resolved', async () => {
    const user = await insertTestUser();
    await createTestOrganization('SSO failure org', user.id, 0);
    mockResolveEffectiveOrganizationSsoPolicies.mockRejectedValue(
      new Error('policy lookup failed')
    );
    const filters = UsageAnalyticsFiltersSchema.parse({
      startDate: '2026-11-10T00:00:00.000Z',
      endDate: '2026-11-11T00:00:00.000Z',
      granularity: 'day',
      personalScope: 'include-orgs',
    });

    await expect(authorizeAndPlan({ user }, filters, 'test')).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
    });
  });
});

async function prepareRecentUnbuiltRead() {
  const user = await insertTestUser();
  const filters = UsageAnalyticsFiltersSchema.parse({
    startDate: '2026-11-10T00:00:00.000Z',
    endDate: '2026-12-15T12:30:00.000Z',
    granularity: 'day',
  });
  const plan = await authorizeAndPlan({ user }, filters, 'test');
  if (!plan) throw new Error('Expected a plan');
  return { user, filters, plan };
}

async function runOverviewQuery(
  ctx: Parameters<typeof authorizeAndPlan>[0],
  filters: Parameters<typeof authorizeAndPlan>[1],
  queryLabel: string
) {
  const plan = await authorizeAndPlan(ctx, filters, 'test');
  if (!plan) throw new Error('Expected a plan');
  return await queryUsage(
    {
      ctx,
      filters,
      plan,
      route: 'test',
      queryLabel,
      groupsByHour: false,
      resolveBots: true,
    },
    source => sql`SELECT COUNT(*)::int AS value FROM ${source.from}`
  );
}

describe('withUsageReadScope', () => {
  test('shares numeric and accessible-organization lookups across concurrent queries', async () => {
    const user = await insertTestUser();
    await createTestOrganization('Shared accessible org', user.id, 0);
    const filters = UsageAnalyticsFiltersSchema.parse({
      startDate: '2026-11-10T00:00:00.000Z',
      endDate: '2026-11-12T00:00:00.000Z',
      granularity: 'day',
      personalScope: 'include-orgs',
    });
    const ctx = { user };
    const expected = await runOverviewQuery(ctx, filters, 'standalone');

    jest.mocked(loadDailyDays).mockClear();
    jest.mocked(resolveNumericIds).mockClear();
    mockResolveEffectiveOrganizationSsoPolicies.mockClear();

    const results = await withUsageReadScope(async () =>
      Promise.all(
        Array.from({ length: 6 }, (_, index) => runOverviewQuery(ctx, filters, `shared-${index}`))
      )
    );

    expect(results).toEqual(Array.from({ length: 6 }, () => expected));
    // Daily metadata is read in each transaction's own snapshot, not shared across them.
    expect(jest.mocked(loadDailyDays)).toHaveBeenCalledTimes(6);
    expect(jest.mocked(resolveNumericIds)).toHaveBeenCalledTimes(1);
    expect(mockResolveEffectiveOrganizationSsoPolicies).toHaveBeenCalledTimes(1);
  });

  test('shares numeric and bot account lookups across concurrent organization queries', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Shared bot org', user.id, 0);
    const filters = UsageAnalyticsFiltersSchema.parse({
      startDate: '2026-11-10T00:00:00.000Z',
      endDate: '2026-11-12T00:00:00.000Z',
      granularity: 'day',
      organizationId: organization.id,
    });
    const ctx = { user };
    const expected = await runOverviewQuery(ctx, filters, 'standalone');

    jest.mocked(loadDailyDays).mockClear();
    jest.mocked(resolveNumericIds).mockClear();
    jest.mocked(resolveBotNumericIds).mockClear();

    const results = await withUsageReadScope(async () =>
      Promise.all(
        Array.from({ length: 6 }, (_, index) => runOverviewQuery(ctx, filters, `shared-${index}`))
      )
    );

    expect(results).toEqual(Array.from({ length: 6 }, () => expected));
    // Daily metadata is read in each transaction's own snapshot, not shared across them.
    expect(jest.mocked(loadDailyDays)).toHaveBeenCalledTimes(6);
    expect(jest.mocked(resolveNumericIds)).toHaveBeenCalledTimes(1);
    expect(jest.mocked(resolveBotNumericIds)).toHaveBeenCalledTimes(1);
  });
});

describe('queryUsage', () => {
  test('aborts before loading daily metadata when the numeric lookup consumes the deadline', async () => {
    const user = await insertTestUser();
    const filters = UsageAnalyticsFiltersSchema.parse({
      startDate: '2026-11-10T00:00:00.000Z',
      endDate: '2026-11-11T00:00:00.000Z',
      granularity: 'day',
    });
    const plan = await authorizeAndPlan({ user }, filters, 'test');
    if (!plan) throw new Error('Expected a plan');
    const deadlineAt = currentNow + 1000;
    jest.mocked(loadDailyDays).mockClear();
    jest.mocked(resolveNumericIds).mockImplementationOnce(async () => {
      currentNow = deadlineAt;
      return {
        users: new Map([[user.id, user.user_numeric_id]]),
        organizations: new Map(),
      };
    });

    await expect(
      withUsageReadScope(
        () =>
          queryUsage(
            {
              ctx: { user },
              filters,
              plan,
              route: 'test',
              queryLabel: 'deadline-numeric',
              groupsByHour: false,
            },
            source => sql`SELECT COUNT(*)::int AS value FROM ${source.from}`
          ),
        { deadlineAt }
      )
    ).rejects.toMatchObject({ code: 'TIMEOUT' });

    expect(jest.mocked(loadDailyDays)).not.toHaveBeenCalled();
  });

  test('aborts before loading daily metadata when the bot lookup consumes the deadline', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Deadline bot org', user.id, 0);
    const filters = UsageAnalyticsFiltersSchema.parse({
      startDate: '2026-11-10T00:00:00.000Z',
      endDate: '2026-11-11T00:00:00.000Z',
      granularity: 'day',
      organizationId: organization.id,
      accountType: 'bots',
    });
    const plan = await authorizeAndPlan({ user }, filters, 'test');
    if (!plan) throw new Error('Expected a plan');
    const deadlineAt = currentNow + 1000;
    jest.mocked(loadDailyDays).mockClear();
    jest.mocked(resolveNumericIds).mockImplementationOnce(async () => ({
      users: new Map([[user.id, user.user_numeric_id]]),
      organizations: new Map([[organization.id, organization.organization_numeric_id]]),
    }));
    jest.mocked(resolveBotNumericIds).mockImplementationOnce(async () => {
      currentNow = deadlineAt;
      return [1];
    });

    await expect(
      withUsageReadScope(
        () =>
          queryUsage(
            {
              ctx: { user },
              filters,
              plan,
              route: 'test',
              queryLabel: 'deadline-bots',
              groupsByHour: false,
            },
            source => sql`SELECT COUNT(*)::int AS value FROM ${source.from}`
          ),
        { deadlineAt }
      )
    ).rejects.toMatchObject({ code: 'TIMEOUT' });

    expect(jest.mocked(loadDailyDays)).not.toHaveBeenCalled();
  });

  test('aborts before the main usage statement when loading daily metadata consumes the deadline', async () => {
    const user = await insertTestUser();
    const filters = UsageAnalyticsFiltersSchema.parse({
      startDate: '2026-11-10T00:00:00.000Z',
      endDate: '2026-11-11T00:00:00.000Z',
      granularity: 'day',
    });
    const plan = await authorizeAndPlan({ user }, filters, 'test');
    if (!plan) throw new Error('Expected a plan');
    const deadlineAt = currentNow + 2000;
    jest.mocked(loadDailyDays).mockClear();
    jest.mocked(loadDailyDays).mockImplementationOnce(async () => {
      currentNow = deadlineAt;
      return new Set<string>();
    });
    const statement = jest.fn(() => sql`SELECT 1`);

    await expect(
      withUsageReadScope(
        () =>
          queryUsage(
            {
              ctx: { user },
              filters,
              plan,
              route: 'test',
              queryLabel: 'rollup-deadline-daily-days',
              groupsByHour: false,
            },
            statement
          ),
        { deadlineAt }
      )
    ).rejects.toMatchObject({ code: 'TIMEOUT' });

    expect(jest.mocked(loadDailyDays)).toHaveBeenCalledTimes(1);
    expect(statement).not.toHaveBeenCalled();
  });

  test('re-clamps the main usage statement timeout after loading daily metadata uses part of the deadline', async () => {
    const user = await insertTestUser();
    const filters = UsageAnalyticsFiltersSchema.parse({
      startDate: '2026-11-10T00:00:00.000Z',
      endDate: '2026-11-11T00:00:00.000Z',
      granularity: 'day',
    });
    const plan = await authorizeAndPlan({ user }, filters, 'test');
    if (!plan) throw new Error('Expected a plan');
    const deadlineAt = currentNow + 2000;
    jest.mocked(loadDailyDays).mockClear();
    jest.mocked(loadDailyDays).mockImplementationOnce(async () => {
      currentNow = deadlineAt - 400;
      return new Set<string>();
    });

    const rows = await withUsageReadScope(
      () =>
        queryUsage(
          {
            ctx: { user },
            filters,
            plan,
            route: 'test',
            queryLabel: 'rollup-remaining-budget',
            groupsByHour: false,
          },
          () => sql`SELECT current_setting('statement_timeout') AS timeout`
        ),
      { deadlineAt }
    );

    expect(jest.mocked(loadDailyDays)).toHaveBeenCalledTimes(1);
    expect(rows).toEqual([{ timeout: '400ms' }]);
  });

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

  test('clamps the live unbuilt savepoint timeout to the remaining deadline budget', async () => {
    const { user, filters, plan } = await prepareRecentUnbuiltRead();
    const deadlineAt = currentNow + 2000;
    jest.mocked(loadDailyDays).mockImplementationOnce(async () => {
      currentNow = deadlineAt - 400;
      return new Set<string>();
    });

    const rows = await withUsageReadScope(
      () =>
        queryUsage(
          {
            ctx: { user },
            filters,
            plan,
            route: 'test',
            queryLabel: 'live-savepoint-budget',
            groupsByHour: false,
          },
          () => sql`SELECT current_setting('statement_timeout') AS timeout`
        ),
      { deadlineAt }
    );

    expect(rows).toEqual([{ timeout: '200ms' }]);
  });

  test('floors the live unbuilt savepoint timeout at 1ms when 1ms remains', async () => {
    const { user, filters, plan } = await prepareRecentUnbuiltRead();
    const deadlineAt = currentNow + 2000;
    jest.mocked(loadDailyDays).mockImplementationOnce(async () => {
      currentNow = deadlineAt - 1;
      return new Set<string>();
    });

    const rows = await withUsageReadScope(
      () =>
        queryUsage(
          {
            ctx: { user },
            filters,
            plan,
            route: 'test',
            queryLabel: 'live-savepoint-floor',
            groupsByHour: false,
          },
          () => sql`SELECT current_setting('statement_timeout') AS timeout`
        ),
      { deadlineAt }
    );

    expect(rows).toEqual([{ timeout: '1ms' }]);
  });

  test('aborts before the live unbuilt savepoint when the deadline has elapsed', async () => {
    const { user, filters, plan } = await prepareRecentUnbuiltRead();
    const deadlineAt = currentNow + 2000;
    jest.mocked(loadDailyDays).mockImplementationOnce(async () => {
      currentNow = deadlineAt;
      return new Set<string>();
    });
    const statement = jest.fn(() => sql`SELECT 1`);

    await expect(
      withUsageReadScope(
        () =>
          queryUsage(
            {
              ctx: { user },
              filters,
              plan,
              route: 'test',
              queryLabel: 'live-savepoint-elapsed',
              groupsByHour: false,
            },
            statement
          ),
        { deadlineAt }
      )
    ).rejects.toMatchObject({ code: 'TIMEOUT' });

    expect(statement).not.toHaveBeenCalled();
  });
});
