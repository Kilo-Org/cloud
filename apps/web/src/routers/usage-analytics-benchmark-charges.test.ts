/**
 * Benchmark charges: the usage router procedure that groups the reserved
 * benchmark project namespace into pools and their concrete models, read from
 * `usage_hourly` in the test database.
 */
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { organization_memberships } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  BENCHMARK_PLATFORM_PROJECT_ID,
  BENCHMARK_PROJECT_PREFIX,
  benchmarkProjectId,
} from '@kilocode/auto-routing-contracts';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import { insertUsageHourly, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import {
  BenchmarkChargesInputSchema,
  MAX_BENCHMARK_MODELS_PER_POOL,
  usageAnalyticsRouter,
} from './usage-analytics-router';

const createCaller = createCallerFactory(usageAnalyticsRouter);

type TestUser = Awaited<ReturnType<typeof insertTestUser>>;

const ROUTER_ID = '0f3c2b1a-4d5e-4f60-8a9b-0c1d2e3f4a5b';
const OTHER_ROUTER_ID = 'aa11bb22-cc33-4d44-8e55-ff6677889900';
const HOUR_10 = '2026-11-10T10:00:00.000Z';

const baseInput = {
  startDate: '2026-11-10T00:00:00.000Z',
  endDate: '2026-11-11T00:00:00.000Z',
  granularity: 'day' as const,
};

let user: TestUser;
let other: TestUser;

function poolId(scope: 'user' | 'org', slug: string, routerId = ROUTER_ID): string {
  return benchmarkProjectId({ scope, slug, routerId });
}

function charges(input: Record<string, unknown> = {}, as: TestUser = user) {
  return createCaller({ user: as }).getBenchmarkCharges({ ...baseInput, ...input });
}

async function poolUsage(
  project: string | null,
  model: string | null,
  cost: number,
  requestCount: number,
  as: TestUser | null = user,
  organizationNumericId: number | null = null
) {
  await insertUsageHourly({
    hour: HOUR_10,
    userNumericId: as ? (as.user_numeric_id as number) : null,
    organizationNumericId,
    project,
    model,
    cost,
    marketCost: cost * 10,
    requestCount,
  });
}

beforeEach(async () => {
  await cleanupDbForTest();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-15T12:30:00.000Z'));
  clearUsageCoverageCacheForTest();
  await recordUsageHours('2026-11-01T00:00:00.000Z', '2026-12-15T12:00:00.000Z');
  user = await insertTestUser();
  other = await insertTestUser();
});

afterEach(() => {
  jest.restoreAllMocks();
  clearUsageCoverageCacheForTest();
});

describe('getBenchmarkCharges', () => {
  test('is empty when the caller has no benchmark usage', async () => {
    await poolUsage('my-workspace', 'model-a', 500, 5);
    await poolUsage(null, 'model-a', 500, 5);

    await expect(charges()).resolves.toEqual({
      status: 'empty',
      totalCostMicrodollars: 0,
      totalRequestCount: 0,
      pools: [],
      hasMorePools: false,
    });
  });

  test('groups a pool with its models, largest cost first', async () => {
    const id = poolId('user', 'my-pool');
    await poolUsage(id, 'model-a', 1_000_000, 2);
    await poolUsage(id, 'model-b', 3_000_000, 6);
    await poolUsage(id, 'model-a', 500_000, 1);

    await expect(charges()).resolves.toEqual({
      status: 'ok',
      totalCostMicrodollars: 4_500_000,
      totalRequestCount: 9,
      pools: [
        {
          projectId: id,
          poolSlug: 'my-pool',
          routerId: ROUTER_ID,
          poolScope: 'user',
          costMicrodollars: 4_500_000,
          requestCount: 9,
          models: [
            { model: 'model-b', costMicrodollars: 3_000_000, requestCount: 6 },
            { model: 'model-a', costMicrodollars: 1_500_000, requestCount: 3 },
          ],
          otherModelsCostMicrodollars: 0,
          otherModelsRequestCount: 0,
        },
      ],
      hasMorePools: false,
    });
  });

  test('folds models beyond the per-pool cap into the remainder', async () => {
    const id = poolId('user', 'wide-pool');
    const modelCount = MAX_BENCHMARK_MODELS_PER_POOL + 3;
    // model-00 is the cheapest, so the three cheapest are the ones folded away.
    for (let i = 0; i < modelCount; i++) {
      await poolUsage(id, `model-${String(i).padStart(2, '0')}`, (i + 1) * 100, 1);
    }

    const { pools } = await charges();

    expect(pools).toHaveLength(1);
    expect(pools[0].models).toHaveLength(MAX_BENCHMARK_MODELS_PER_POOL);
    expect(pools[0].models[0].model).toBe('model-22');
    expect(pools[0].models.at(-1)?.model).toBe('model-03');
    expect(pools[0].costMicrodollars).toBe((modelCount * (modelCount + 1) * 100) / 2);
    expect(pools[0].requestCount).toBe(modelCount);
    expect(pools[0].otherModelsCostMicrodollars).toBe(100 + 200 + 300);
    expect(pools[0].otherModelsRequestCount).toBe(3);
  });

  test('labels usage without a served model as unknown', async () => {
    await poolUsage(poolId('user', 'my-pool'), null, 10, 1);

    const { pools } = await charges();

    expect(pools[0].models).toEqual([{ model: 'unknown', costMicrodollars: 10, requestCount: 1 }]);
  });

  test('orders pools by cost and keeps two pools with one slug apart by router id', async () => {
    const first = poolId('user', 'shared-slug', ROUTER_ID);
    const second = poolId('user', 'shared-slug', OTHER_ROUTER_ID);
    await poolUsage(first, 'model-a', 100, 1);
    await poolUsage(second, 'model-a', 900, 3);

    const { pools } = await charges();

    expect(pools.map(pool => [pool.projectId, pool.routerId, pool.costMicrodollars])).toEqual([
      [second, OTHER_ROUTER_ID, 900],
      [first, ROUTER_ID, 100],
    ]);
  });

  test('caps the pools and says so when more have charges', async () => {
    await poolUsage(poolId('user', 'pool-a'), 'model-a', 300, 1);
    await poolUsage(poolId('user', 'pool-b'), 'model-a', 200, 1);
    await poolUsage(poolId('user', 'pool-c'), 'model-a', 100, 1);

    const capped = await charges({ poolLimit: 2 });

    expect(capped.pools.map(pool => pool.poolSlug)).toEqual(['pool-a', 'pool-b']);
    expect(capped.hasMorePools).toBe(true);
    // Totals cover the pools shown, not the hidden one.
    expect(capped.totalCostMicrodollars).toBe(500);

    const fitting = await charges({ poolLimit: 3 });

    expect(fitting.pools).toHaveLength(3);
    expect(fitting.hasMorePools).toBe(false);
  });

  test('uses the market cost when selected', async () => {
    await poolUsage(poolId('user', 'my-pool'), 'model-a', 100, 1);

    const { pools } = await charges({ costSource: 'market' });

    expect(pools[0].costMicrodollars).toBe(1_000);
  });

  test('drops reserved ids that are not pool ids and ignores other projects', async () => {
    await poolUsage(BENCHMARK_PLATFORM_PROJECT_ID, 'model-a', 1_000, 1);
    await poolUsage(`${BENCHMARK_PROJECT_PREFIX} / junk`, 'model-a', 2_000, 1);
    await poolUsage(
      `${BENCHMARK_PROJECT_PREFIX} / user/Bad_Slug/${ROUTER_ID}`,
      'model-a',
      4_000,
      1
    );
    await poolUsage(
      `${BENCHMARK_PROJECT_PREFIX}x / user/my-pool/${ROUTER_ID}`,
      'model-a',
      8_000,
      1
    );
    await poolUsage('my-workspace', 'model-a', 16_000, 1);
    await poolUsage(null, 'model-a', 32_000, 1);
    const id = poolId('user', 'my-pool');
    await poolUsage(id, 'model-a', 1, 1);

    const result = await charges();

    expect(result.pools.map(pool => pool.projectId)).toEqual([id]);
    expect(result.totalCostMicrodollars).toBe(1);
  });

  test('only reads the caller usage in the personal scope', async () => {
    await poolUsage(poolId('user', 'mine'), 'model-a', 10, 1);
    await poolUsage(poolId('user', 'theirs'), 'model-a', 20, 1, other);
    await poolUsage(poolId('user', 'anonymous'), 'model-a', 40, 1, null);

    const { pools } = await charges();

    expect(pools.map(pool => pool.poolSlug)).toEqual(['mine']);
  });

  describe('organizations', () => {
    let org: Awaited<ReturnType<typeof createTestOrganization>>;

    beforeEach(async () => {
      org = await createTestOrganization('Benchmark org', user.id, 0);
      await db
        .insert(organization_memberships)
        .values({ organization_id: org.id, kilo_user_id: other.id, role: 'member' });
      const orgNumericId = org.organization_numeric_id as number;
      await poolUsage(poolId('org', 'team'), 'model-a', 10, 1, user, orgNumericId);
      await poolUsage(poolId('org', 'team'), 'model-b', 20, 2, other, orgNumericId);
      await poolUsage(poolId('org', 'team'), 'model-c', 40, 4, null, orgNumericId);
      await poolUsage(poolId('user', 'personal'), 'model-a', 80, 8);
    });

    test('self view reads only the caller usage in the organization', async () => {
      const { pools } = await charges({ organizationId: org.id });

      expect(pools).toMatchObject([
        { poolSlug: 'team', poolScope: 'org', costMicrodollars: 10, requestCount: 1 },
      ]);
    });

    test('org-wide view reads every member but no anonymous usage', async () => {
      const { pools } = await charges({ organizationId: org.id, viewAs: 'org-wide' });

      expect(pools).toMatchObject([
        {
          poolSlug: 'team',
          costMicrodollars: 30,
          requestCount: 3,
          models: [
            { model: 'model-b', costMicrodollars: 20, requestCount: 2 },
            { model: 'model-a', costMicrodollars: 10, requestCount: 1 },
          ],
        },
      ]);
    });

    test('org-wide view requires a billing role', async () => {
      await expect(
        charges({ organizationId: org.id, viewAs: 'org-wide' }, other)
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    test('a member reads their own usage in self view', async () => {
      const { pools } = await charges({ organizationId: org.id }, other);

      expect(pools).toMatchObject([{ poolSlug: 'team', costMicrodollars: 20, requestCount: 2 }]);
    });
  });

  test('rejects another user in the personal scope', async () => {
    await expect(charges({ userIds: [other.id] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('BenchmarkChargesInputSchema', () => {
  test('bounds the pool limit and defaults it to the maximum', () => {
    expect(BenchmarkChargesInputSchema.parse(baseInput).poolLimit).toBe(100);
    expect(BenchmarkChargesInputSchema.safeParse({ ...baseInput, poolLimit: 0 }).success).toBe(
      false
    );
    expect(BenchmarkChargesInputSchema.safeParse({ ...baseInput, poolLimit: 101 }).success).toBe(
      false
    );
  });

  test('does not accept a client-supplied benchmarkProjects flag', () => {
    const parsed = BenchmarkChargesInputSchema.parse({ ...baseInput, benchmarkProjects: false });
    expect('benchmarkProjects' in parsed).toBe(false);
  });

  test('requires an ordered date window', () => {
    expect(
      BenchmarkChargesInputSchema.safeParse({
        ...baseInput,
        startDate: baseInput.endDate,
        endDate: baseInput.startDate,
      }).success
    ).toBe(false);
  });
});
