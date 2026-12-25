/**
 * Which rows the usage analytics procedures read: `usage_hourly` or
 * `usage_daily` for the rollups, or live `microdollar_usage` for sales demo
 * organizations. A source is proven by changing the table the other source
 * would have read, or by deleting it, and by results that must not change.
 */
import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';

import {
  microdollar_usage,
  microdollar_usage_metadata,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  benchmarkProjectId,
  BENCHMARK_PLATFORM_PROJECT_ID,
} from '@kilocode/auto-routing-contracts';
import { canonicalFeatureName } from '@/lib/usage-analytics/canonical-features';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import { loadDailyDays, usageSourceSql } from '@/lib/usage-analytics/query';
import { createSalesDemoOrganization } from '@/lib/organizations/sales-demo';
import { demoOrganizationSettings } from '@/lib/organizations/sales-demo-settings';
import { rebuildUsageDailyDay, usageDailyDaysToBuild } from '@/lib/usage-daily-rollup';
import { rebuildUsageHourlyHour, USAGE_HOURLY_START } from '@/lib/usage-hourly-rollup';
import {
  insertUsageHourly,
  lookupId,
  recordUsageHours,
  type UsageHourlyFixture,
} from '@/tests/helpers/usage-hourly.helper';
import { usageAnalyticsRouter } from './usage-analytics-router';

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/utils.server'),
  errorExceptInTest: jest.fn(),
  logExceptInTest: jest.fn(),
}));

const createCaller = createCallerFactory(usageAnalyticsRouter);

type TestUser = Awaited<ReturnType<typeof insertTestUser>>;

const REAL_NOW = Date.now();
const DAY_MS = 24 * 60 * 60 * 1000;

const NOW = '2026-12-15T12:30:00.000Z';
const BUILT_FROM = '2026-10-01T00:00:00.000Z';
const BUILT_UNTIL = '2026-12-15T12:00:00.000Z';
const LIVE_UNTIL = '2026-12-16T00:00:00.000Z';
const CURRENT_HOUR_END = '2026-12-15T13:00:00.000Z';

const ROUTER_ID = '0f3c2b1a-4d5e-4f60-8a9b-0c1d2e3f4a5b';
const USER_POOL = benchmarkProjectId({ scope: 'user', slug: 'pool-user', routerId: ROUTER_ID });
const ORG_POOL = benchmarkProjectId({ scope: 'org', slug: 'pool-org', routerId: ROUTER_ID });

let user: TestUser;
let other: TestUser;

function callerFor(testUser: TestUser = user) {
  return createCaller({ user: testUser });
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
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

async function organizationNumericId(organization: { id: string }): Promise<number> {
  const [row] = await db
    .select({ id: organizations.organization_numeric_id })
    .from(organizations)
    .where(eq(organizations.id, organization.id));
  return row.id as number;
}

async function addMember(organization: { id: string }, member: TestUser): Promise<void> {
  await db
    .insert(organization_memberships)
    .values({ organization_id: organization.id, kilo_user_id: member.id, role: 'member' });
}

async function buildDailyDays(days: string[]): Promise<void> {
  for (const day of days) await rebuildUsageDailyDay(day, { db });
}

async function buildAllCompleteDailyDays(): Promise<void> {
  await buildDailyDays(await usageDailyDaysToBuild(db));
}

/** Makes a built `usage_daily` day report a thousand times the requests and cost it holds. */
async function tamperDaily(...days: string[]): Promise<void> {
  const where = days.length === 0 ? sql`true` : sql`day = ANY(${sql.param(days)}::date[])`;
  await db.execute(sql`
    UPDATE usage_daily
    SET request_count = request_count * 1000, cost_microdollars = cost_microdollars * 1000
    WHERE ${where}
  `);
}

async function requestCount(input: Record<string, unknown>, as: TestUser = user): Promise<number> {
  const summary = await callerFor(as).getSummary({
    startDate: '2026-11-01T00:00:00.000Z',
    endDate: '2026-12-16T00:00:00.000Z',
    granularity: 'day',
    ...input,
  });
  return summary.requestCount;
}

async function breakdownOf(
  dimension: Parameters<ReturnType<typeof callerFor>['getBreakdown']>[0]['dimension'],
  input: Record<string, unknown>,
  as: TestUser = user
): Promise<Record<string, number>> {
  const { breakdown } = await callerFor(as).getBreakdown({
    startDate: '2026-11-01T00:00:00.000Z',
    endDate: '2026-12-16T00:00:00.000Z',
    granularity: 'day',
    dimension,
    metric: 'requests',
    limit: 100,
    ...input,
  });
  return Object.fromEntries(breakdown.map(item => [item.key, item.value]));
}

// ---------------------------------------------------------------------------
// A snapshot of every procedure over a scope, to compare between two sources
// ---------------------------------------------------------------------------

type Scope = { name: string; input: Record<string, unknown>; as: TestUser };
type Windows = { start: string; end: string; hourStart: string; hourEnd: string };

/** Sorts every array, since the table order `1 DESC, cost DESC` does not order ties. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .map(item => JSON.stringify(canonical(item)))
      .sort()
      .map(item => JSON.parse(item) as unknown);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

function filterVariants(self: TestUser | null): Record<string, Record<string, unknown>> {
  return {
    model: { models: ['acme/alpha'] },
    routedModel: { models: ['acme/served'] },
    excludedModel: { excludedModels: ['acme/beta', 'unknown'] },
    canonicalFeature: { features: ['vscode'] },
    excludedFeature: { excludedFeatures: ['cli'] },
    unknownFeature: { features: ['unknown'] },
    noProject: { projects: [''] },
    excludedProject: { excludedProjects: ['proj-a', ''] },
    unknownProvider: { providers: ['unknown'] },
    excludedProvider: { excludedProviders: ['unknown'] },
    modes: { modes: ['code', 'unknown'] },
    inference: { inferenceProviders: ['infra-1'], excludedAutoModels: ['unknown'] },
    includedUser: { userIds: [(self ?? user).id] },
    excludedUser: { excludedUserIds: [(self ?? user).id] },
  };
}

const TIMESERIES = [
  ['day', 'cost', undefined],
  ['day', 'requests', 'model'],
  ['week', 'cost', 'feature'],
  ['week', 'tokens', 'provider'],
  ['week', 'requests', 'project'],
  ['month', 'requests', 'mode'],
  ['month', 'cost', 'user'],
  ['month', 'avgGenerationTimeMs', 'inferenceProvider'],
  ['day', 'cacheHitRatio', 'autoModel'],
  ['day', 'errorRate', undefined],
] as const;

const BREAKDOWN_DIMENSIONS = [
  'feature',
  'model',
  'mode',
  'user',
  'provider',
  'project',
  'autoModel',
  'inferenceProvider',
  'organization',
] as const;

const TABLES = [
  [[], 'day'],
  [['model'], 'week'],
  [['feature', 'mode'], 'month'],
  [['provider', 'inferenceProvider', 'project'], 'day'],
  [['user', 'model', 'autoModel'], 'week'],
  [['project'], 'month'],
] as const;

function queryPlan(scope: Scope, windows: Windows): Record<string, () => Promise<unknown>> {
  const caller = callerFor(scope.as);
  const base = { startDate: windows.start, endDate: windows.end, ...scope.input };
  const hourly = { ...base, startDate: windows.hourStart, endDate: windows.hourEnd };
  const plan: Record<string, () => Promise<unknown>> = {};

  for (const granularity of ['day', 'week', 'month'] as const) {
    for (const costSource of ['cost', 'market'] as const) {
      plan[`summary ${granularity} ${costSource}`] = () =>
        caller.getSummary({ ...base, granularity, costSource });
    }
    plan[`charges ${granularity}`] = () => caller.getBenchmarkCharges({ ...base, granularity });
  }
  for (const [granularity, metric, splitBy] of TIMESERIES) {
    plan[`timeseries ${granularity} ${metric} ${splitBy}`] = () =>
      caller.getTimeseries({ ...base, granularity, metric, splitBy });
  }
  for (const dimension of BREAKDOWN_DIMENSIONS) {
    plan[`breakdown ${dimension}`] = () =>
      caller.getBreakdown({ ...base, granularity: 'day', dimension, metric: 'cost', limit: 100 });
  }
  plan['breakdown model month tokens'] = () =>
    caller.getBreakdown({
      ...base,
      granularity: 'month',
      dimension: 'model',
      metric: 'tokens',
      limit: 100,
    });
  for (const [groupBy, granularity] of TABLES) {
    plan[`table ${granularity} ${groupBy.join('+')}`] = () =>
      caller.getTable({ ...base, granularity, groupBy: [...groupBy] });
  }
  const isSelfView = !scope.input.organizationIds && scope.input.viewAs !== 'org-wide';
  for (const [name, filters] of Object.entries(filterVariants(isSelfView ? scope.as : null))) {
    const filtered = { ...base, ...filters };
    plan[`filter ${name} summary`] = () => caller.getSummary({ ...filtered, granularity: 'day' });
    plan[`filter ${name} breakdown`] = () =>
      caller.getBreakdown({
        ...filtered,
        granularity: 'week',
        dimension: 'model',
        metric: 'requests',
        limit: 100,
      });
    plan[`filter ${name} table`] = () =>
      caller.getTable({ ...filtered, granularity: 'day', groupBy: ['feature', 'project'] });
  }

  plan['hour summary'] = () => caller.getSummary({ ...hourly, granularity: 'hour' });
  plan['hour timeseries'] = () =>
    caller.getTimeseries({ ...hourly, granularity: 'hour', metric: 'requests', splitBy: 'model' });
  plan['hour table'] = () =>
    caller.getTable({ ...hourly, granularity: 'hour', groupBy: ['feature', 'model'] });
  plan['hour breakdown'] = () =>
    caller.getBreakdown({
      ...hourly,
      granularity: 'hour',
      dimension: 'provider',
      metric: 'requests',
      limit: 100,
    });
  plan['hour charges'] = () => caller.getBenchmarkCharges({ ...hourly, granularity: 'hour' });
  return plan;
}

async function snapshot(
  scopes: Scope[],
  windows: Windows
): Promise<Record<string, Record<string, unknown>>> {
  const snapshots: Record<string, Record<string, unknown>> = {};
  for (const scope of scopes) {
    const entries = Object.entries(queryPlan(scope, windows));
    const results: Record<string, unknown> = {};
    for (let index = 0; index < entries.length; index += 8) {
      await Promise.all(
        entries.slice(index, index + 8).map(async ([name, run]) => {
          results[name] = canonical(await run());
        })
      );
    }
    snapshots[scope.name] = results;
  }
  return snapshots;
}

type UserBreakdownResult = {
  breakdown: { key: string; label: string; value: number; percentage: number }[];
  totalValue: number;
  effectiveGranularity: string;
};

function userBreakdownOf(result: unknown): UserBreakdownResult {
  return result as UserBreakdownResult;
}

/**
 * User labels follow the organization's sales demo setting: a rollup read of
 * an ordinary organization labels members by email, while a sales demo's live
 * read prefers the display name. Drop those labels before comparing a snapshot
 * taken on each side of the setting, and keep the remaining values ordered by
 * their content since canonical() sorted the original labels.
 */
function withoutUserBreakdownLabels(
  snapshots: Record<string, Record<string, unknown>>
): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(snapshots).map(([scope, results]) => [
      scope,
      {
        ...results,
        'breakdown user': {
          ...userBreakdownOf(results['breakdown user']),
          breakdown: userBreakdownOf(results['breakdown user'])
            .breakdown.map(({ label: _label, ...item }) => item)
            .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        },
      },
    ])
  );
}

function expectSnapshotsEqual(
  actual: Record<string, Record<string, unknown>>,
  expected: Record<string, Record<string, unknown>>
): void {
  expect(Object.keys(actual)).toEqual(Object.keys(expected));
  for (const name of Object.keys(expected)) {
    expect(actual[name]).toEqual(expected[name]);
  }
}

function nonEmptyResults(results: Record<string, unknown>): number {
  return Object.values(results).filter(result => {
    const text = JSON.stringify(result);
    return !text.includes('"requestCount":0,') && !text.includes('[]') && !text.includes('"empty"');
  }).length;
}

// ---------------------------------------------------------------------------
// Reading usage_daily
// ---------------------------------------------------------------------------

const PARITY_DAYS = [
  '2026-10-30',
  '2026-10-31',
  '2026-11-01',
  '2026-11-02',
  '2026-11-08',
  '2026-11-09',
  '2026-11-14',
  '2026-11-30',
  '2026-12-01',
  '2026-12-13',
  '2026-12-14',
  '2026-12-15',
];

function pick<T>(values: readonly T[], index: number, modulus: number): T {
  return values[(index % modulus) % values.length];
}

function parityFixtures(organizations: { a: number; b: number }): UsageHourlyFixture[] {
  const owners = [
    { userNumericId: user.user_numeric_id, organizationNumericId: null },
    { userNumericId: other.user_numeric_id, organizationNumericId: null },
    { userNumericId: user.user_numeric_id, organizationNumericId: organizations.a },
    { userNumericId: other.user_numeric_id, organizationNumericId: organizations.a },
    { userNumericId: user.user_numeric_id, organizationNumericId: organizations.b },
    { userNumericId: other.user_numeric_id, organizationNumericId: organizations.b },
  ];
  const models = [
    { model: 'acme/alpha', requestedModel: 'acme/alpha' },
    { model: 'acme/beta', requestedModel: 'acme/beta' },
    { model: 'acme/served', requestedModel: 'openrouter/auto' },
    { model: 'acme/gamma', requestedModel: null },
    { model: null, requestedModel: 'acme/delta' },
  ];
  const fixtures: UsageHourlyFixture[] = [];
  let index = 0;
  for (const day of PARITY_DAYS) {
    for (const hour of day === '2026-12-15' ? [3, 10] : [2, 9, 17]) {
      for (let copy = 0; copy < 3; copy++, index++) {
        const requests = 1 + (index % 3);
        const hasLatency = index % 4 !== 3;
        fixtures.push({
          hour: `${day}T${String(hour).padStart(2, '0')}:00:00.000Z`,
          ...owners[index % owners.length],
          ...models[index % models.length],
          provider: pick(['gateway-a', 'gateway-b', null], index, 3),
          inferenceProvider: pick(['infra-1', 'infra-2', null, 'infra-1'], index, 4),
          feature: pick(
            ['vscode-extension', 'cli', 'vscode', 'cloud-agent', 'kiloclaw', null, 'slack'],
            index,
            7
          ),
          mode: pick(['code', 'plan', 'debug', null], index, 11),
          autoModel: pick(['kilo-auto/balanced', null, 'kilo-auto/frontier'], index, 9),
          project: pick(
            ['proj-a', 'proj-b', null, USER_POOL, ORG_POOL, BENCHMARK_PLATFORM_PROJECT_ID],
            index,
            13
          ),
          isFree: index % 5 === 0,
          isUserByok: index % 7 === 0,
          requestCount: requests,
          errorCount: index % 6 === 0 ? 1 : 0,
          cancelledCount: index % 8 === 0 ? 1 : 0,
          inputTokens: 100 + index * 7,
          outputTokens: 50 + index * 3,
          cacheWriteTokens: (index % 4) * 10,
          cacheHitTokens: index * 5,
          cost: 1_000 + index * 137,
          marketCost: 1_500 + index * 91,
          latencyMsSum: hasLatency ? 200 + index * 13 : 0,
          latencyCount: hasLatency ? requests : 0,
          generationTimeMsSum: hasLatency ? 80 + index * 5 : 0,
          generationTimeCount: hasLatency ? requests : 0,
        });
      }
    }
  }
  return fixtures;
}

describe('reading usage_daily', () => {
  test('gives the same results as usage_hourly for every procedure and scope', async () => {
    const orgA = await createTestOrganization('Parity A', user.id, 0);
    const orgB = await createTestOrganization('Parity B', user.id, 0);
    await addMember(orgA, other);
    for (const fixture of parityFixtures({
      a: await organizationNumericId(orgA),
      b: await organizationNumericId(orgB),
    })) {
      await insertUsageHourly(fixture);
    }
    const scopes: Scope[] = [
      { name: 'personal', input: {}, as: user },
      { name: 'personal and organizations', input: { personalScope: 'include-orgs' }, as: user },
      {
        name: 'organization-wide',
        input: { organizationId: orgA.id, viewAs: 'org-wide' },
        as: user,
      },
      { name: 'organization self', input: { organizationId: orgA.id }, as: other },
      { name: 'organizations', input: { organizationIds: [orgA.id, orgB.id] }, as: user },
    ];
    const windows: Windows = {
      start: '2026-10-01T00:00:00.000Z',
      end: '2026-12-16T00:00:00.000Z',
      hourStart: '2026-12-15T00:00:00.000Z',
      hourEnd: '2026-12-15T12:00:00.000Z',
    };

    const fromHourly = await snapshot(scopes, windows);
    for (const scope of scopes) {
      expect(nonEmptyResults(fromHourly[scope.name])).toBeGreaterThan(70);
    }

    await buildAllCompleteDailyDays();
    await db.execute(sql`DELETE FROM usage_hourly WHERE hour < '2026-12-15T00:00:00Z'`);
    const [{ count }] = (
      await db.execute<{ count: number }>(sql`SELECT count(*)::int AS count FROM usage_daily`)
    ).rows;
    expect(count).toBeGreaterThan(50);

    expectSnapshotsEqual(await snapshot(scopes, windows), fromHourly);
  }, 180_000);

  test('reads usage_daily for built days of a week and month read', async () => {
    for (const day of ['2026-11-09', '2026-11-10']) {
      await insertUsageHourly({
        hour: `${day}T10:00:00.000Z`,
        userNumericId: user.user_numeric_id,
        requestCount: 2,
        cost: 100,
      });
    }
    await buildDailyDays(['2026-11-09', '2026-11-10']);
    await tamperDaily();

    for (const granularity of ['day', 'week', 'month'] as const) {
      await expect(requestCount({ granularity })).resolves.toBe(4_000);
    }
  });

  test('keeps statements that group by hour on usage_hourly, and reads usage_daily for the rest of an hourly view', async () => {
    for (const day of ['2026-11-10', '2026-11-11', '2026-11-12']) {
      for (const hour of [4, 10, 22]) {
        await insertUsageHourly({
          hour: `${day}T${String(hour).padStart(2, '0')}:00:00.000Z`,
          userNumericId: user.user_numeric_id,
          model: `acme/model-${hour}`,
          feature: hour === 10 ? 'cli' : 'vscode',
          requestCount: hour,
          cost: 10 * hour,
        });
      }
    }
    const window = { startDate: '2026-11-10T00:00:00.000Z', endDate: '2026-11-13T00:00:00.000Z' };
    const hourly = async () => ({
      timeseries: await callerFor().getTimeseries({
        ...window,
        granularity: 'hour',
        metric: 'requests',
        splitBy: 'model',
      }),
      table: await callerFor().getTable({
        ...window,
        granularity: 'hour',
        groupBy: ['model', 'feature'],
      }),
    });
    const totals = async () => ({
      summary: (await callerFor().getSummary({ ...window, granularity: 'hour' })).requestCount,
      breakdown: (
        await callerFor().getBreakdown({
          ...window,
          granularity: 'hour',
          dimension: 'feature',
          metric: 'requests',
        })
      ).totalValue,
    });
    const expected = await hourly();
    expect(expected.table.rows).toHaveLength(9);
    await expect(totals()).resolves.toEqual({
      summary: 3 * (4 + 10 + 22),
      breakdown: 3 * (4 + 10 + 22),
    });

    await buildDailyDays(['2026-11-10', '2026-11-11', '2026-11-12']);
    await tamperDaily();

    await expect(hourly()).resolves.toEqual(expected);
    await expect(totals()).resolves.toEqual({
      summary: 3 * (4 + 10 + 22) * 1_000,
      breakdown: 3 * (4 + 10 + 22) * 1_000,
    });
    await expect(requestCount({ granularity: 'day' })).resolves.toBe(3 * (4 + 10 + 22) * 1_000);
  });

  test('reads a day that is not whole in the coverage from usage_hourly', async () => {
    for (const [hour, requests] of [
      ['2026-11-20T03:00:00.000Z', 1],
      ['2026-11-20T10:00:00.000Z', 2],
      ['2026-11-21T10:00:00.000Z', 4],
    ] as const) {
      await insertUsageHourly({
        hour,
        userNumericId: user.user_numeric_id,
        requestCount: requests,
        cost: 100,
      });
    }
    await buildDailyDays(['2026-11-20', '2026-11-21']);
    await tamperDaily();
    await db.execute(sql`DELETE FROM usage_hourly_hours WHERE hour = '2026-11-20T05:00:00Z'`);
    clearUsageCoverageCacheForTest();

    await expect(callerFor().getCoverage()).resolves.toMatchObject({
      startDate: '2026-11-20T06:00:00.000Z',
    });
    await expect(
      requestCount({
        startDate: '2026-11-20T00:00:00.000Z',
        endDate: '2026-11-21T00:00:00.000Z',
        allowPartialHistory: true,
      })
    ).resolves.toBe(2);
    await expect(
      requestCount({
        startDate: '2026-11-20T00:00:00.000Z',
        endDate: '2026-11-22T00:00:00.000Z',
        allowPartialHistory: true,
      })
    ).resolves.toBe(2 + 4_000);
  });

  test('reads the newest day, which is not built, from usage_hourly', async () => {
    const fixtures = [
      ['2026-12-13T10:00:00.000Z', 1],
      ['2026-12-14T10:00:00.000Z', 2],
      ['2026-12-15T03:00:00.000Z', 3],
    ] as const;
    for (const [hour, requests] of fixtures) {
      await insertUsageHourly({
        hour,
        userNumericId: user.user_numeric_id,
        requestCount: requests,
        cost: 100 * requests,
      });
    }
    await buildDailyDays(['2026-12-14']);
    await tamperDaily();
    await expect(rebuildUsageDailyDay('2026-12-15', { db })).rejects.toThrow();

    const window = { startDate: '2026-12-13T00:00:00.000Z', endDate: '2026-12-16T00:00:00.000Z' };
    await expect(requestCount(window)).resolves.toBe(1 + 2_000 + 3);
    const { timeseries } = await callerFor().getTimeseries({
      ...window,
      granularity: 'day',
      metric: 'requests',
    });
    expect(timeseries.map(point => point.value)).toEqual([1, 2_000, 3]);
    await expect(callerFor().getSummary({ ...window, granularity: 'day' })).resolves.toMatchObject({
      costMicrodollars: 100 + 200_000 + 300,
    });
  });

  test('reads a day whose hour was rebuilt since from usage_hourly, and its built neighbours from usage_daily', async () => {
    for (const day of ['2026-11-09', '2026-11-10', '2026-11-11']) {
      await insertUsageHourly({
        hour: `${day}T10:00:00.000Z`,
        userNumericId: user.user_numeric_id,
        requestCount: 2,
        cost: 100,
      });
    }
    await buildDailyDays(['2026-11-09', '2026-11-10', '2026-11-11']);
    await tamperDaily();
    await db.execute(sql`
      UPDATE usage_hourly_hours SET built_at = now() + interval '1 minute'
      WHERE hour = '2026-11-10T05:00:00Z'
    `);
    const window = { startDate: '2026-11-09T00:00:00.000Z', endDate: '2026-11-12T00:00:00.000Z' };

    await expect(requestCount(window)).resolves.toBe(2_000 + 2 + 2_000);

    await rebuildUsageDailyDay('2026-11-10', { db });
    await tamperDaily('2026-11-10');
    await expect(requestCount(window)).resolves.toBe(2_000 + 2_000 + 2_000);
  });

  test('reads a day without a usage_daily_days record from usage_hourly', async () => {
    await insertUsageHourly({
      hour: '2026-11-10T10:00:00.000Z',
      userNumericId: user.user_numeric_id,
      requestCount: 2,
    });
    await buildDailyDays(['2026-11-10']);
    await tamperDaily();
    await db.execute(sql`DELETE FROM usage_daily_days`);

    await expect(
      requestCount({
        startDate: '2026-11-10T00:00:00.000Z',
        endDate: '2026-11-11T00:00:00.000Z',
      })
    ).resolves.toBe(2);
  });
});

describe('loadDailyDays', () => {
  const window = { start: '2026-11-09T00:00:00.000Z', end: '2026-11-13T00:00:00.000Z' };

  async function build(day: string): Promise<void> {
    await insertUsageHourly({ hour: `${day}T10:00:00.000Z`, userNumericId: 1 });
    await rebuildUsageDailyDay(day, { db });
  }

  test('returns the built days inside the window', async () => {
    await build('2026-11-09');
    await build('2026-11-11');
    await build('2026-11-13');
    await build('2026-11-08');

    await expect(loadDailyDays(db, window)).resolves.toEqual(new Set(['2026-11-09', '2026-11-11']));
  });

  test('leaves out a day the window only partly covers', async () => {
    await build('2026-11-09');
    await build('2026-11-12');

    await expect(
      loadDailyDays(db, { start: '2026-11-09T06:00:00.000Z', end: '2026-11-12T18:00:00.000Z' })
    ).resolves.toEqual(new Set());
  });

  test('leaves out a day with an hour rebuilt after the day was', async () => {
    await build('2026-11-09');
    await build('2026-11-10');
    await db.execute(sql`
      UPDATE usage_hourly_hours SET built_at = now() + interval '1 minute'
      WHERE hour = '2026-11-10T23:00:00Z'
    `);

    await expect(loadDailyDays(db, window)).resolves.toEqual(new Set(['2026-11-09']));
  });

  test('keeps a day whose newest hour was built before the day', async () => {
    await build('2026-11-09');
    await db.execute(sql`
      UPDATE usage_hourly_hours SET built_at = now() - interval '1 day'
      WHERE hour = '2026-11-09T23:00:00Z'
    `);

    await expect(loadDailyDays(db, window)).resolves.toEqual(new Set(['2026-11-09']));
  });

  test('leaves out a recorded day with fewer than 24 hours recorded', async () => {
    await build('2026-11-09');
    await build('2026-11-10');
    await db.execute(sql`DELETE FROM usage_hourly_hours WHERE hour = '2026-11-10T05:00:00Z'`);

    await expect(loadDailyDays(db, window)).resolves.toEqual(new Set(['2026-11-09']));
  });

  test('leaves out days the rollup has not recorded', async () => {
    await insertUsageHourly({ hour: '2026-11-09T10:00:00.000Z', userNumericId: 1 });

    await expect(loadDailyDays(db, window)).resolves.toEqual(new Set());
  });

  test('is empty for a window without a whole day', async () => {
    await build('2026-11-09');

    await expect(
      loadDailyDays(db, { start: '2026-11-09T01:00:00.000Z', end: '2026-11-09T23:00:00.000Z' })
    ).resolves.toEqual(new Set());
  });
});

// ---------------------------------------------------------------------------
// Sales demo organizations
// ---------------------------------------------------------------------------

type RawUsage = {
  createdAt: string;
  userId: string;
  organizationId: string | null;
  model?: string | null;
  requestedModel?: string | null;
  provider?: string | null;
  inferenceProvider?: string | null;
  project?: string | null;
  feature?: string | null;
  mode?: string | null;
  autoModel?: string | null;
  isFree?: boolean | null;
  isUserByok?: boolean | null;
  cancelled?: boolean | null;
  hasError?: boolean;
  latency?: number | null;
  generationTime?: number | null;
  marketCost?: number | null;
  cost?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheWriteTokens?: number;
  cacheHitTokens?: number;
  metadata?: 'none' | 'undated' | 'dated';
};

async function insertRawUsage(raw: RawUsage): Promise<string> {
  const id = randomUUID();
  await db.insert(microdollar_usage).values({
    id,
    kilo_user_id: raw.userId,
    organization_id: raw.organizationId,
    cost: raw.cost ?? 100,
    input_tokens: raw.inputTokens ?? 1_000,
    output_tokens: raw.outputTokens ?? 500,
    cache_write_tokens: raw.cacheWriteTokens ?? 50,
    cache_hit_tokens: raw.cacheHitTokens ?? 200,
    created_at: raw.createdAt,
    provider: raw.provider === undefined ? 'gateway-a' : raw.provider,
    model: raw.model === undefined ? 'acme/alpha' : raw.model,
    requested_model: raw.requestedModel === undefined ? 'acme/alpha' : raw.requestedModel,
    inference_provider: raw.inferenceProvider === undefined ? 'infra-1' : raw.inferenceProvider,
    project_id: raw.project === undefined ? null : raw.project,
    has_error: raw.hasError ?? false,
  });
  if (raw.metadata === 'none') return id;
  await db.insert(microdollar_usage_metadata).values({
    id,
    created_at: raw.metadata === 'undated' ? null : raw.createdAt,
    feature_id: await lookupId('feature', raw.feature),
    mode_id: await lookupId('mode', raw.mode),
    auto_model_id: await lookupId('autoModel', raw.autoModel),
    is_user_byok: raw.isUserByok === undefined ? false : raw.isUserByok,
    is_free: raw.isFree === undefined ? false : raw.isFree,
    cancelled: raw.cancelled === undefined ? false : raw.cancelled,
    latency: raw.latency ?? null,
    generation_time: raw.generationTime ?? null,
    market_cost: raw.marketCost ?? null,
  });
  return id;
}

async function makeDemo(organization: { id: string }): Promise<void> {
  await db
    .update(organizations)
    .set({ settings: demoOrganizationSettings(new Date()) })
    .where(eq(organizations.id, organization.id));
}

test('routed model labels and filters agree across daily, hourly and live rows', async () => {
  const model = 'deepseek/deepseek-v4.1-flash-1017';
  const alias = '~deepseek/deepseek-flash-latest';
  const free = 'z-ai/glm-5.3:free';
  const fixtures = [
    { requestedModel: alias, model: 'deepseek-v4-1-flash-1017' },
    { requestedModel: 'typesafe/jev-router', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017' },
    { requestedModel: model, model: 'provider/deployment' },
    { requestedModel: '~z-ai/glm-latest:free', model: 'zai-org/GLM-5.3' },
    { requestedModel: 'openrouter/free', model: 'z-ai/glm-5.3-20260816:free' },
    { requestedModel: alias, model: 'unknown' },
  ];
  for (const createdAt of [
    '2026-12-14T12:15:00Z',
    '2026-12-15T11:15:00Z',
    '2026-12-15T12:15:00Z',
  ]) {
    for (const fixture of fixtures) {
      await insertRawUsage({ ...fixture, userId: user.id, organizationId: null, createdAt });
    }
  }
  await rebuildUsageHourlyHour('2026-12-14T12:00:00.000Z', { db });
  await rebuildUsageHourlyHour('2026-12-15T11:00:00.000Z', { db });
  await buildDailyDays(['2026-12-14']);
  await expect(breakdownOf('model', {})).resolves.toEqual({ [model]: 9, [free]: 6, [alias]: 3 });
  await expect(requestCount({ models: [model] })).resolves.toBe(9);
  await expect(requestCount({ models: [free] })).resolves.toBe(6);
  await expect(requestCount({ excludedModels: [free, model] })).resolves.toBe(3);
  await expect(requestCount({ models: ['z-ai/glm-5.3'] })).resolves.toBe(0);
});

const DEMO_USAGE_DAYS = ['2026-11-10', '2026-11-11', '2026-11-27', '2026-12-01', '2026-12-14'];

const VARIED_MODELS = [
  { model: 'acme/alpha', requestedModel: 'acme/alpha' },
  { model: 'acme/beta', requestedModel: 'acme/beta' },
  { model: 'acme/served', requestedModel: 'openrouter/auto' },
  { model: 'acme/gamma', requestedModel: null },
  { model: null, requestedModel: 'acme/delta' },
  { model: 'acme/epsilon', requestedModel: '~acme/alias' },
];

type RawUsageOwner = { userId: string; organizationId: string | null };

/** A raw usage call whose dimensions and measures vary with `index`. */
function variedUsage(index: number, createdAt: string, owner: RawUsageOwner): RawUsage {
  return {
    createdAt,
    ...owner,
    ...VARIED_MODELS[index % VARIED_MODELS.length],
    provider: pick(['gateway-a', 'gateway-b', null], index, 3),
    inferenceProvider: pick(['infra-1', 'infra-2', null, 'infra-1'], index, 4),
    project: pick(['proj-a', 'proj-b', null, USER_POOL, ORG_POOL], index, 13),
    feature: pick(['vscode-extension', 'cli', 'vscode', 'cloud-agent', null, 'slack'], index, 7),
    mode: pick(['code', 'plan', null], index, 11),
    autoModel: pick(['kilo-auto/balanced', null], index, 9),
    isFree: index % 5 === 0,
    isUserByok: index % 7 === 0,
    cancelled: index % 8 === 0,
    hasError: index % 6 === 0,
    latency: index % 4 === 3 ? null : 120.4 + index,
    generationTime: index % 5 === 3 ? null : 60.5 + index,
    marketCost: index % 3 === 0 ? null : 1_500 + index * 91,
    cost: 1_000 + index * 137,
    inputTokens: 100 + index * 7,
    outputTokens: 50 + index * 3,
    cacheWriteTokens: (index % 4) * 10,
    cacheHitTokens: index * 5,
    metadata: index % 9 === 0 ? 'none' : 'dated',
  };
}

function demoUsage(organizationId: string): RawUsage[] {
  const owners = [user.id, other.id, 'anon:sales-demo-parity'];
  const rows: RawUsage[] = [];
  let index = 0;
  for (const day of DEMO_USAGE_DAYS) {
    for (const hour of [1, 8, 15, 22]) {
      for (let copy = 0; copy < 2; copy++, index++) {
        const createdAt = `${day}T${String(hour).padStart(2, '0')}:${10 + copy * 20}:30.000Z`;
        rows.push(
          variedUsage(index, createdAt, { userId: pick(owners, index, 7), organizationId })
        );
      }
    }
  }
  return rows;
}

async function buildHoursOf(rows: RawUsage[]): Promise<void> {
  const hours = new Set(
    rows.map(row => iso(Math.floor(Date.parse(row.createdAt) / 3_600_000) * 3_600_000))
  );
  for (const hour of hours) await rebuildUsageHourlyHour(hour, { db });
}

describe('sales demo organizations', () => {
  test('read live usage with the same results the rollup gives', async () => {
    const demo = await createTestOrganization('Demo parity', user.id, 0);
    await addMember(demo, other);
    const rows = demoUsage(demo.id);
    for (const row of rows) await insertRawUsage(row);
    await buildHoursOf(rows);
    const scopes: Scope[] = [
      {
        name: 'organization-wide',
        input: { organizationId: demo.id, viewAs: 'org-wide' },
        as: user,
      },
      { name: 'organization self', input: { organizationId: demo.id }, as: user },
      { name: 'organization self member', input: { organizationId: demo.id }, as: other },
      { name: 'organizations', input: { organizationIds: [demo.id] }, as: user },
    ];
    const windows: Windows = {
      start: '2026-11-01T00:00:00.000Z',
      end: '2026-12-15T00:00:00.000Z',
      hourStart: '2026-11-10T00:00:00.000Z',
      hourEnd: '2026-11-12T00:00:00.000Z',
    };

    const fromRollup = await snapshot(scopes, windows);
    for (const scope of scopes) {
      expect(nonEmptyResults(fromRollup[scope.name])).toBeGreaterThan(70);
    }

    await makeDemo(demo);
    await db.execute(sql`DELETE FROM usage_hourly`);

    const live = await snapshot(scopes, windows);
    const labelOwners = new Map([
      [user.id, user],
      [other.id, other],
    ]);
    for (const scope of scopes) {
      const rollupItems = userBreakdownOf(fromRollup[scope.name]['breakdown user']).breakdown;
      const liveItems = userBreakdownOf(live[scope.name]['breakdown user']).breakdown;
      for (const item of rollupItems) {
        const liveItem = liveItems.find(candidate => candidate.key === item.key);
        const owner = labelOwners.get(item.key);
        if (owner) {
          expect(item.label).toBe(owner.google_user_email);
          expect(liveItem?.label).toBe(owner.google_user_name);
        } else {
          expect(liveItem?.label).toBe(item.label);
        }
      }
    }
    expectSnapshotsEqual(withoutUserBreakdownLabels(live), withoutUserBreakdownLabels(fromRollup));
  }, 180_000);

  test('read feature and mode of metadata without a created_at', async () => {
    const demo = await createTestOrganization(
      'Demo seed',
      user.id,
      0,
      demoOrganizationSettings(new Date())
    );
    await insertRawUsage({
      createdAt: '2026-11-10T10:15:00.000Z',
      userId: user.id,
      organizationId: demo.id,
      feature: 'cli',
      mode: 'architect',
      metadata: 'undated',
    });
    const input = { organizationId: demo.id, viewAs: 'org-wide' };

    await expect(breakdownOf('feature', input)).resolves.toEqual({ cli: 1 });
    await expect(breakdownOf('mode', input)).resolves.toEqual({ architect: 1 });
  });

  test('count the hours that start in an hour window, as the rollup does', async () => {
    const demo = await createTestOrganization('Demo unaligned', user.id, 0);
    const rows = ['10:15', '10:45', '11:15', '11:45'].map(time => ({
      createdAt: `2026-11-10T${time}:00.000Z`,
      userId: user.id,
      organizationId: demo.id,
    }));
    for (const row of rows) await insertRawUsage(row);
    await buildHoursOf(rows);
    const input = {
      organizationId: demo.id,
      viewAs: 'org-wide',
      granularity: 'hour',
      startDate: '2026-11-10T10:30:00.000Z',
      endDate: '2026-11-10T11:30:00.000Z',
    } as const;
    const timeseries = () => callerFor().getTimeseries({ ...input, metric: 'requests' });
    const rollup = { requests: await requestCount(input), timeseries: await timeseries() };
    expect(rollup.requests).toBe(2);

    await makeDemo(demo);
    await db.execute(sql`DELETE FROM usage_hourly`);

    await expect(requestCount(input)).resolves.toBe(rollup.requests);
    await expect(timeseries()).resolves.toEqual(rollup.timeseries);
  });

  test('include all of today in day buckets, which the demo reset seeds at once', async () => {
    const demo = await createTestOrganization(
      'Demo now',
      user.id,
      0,
      demoOrganizationSettings(new Date())
    );
    for (const createdAt of [
      '2026-12-15T12:10:00.000Z',
      '2026-12-15T13:10:00.000Z',
      '2026-12-15T23:50:00.000Z',
      '2026-12-16T00:10:00.000Z',
    ]) {
      await insertRawUsage({ createdAt, userId: user.id, organizationId: demo.id });
    }
    const input = { organizationId: demo.id, viewAs: 'org-wide' };

    await expect(
      requestCount({
        ...input,
        startDate: '2026-12-15T00:00:00.000Z',
        endDate: '2026-12-17T00:00:00.000Z',
      })
    ).resolves.toBe(3);
    await expect(
      requestCount({
        ...input,
        granularity: 'hour',
        startDate: '2026-12-15T00:00:00.000Z',
        endDate: NOW,
      })
    ).resolves.toBe(1);
  });

  test('are not refused for history before the rollup starts', async () => {
    const demo = await createTestOrganization(
      'Demo old',
      user.id,
      0,
      demoOrganizationSettings(new Date())
    );
    await db.execute(
      sql`UPDATE organizations SET created_at = '2026-09-01T00:00:00Z' WHERE id = ${demo.id}`
    );
    await insertRawUsage({
      createdAt: '2026-09-25T10:00:00.000Z',
      userId: user.id,
      organizationId: demo.id,
    });
    const input = {
      startDate: '2026-09-20T00:00:00.000Z',
      endDate: '2026-10-05T00:00:00.000Z',
    };

    await expect(
      requestCount({ ...input, organizationId: demo.id, viewAs: 'org-wide' })
    ).resolves.toBe(1);
    await expect(requestCount({ ...input, organizationIds: [demo.id] })).resolves.toBe(1);

    const plain = await createTestOrganization('Plain old', user.id, 0);
    await db.execute(
      sql`UPDATE organizations SET created_at = '2026-09-01T00:00:00Z' WHERE id = ${plain.id}`
    );
    await expect(
      requestCount({ ...input, organizationId: plain.id, viewAs: 'org-wide' })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  test('report the live window as coverage, with complete history', async () => {
    const demo = await createTestOrganization(
      'Demo coverage',
      user.id,
      0,
      demoOrganizationSettings(new Date())
    );
    await db.execute(
      sql`UPDATE organizations SET created_at = '2026-09-01T00:00:00Z' WHERE id = ${demo.id}`
    );
    const live = { startDate: USAGE_HOURLY_START, endDate: LIVE_UNTIL, historyIncomplete: false };

    await expect(callerFor().getCoverage({ organizationId: demo.id })).resolves.toEqual(live);
    await expect(callerFor().getCoverage({ organizationIds: [demo.id] })).resolves.toEqual(live);

    const plain = await createTestOrganization('Plain coverage', user.id, 0);
    await db.execute(
      sql`UPDATE organizations SET created_at = '2026-09-01T00:00:00Z' WHERE id = ${plain.id}`
    );
    await expect(callerFor().getCoverage({ organizationId: plain.id })).resolves.toEqual({
      startDate: BUILT_FROM,
      endDate: CURRENT_HOUR_END,
      historyIncomplete: true,
    });
  });

  test('created by the sales demo seeder report their seeded usage', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const owner = await insertTestUser();
    const todayStart = Math.floor(REAL_NOW / DAY_MS) * DAY_MS;
    // Just after midnight, today's seeded usage is nearly all timestamped later today.
    jest.spyOn(Date, 'now').mockReturnValue(todayStart + 30 * 60 * 1000);
    const demo = await db.transaction(txn =>
      createSalesDemoOrganization({ targetUser: owner, adminUser: admin, txn })
    );
    const input = {
      organizationId: demo.id,
      viewAs: 'org-wide' as const,
      startDate: iso(todayStart - 40 * DAY_MS),
      endDate: iso(todayStart + DAY_MS),
    };

    const {
      rows: [totals],
    } = await db.execute<{ count: number; cost: string }>(sql`
      SELECT count(*)::int AS count, sum(cost)::text AS cost
      FROM microdollar_usage WHERE organization_id = ${demo.id}
    `);
    expect(totals.count).toBeGreaterThan(50);
    await expect(
      callerFor(owner).getSummary({ ...input, granularity: 'day' })
    ).resolves.toMatchObject({
      requestCount: totals.count,
      costMicrodollars: Number(totals.cost),
    });

    const { rows: projects } = await db.execute<{ key: string; count: number }>(sql`
      SELECT coalesce(project_id, '') AS key, count(*)::int AS count
      FROM microdollar_usage WHERE organization_id = ${demo.id} GROUP BY 1
    `);
    await expect(breakdownOf('project', input, owner)).resolves.toEqual(
      Object.fromEntries(projects.map(row => [row.key, row.count]))
    );
    expect(projects.map(row => row.key)).toContain('checkout-service');

    const { rows: features } = await db.execute<{ feature: string; count: number }>(sql`
      SELECT f.feature, count(*)::int AS count
      FROM microdollar_usage mu
      JOIN microdollar_usage_metadata meta ON meta.id = mu.id
      JOIN feature f ON f.feature_id = meta.feature_id
      WHERE mu.organization_id = ${demo.id}
      GROUP BY 1
    `);
    const expectedFeatures: Record<string, number> = {};
    for (const row of features) {
      const name = canonicalFeatureName(row.feature);
      expectedFeatures[name] = (expectedFeatures[name] ?? 0) + row.count;
    }
    await expect(breakdownOf('feature', input, owner)).resolves.toEqual(expectedFeatures);
    expect(Object.keys(expectedFeatures)).toContain('vscode');
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Hours the rollups have not built yet
// ---------------------------------------------------------------------------

const UNBUILT_USAGE_SLOTS = [
  ...['2026-12-10', '2026-12-12', '2026-12-13', '2026-12-14'].flatMap(day =>
    [1, 8, 15, 22].map(hour => `${day}T${String(hour).padStart(2, '0')}`)
  ),
  '2026-12-15T03',
  '2026-12-15T10',
  // The current hour, which is never built.
  '2026-12-15T12',
];

/** Varied usage of `owners` in every slot, with a model and project in the current hour only. */
function unbuiltUsage(owners: RawUsageOwner[]): RawUsage[] {
  const rows: RawUsage[] = [];
  let index = 0;
  for (const slot of UNBUILT_USAGE_SLOTS) {
    for (let copy = 0; copy < 3; copy++, index++) {
      const row = variedUsage(
        index,
        `${slot}:${10 + copy * 20}:30.000Z`,
        owners[index % owners.length]
      );
      rows.push(
        slot === '2026-12-15T12' && copy === 0
          ? { ...row, model: 'acme/fresh', requestedModel: 'acme/fresh', project: 'proj-fresh' }
          : row
      );
    }
  }
  return rows;
}

describe('hours the rollups have not built yet', () => {
  test('read live with the same results the rollup gives, for every procedure and scope', async () => {
    const orgA = await createTestOrganization('Unbuilt A', user.id, 0);
    const orgB = await createTestOrganization('Unbuilt B', user.id, 0);
    const demo = await createTestOrganization(
      'Unbuilt demo',
      user.id,
      0,
      demoOrganizationSettings(new Date())
    );
    await addMember(orgA, other);
    const rows = unbuiltUsage([
      { userId: user.id, organizationId: null },
      { userId: other.id, organizationId: null },
      { userId: user.id, organizationId: orgA.id },
      { userId: other.id, organizationId: orgA.id },
      { userId: user.id, organizationId: orgB.id },
      { userId: 'anon:unbuilt-parity', organizationId: orgA.id },
      // Left out by the rollup, so never read live for these scopes either.
      { userId: user.id, organizationId: demo.id },
      { userId: other.id, organizationId: randomUUID() },
    ]);
    for (const row of rows) await insertRawUsage(row);
    await buildHoursOf(rows.filter(row => row.createdAt < BUILT_UNTIL));
    await buildDailyDays(['2026-12-10', '2026-12-12', '2026-12-13', '2026-12-14']);
    const scopes: Scope[] = [
      { name: 'personal', input: {}, as: user },
      { name: 'personal and organizations', input: { personalScope: 'include-orgs' }, as: user },
      {
        name: 'organization-wide',
        input: { organizationId: orgA.id, viewAs: 'org-wide' },
        as: user,
      },
      { name: 'organization self', input: { organizationId: orgA.id }, as: other },
      { name: 'organizations', input: { organizationIds: [orgA.id, orgB.id] }, as: user },
    ];
    const windows: Windows = {
      start: '2026-12-01T00:00:00.000Z',
      end: '2026-12-16T00:00:00.000Z',
      hourStart: '2026-12-12T00:00:00.000Z',
      hourEnd: NOW,
    };

    // Built through 12:00, so only the current hour is read live.
    const fromRollup = await snapshot(scopes, windows);
    for (const scope of scopes) {
      expect(nonEmptyResults(fromRollup[scope.name])).toBeGreaterThan(70);
    }
    const orgARequests = rows.filter(row => row.organizationId === orgA.id).length;
    expect(fromRollup['organization-wide']['summary day cost']).toMatchObject({
      requestCount: orgARequests - rows.filter(row => row.userId.startsWith('anon:')).length,
    });

    // Built through Dec 13, so the reads union both rollups and live usage.
    await db.execute(sql`DELETE FROM usage_hourly WHERE hour >= '2026-12-13T00:00:00Z'`);
    await db.execute(sql`DELETE FROM usage_hourly_hours WHERE hour >= '2026-12-13T00:00:00Z'`);
    await db.execute(sql`DELETE FROM usage_daily WHERE day >= '2026-12-13'`);
    await db.execute(sql`DELETE FROM usage_daily_days WHERE day >= '2026-12-13'`);
    clearUsageCoverageCacheForTest();
    await expect(callerFor().getCoverage()).resolves.toMatchObject({
      endDate: CURRENT_HOUR_END,
    });
    expectSnapshotsEqual(await snapshot(scopes, windows), fromRollup);

    // Nothing built, as where the rollup does not run, so every read is live.
    await db.execute(sql`DELETE FROM usage_hourly`);
    await db.execute(sql`DELETE FROM usage_hourly_hours`);
    clearUsageCoverageCacheForTest();
    expectSnapshotsEqual(await snapshot(scopes, windows), fromRollup);
  }, 300_000);

  test('count usage once, whether a cached coverage reads its hour live or from the rollup', async () => {
    const plain = await createTestOrganization('Unbuilt stale', user.id, 0);
    const input = { organizationId: plain.id, viewAs: 'org-wide' as const };
    for (const createdAt of ['2026-12-15T10:10:00.000Z', '2026-12-15T11:10:00.000Z']) {
      await insertRawUsage({ createdAt, userId: user.id, organizationId: plain.id });
    }
    await db.execute(sql`DELETE FROM usage_hourly_hours WHERE hour >= '2026-12-15T10:00:00Z'`);
    clearUsageCoverageCacheForTest();
    await expect(requestCount(input)).resolves.toBe(2);

    // Built after coverage was cached: the cached end keeps reading these hours live.
    await rebuildUsageHourlyHour('2026-12-15T10:00:00.000Z', { db });
    await rebuildUsageHourlyHour('2026-12-15T11:00:00.000Z', { db });
    await expect(requestCount(input)).resolves.toBe(2);

    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(NOW) + 6 * 60 * 1000);
    await expect(requestCount(input)).resolves.toBe(2);
  });

  test('count the hours that start in an hour window, as the rollup does', async () => {
    for (const time of ['12:15', '12:45', '13:15']) {
      await insertRawUsage({
        createdAt: `2026-12-15T${time}:00.000Z`,
        userId: user.id,
        organizationId: null,
      });
    }
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-15T13:30:00.000Z'));

    await expect(
      requestCount({
        granularity: 'hour',
        startDate: '2026-12-15T12:30:00.000Z',
        endDate: '2026-12-15T13:30:00.000Z',
      })
    ).resolves.toBe(1);
  });

  test('fall back to the built hours when the live read runs out of time', async () => {
    await insertUsageHourly({
      hour: '2026-12-15T10:00:00.000Z',
      userNumericId: user.user_numeric_id,
      requestCount: 4,
    });
    await insertRawUsage({
      createdAt: '2026-12-15T12:10:00.000Z',
      userId: user.id,
      organizationId: null,
    });
    const today = { startDate: '2026-12-15T00:00:00.000Z', endDate: '2026-12-16T00:00:00.000Z' };
    const currentHour = { ...today, startDate: BUILT_UNTIL, granularity: 'hour' };
    await expect(requestCount(today)).resolves.toBe(5);
    process.env.USAGE_QUERY_TIMEOUT_USER_MS = '1000';
    const log = jest.mocked(console.log);

    try {
      // A lock held elsewhere stalls only the live read, until its share of the timeout ends.
      await db.transaction(async tx => {
        await tx.execute(sql`LOCK TABLE microdollar_usage IN ACCESS EXCLUSIVE MODE`);
        await expect(requestCount(today)).resolves.toBe(4);
        await expect(requestCount(currentHour)).resolves.toBe(0);

        // An hour built after the cached coverage was loaded still counts.
        await insertUsageHourly({
          hour: BUILT_UNTIL,
          userNumericId: user.user_numeric_id,
          requestCount: 2,
        });
        await expect(requestCount(currentHour)).resolves.toBe(2);
      });
    } finally {
      delete process.env.USAGE_QUERY_TIMEOUT_USER_MS;
    }
    const fallbacks = log.mock.calls
      .map(([line]) => String(line))
      .filter(line => line.includes('usage_query_live_fallback'));
    expect(fallbacks.map(line => JSON.parse(line) as unknown)).toEqual(
      Array.from({ length: 3 }, () => ({
        type: 'usage_query_live_fallback',
        route: 'usageAnalytics.getSummary',
        queryLabel: 'summary',
        scope: 'user',
        postgresCode: '57014',
      }))
    );
  });

  test.each([
    ['a replica recovery conflict', '40001'],
    ['a lock timeout', '55P03'],
  ])('fall back to the built hours on %s in the live read', async (_name, code) => {
    await insertUsageHourly({
      hour: '2026-12-15T10:00:00.000Z',
      userNumericId: user.user_numeric_id,
      requestCount: 4,
    });
    await insertRawUsage({
      createdAt: '2026-12-15T12:10:00.000Z',
      userId: user.id,
      organizationId: null,
    });
    const today = { startDate: '2026-12-15T00:00:00.000Z', endDate: '2026-12-16T00:00:00.000Z' };
    await expect(requestCount(today)).resolves.toBe(5);

    // Only the live read reads microdollar_usage, so a view in its place that
    // raises `code` fails the live read alone.
    await db.execute(
      sql.raw(`
      ALTER TABLE microdollar_usage RENAME TO microdollar_usage_hidden;
      CREATE FUNCTION fail_live_read() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
      BEGIN RAISE EXCEPTION 'injected' USING ERRCODE = '${code}'; END $$;
      CREATE VIEW microdollar_usage AS
        SELECT * FROM microdollar_usage_hidden WHERE fail_live_read();
    `)
    );
    try {
      await expect(requestCount(today)).resolves.toBe(4);
    } finally {
      await db.execute(
        sql.raw(`
        DROP VIEW microdollar_usage;
        DROP FUNCTION fail_live_read();
        ALTER TABLE microdollar_usage_hidden RENAME TO microdollar_usage;
      `)
      );
    }
  });

  test('fail on any other error in the live read', async () => {
    await insertRawUsage({
      createdAt: '2026-12-15T12:10:00.000Z',
      userId: user.id,
      organizationId: null,
    });
    await db.execute(
      sql.raw(`
      ALTER TABLE microdollar_usage RENAME TO microdollar_usage_hidden;
      CREATE FUNCTION fail_live_read() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
      BEGIN RAISE EXCEPTION 'injected' USING ERRCODE = '22012'; END $$;
      CREATE VIEW microdollar_usage AS
        SELECT * FROM microdollar_usage_hidden WHERE fail_live_read();
    `)
    );
    try {
      await expect(
        requestCount({ startDate: '2026-12-15T00:00:00.000Z', endDate: '2026-12-16T00:00:00.000Z' })
      ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    } finally {
      await db.execute(
        sql.raw(`
        DROP VIEW microdollar_usage;
        DROP FUNCTION fail_live_read();
        ALTER TABLE microdollar_usage_hidden RENAME TO microdollar_usage;
      `)
      );
    }
  });

  describe('in production', () => {
    beforeEach(() => {
      process.env.VERCEL_ENV = 'production';
      process.env.VERCEL_TARGET_ENV = 'production';
    });

    afterEach(() => {
      delete process.env.VERCEL_ENV;
      delete process.env.VERCEL_TARGET_ENV;
    });

    test('read at most 8 hours after the built ones live', async () => {
      for (const createdAt of ['2026-12-15T05:10:00.000Z', '2026-12-15T12:10:00.000Z']) {
        await insertRawUsage({ createdAt, userId: user.id, organizationId: null });
      }
      await db.execute(sql`DELETE FROM usage_hourly_hours WHERE hour >= '2026-12-15T04:00:00Z'`);
      clearUsageCoverageCacheForTest();

      await expect(callerFor().getCoverage()).resolves.toMatchObject({
        endDate: '2026-12-15T12:00:00.000Z',
      });
      await expect(
        requestCount({ startDate: '2026-12-15T00:00:00.000Z', endDate: '2026-12-16T00:00:00.000Z' })
      ).resolves.toBe(1);
    });
  });
});

// ---------------------------------------------------------------------------
// Other organizations only read the hours not built yet live
// ---------------------------------------------------------------------------

describe('organizations that are not sales demos', () => {
  const window = { startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-12-16T00:00:00.000Z' };

  test('return nothing from every procedure when only raw usage exists', async () => {
    const plain = await createTestOrganization('Plain raw', user.id, 0);
    await insertRawUsage({
      createdAt: '2026-11-10T10:15:00.000Z',
      userId: user.id,
      organizationId: plain.id,
      project: USER_POOL,
      feature: 'cli',
    });
    const caller = callerFor();
    const input = { ...window, organizationId: plain.id, viewAs: 'org-wide' as const };

    await expect(caller.getSummary({ ...input, granularity: 'day' })).resolves.toMatchObject({
      requestCount: 0,
      costMicrodollars: 0,
    });
    await expect(
      caller.getSummary({ ...input, granularity: 'hour', endDate: '2026-11-11T00:00:00.000Z' })
    ).resolves.toMatchObject({ requestCount: 0 });
    await expect(
      caller.getTimeseries({ ...input, granularity: 'day', metric: 'requests' })
    ).resolves.toMatchObject({ timeseries: [] });
    await expect(
      caller.getBreakdown({ ...input, granularity: 'day', dimension: 'model', metric: 'cost' })
    ).resolves.toMatchObject({ breakdown: [], totalValue: 0 });
    await expect(
      caller.getTable({ ...input, granularity: 'day', groupBy: ['model'] })
    ).resolves.toMatchObject({ rows: [] });
    await expect(
      caller.getBenchmarkCharges({ ...input, granularity: 'day' })
    ).resolves.toMatchObject({ status: 'empty', pools: [] });
    await expect(caller.getSummary({ ...window, granularity: 'day' })).resolves.toMatchObject({
      requestCount: 0,
    });
  });

  test('read the rollups when mixed with a sales demo in one scope', async () => {
    const demo = await createTestOrganization(
      'Mixed demo',
      user.id,
      0,
      demoOrganizationSettings(new Date())
    );
    const plain = await createTestOrganization('Mixed plain', user.id, 0);
    for (const organization of [demo, plain]) {
      await insertRawUsage({
        createdAt: '2026-11-10T10:15:00.000Z',
        userId: user.id,
        organizationId: organization.id,
      });
    }
    await insertUsageHourly({
      hour: '2026-11-10T10:00:00.000Z',
      userNumericId: user.user_numeric_id,
      organizationNumericId: await organizationNumericId(plain),
      requestCount: 7,
      cost: 700,
    });
    const input = { ...window, organizationIds: [demo.id, plain.id] };

    await expect(callerFor().getSummary({ ...input, granularity: 'day' })).resolves.toMatchObject({
      requestCount: 7,
      costMicrodollars: 700,
    });
    await expect(breakdownOf('organization', input)).resolves.toEqual({ [plain.id]: 7 });
    await expect(
      callerFor().getCoverage({ organizationIds: [demo.id, plain.id] })
    ).resolves.toMatchObject({
      startDate: BUILT_FROM,
      endDate: CURRENT_HOUR_END,
    });
  });

  test('read the rollups for the personal scope of a sales demo member', async () => {
    const demo = await createTestOrganization(
      'Member demo',
      user.id,
      0,
      demoOrganizationSettings(new Date())
    );
    await insertRawUsage({
      createdAt: '2026-11-10T10:15:00.000Z',
      userId: user.id,
      organizationId: demo.id,
    });
    await insertRawUsage({
      createdAt: '2026-11-10T10:25:00.000Z',
      userId: user.id,
      organizationId: null,
    });
    await insertUsageHourly({
      hour: '2026-11-10T10:00:00.000Z',
      userNumericId: user.user_numeric_id,
      requestCount: 5,
    });

    await expect(requestCount({})).resolves.toBe(5);
    await expect(requestCount({ personalScope: 'include-orgs' })).resolves.toBe(5);
    await expect(callerFor().getCoverage()).resolves.toMatchObject({ endDate: CURRENT_HOUR_END });
  });

  test('are not matched by a live source, whatever the usage source is asked for', async () => {
    const demo = await createTestOrganization(
      'Source demo',
      user.id,
      0,
      demoOrganizationSettings(new Date())
    );
    const plain = await createTestOrganization('Source plain', user.id, 0);
    for (const organization of [demo, demo, plain, plain, plain]) {
      await insertRawUsage({
        createdAt: '2026-11-10T10:15:00.000Z',
        userId: user.id,
        organizationId: organization.id,
      });
    }
    const liveWindow = { start: USAGE_HOURLY_START, end: LIVE_UNTIL };
    const liveCount = async (organizationIds: string[]) => {
      const { from } = usageSourceSql(
        { rollup: [], live: { kind: 'sales-demo', window: liveWindow, organizationIds } },
        () => []
      );
      const result = await db.execute<{ count: number }>(
        sql`SELECT count(*)::int AS count FROM ${from}`
      );
      return result.rows[0].count;
    };

    await expect(liveCount([plain.id])).resolves.toBe(0);
    await expect(liveCount([demo.id])).resolves.toBe(2);
    await expect(liveCount([demo.id, plain.id])).resolves.toBe(2);
  });
});
