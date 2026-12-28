/**
 * `autoRoutingAnalytics.getSummary`: the Auto, manual, unknown and classifier
 * split of the Usage totals, the distinct users of each selection, its access
 * rules, and the rows it reads in
 * rollup, mixed, live, fallback and sales demo windows.
 */
import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';

import {
  api_kind,
  auto_routing_usage_hourly_hours,
  kilocode_users,
  microdollar_usage,
  microdollar_usage_metadata,
  organization_memberships,
  organizations,
  usage_hourly_hours,
} from '@kilocode/db/schema';
import { SOFT_DELETED_BLOCK_REASON_PREFIX } from '@kilocode/db/user-soft-delete-reasons';
import { TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { demoOrganizationSettings } from '@/lib/organizations/sales-demo-settings';
import { rebuildAutoRoutingUsageHour } from '@/lib/auto-routing-usage-hourly-rollup';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import { ROUTING_CLASSIFIER_MODEL } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import { rebuildUsageDailyDay } from '@/lib/usage-daily-rollup';
import { rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';
import {
  insertRoutingUsageHourly,
  insertUsageHourly,
  lookupId,
  recordUsageHours,
  type RoutingUsageHourlyFixture,
} from '@/tests/helpers/usage-hourly.helper';
import { autoRoutingAnalyticsRouter } from './auto-routing-analytics-router';
import type {
  AutoRoutingSummaryOutput,
  UsageSelectionBreakdown,
} from './auto-routing-analytics-schemas';
import { usageAnalyticsRouter } from './usage-analytics-router';

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/utils.server'),
  errorExceptInTest: jest.fn(),
  logExceptInTest: jest.fn(),
}));

const createCaller = createCallerFactory(autoRoutingAnalyticsRouter);
const createUsageCaller = createCallerFactory(usageAnalyticsRouter);

type TestUser = Awaited<ReturnType<typeof insertTestUser>>;
type TestOrganization = Awaited<ReturnType<typeof createTestOrganization>>;

const NOW = '2026-12-15T12:30:00.000Z';
const BUILT_FROM = '2026-10-01T00:00:00.000Z';
const BUILT_UNTIL = '2026-12-15T12:00:00.000Z';
const CURRENT_HOUR_END = '2026-12-15T13:00:00.000Z';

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

function summaryOf(input: Record<string, unknown> = {}, as: TestUser = user) {
  return callerFor(as).getSummary({ ...baseInput, ...input });
}

function usageSummaryOf(input: Record<string, unknown> = {}, as: TestUser = user) {
  return createUsageCaller({ user: as }).getSummary({ ...baseInput, ...input });
}

/** `[requests, cost, errors]` of each selection. */
function splitOf(summary: AutoRoutingSummaryOutput) {
  const selection: UsageSelectionBreakdown = summary.usageSelection;
  return Object.fromEntries(
    Object.entries(selection).map(([name, bucket]) => [
      name,
      [bucket.requestCount, bucket.costMicrodollars, bucket.errorCount],
    ])
  );
}

const EMPTY_BUCKET = [0, 0, 0];

/** The distinct users of the Auto, manual and unknown selections, then of the totals. */
function usersOf(summary: AutoRoutingSummaryOutput) {
  const { auto, manual, unknown } = summary.usageSelection;
  return [auto.distinctUsers, manual.distinctUsers, unknown.distinctUsers, summary.distinctUsers];
}

/**
 * Asserts the buckets add up to the totals, and the totals equal the Usage
 * summary of the same input, which may read `usage_daily`.
 */
async function expectReconciles(input: Record<string, unknown>, as: TestUser = user) {
  const summary = await summaryOf(input, as);
  const buckets = Object.values(summary.usageSelection);
  expect(buckets.reduce((sum, bucket) => sum + bucket.requestCount, 0)).toBe(summary.requestCount);
  expect(buckets.reduce((sum, bucket) => sum + bucket.costMicrodollars, 0)).toBe(
    summary.costMicrodollars
  );
  expect(buckets.reduce((sum, bucket) => sum + bucket.errorCount, 0)).toBe(summary.errorCount);
  const { usageSelection: _, ...totals } = summary;
  const {
    freeRequestCount: _free,
    byokRequestCount: _byok,
    distinctBots: _bots,
    ...usage
  } = await usageSummaryOf(input, as);
  expect(totals).toEqual(usage);
  return summary;
}

/** Usage of `user` in the personal scope at 10:00 on Nov 10, in both rollups when routed. */
async function rollupUsage(overrides: Partial<RoutingUsageHourlyFixture> = {}) {
  const fixture = { hour: HOUR_10, userNumericId: numericId(user), ...overrides };
  await insertUsageHourly(fixture);
  if (fixture.autoModel != null || fixture.model === ROUTING_CLASSIFIER_MODEL) {
    await insertRoutingUsageHourly({ taskType: TASK_TYPE_CODES.implementation, ...fixture });
  }
}

/** Records the routing build of `hour` as compared with the current general build. */
async function recordRoutingHourComparison(hour: string, rows: number) {
  await db.insert(auto_routing_usage_hourly_hours).values({
    hour,
    rows,
    general_usage_built_at: sql`(SELECT built_at FROM ${usage_hourly_hours} WHERE hour = ${hour})`,
    general_usage_matches: true,
  });
}

function queriesRun(): number {
  return jest
    .mocked(console.log)
    .mock.calls.filter(([line]) => String(line).includes('"type":"usage_query"')).length;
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

describe('selection split', () => {
  beforeEach(async () => {
    await rollupUsage({
      autoModel: 'kilo-auto/efficient',
      model: 'served/a',
      requestCount: 2,
      cost: 200,
      marketCost: 2_000,
    });
    await rollupUsage({
      autoModel: 'kilo-auto/frontier',
      model: 'served/b',
      requestCount: 3,
      errorCount: 1,
      cost: 600,
      marketCost: 6_000,
    });
    await rollupUsage({ model: 'acme/direct', requestCount: 4, cost: 80, marketCost: 800 });
    await rollupUsage({
      autoModel: '',
      model: 'acme/direct',
      requestCount: 1,
      errorCount: 1,
      cost: 20,
      marketCost: 200,
    });
    await rollupUsage({
      autoModel: 'kilo-auto/custom/team-pool',
      model: 'served/c',
      requestCount: 5,
      cost: 50,
      marketCost: 500,
    });
    await rollupUsage({
      autoModel: 'kilo-auto/balanced',
      model: 'served/d',
      requestCount: 6,
      errorCount: 2,
      cost: 60,
      marketCost: 600,
    });
    await rollupUsage({
      autoModel: 'kilo-auto/efficient',
      model: ROUTING_CLASSIFIER_MODEL,
      requestCount: 7,
      cost: 7,
      marketCost: 70,
    });
    await rollupUsage({
      model: ROUTING_CLASSIFIER_MODEL,
      requestCount: 8,
      cost: 8,
      marketCost: 80,
    });
  });

  const split = {
    auto: [5, 800, 1],
    manual: [5, 100, 1],
    unknown: [11, 110, 2],
    classifier: [15, 15, 0],
  };

  test('classifies Auto, manual, unknown and classifier usage from the general rollup', async () => {
    const summary = await expectReconciles({});
    expect(splitOf(summary)).toEqual(split);
    expect(summary.usageSelection.auto).toEqual({
      requestCount: 5,
      costMicrodollars: 800,
      errorCount: 1,
      costPerRequest: 160,
      requestsWithoutErrors: 4,
      distinctUsers: 1,
    });
    expect(summary.usageSelection.classifier).toEqual({
      requestCount: 15,
      costMicrodollars: 15,
      errorCount: 0,
      costPerRequest: 1,
      requestsWithoutErrors: 15,
    });
    expect(summary).toMatchObject({ requestCount: 36, costMicrodollars: 1_025, errorCount: 4 });
    expect(usersOf(summary)).toEqual([1, 1, 1, 1]);
  });

  test('reads the general rollup even when the hour has a routing rollup build', async () => {
    await recordRoutingHourComparison(HOUR_10, 7);
    // The summary does not use task labels, so it reads the general rollup.
    await db.execute(sql`
      UPDATE usage_hourly SET request_count = request_count * 1000
      WHERE auto_model_id IS NOT NULL
        OR model_id = (SELECT usage_model_id FROM usage_model WHERE usage_model = ${ROUTING_CLASSIFIER_MODEL})
    `);
    const summary = await summaryOf();
    expect(splitOf(summary)).toEqual({
      auto: [5000, 800, 1],
      manual: [1004, 100, 1],
      unknown: [11000, 110, 2],
      classifier: [15000, 15, 0],
    });
    expect(usersOf(summary)).toEqual([1, 1, 1, 1]);
  });

  test('reports cost in the requested cost source', async () => {
    const summary = await expectReconciles({ costSource: 'market' });
    expect(splitOf(summary)).toEqual({
      auto: [5, 8_000, 1],
      manual: [5, 1_000, 1],
      unknown: [11, 1_100, 2],
      classifier: [15, 150, 0],
    });
  });

  test('applies dimension filters to every selection', async () => {
    const summary = await expectReconciles({ autoModels: ['kilo-auto/frontier'] });
    expect(splitOf(summary)).toEqual({
      auto: [3, 600, 1],
      manual: EMPTY_BUCKET,
      unknown: EMPTY_BUCKET,
      classifier: EMPTY_BUCKET,
    });
    const excluded = await expectReconciles({ excludedModels: ['acme/direct'] });
    expect(splitOf(excluded).manual).toEqual(EMPTY_BUCKET);
  });

  test('zero-fills every selection without usage or readable history', async () => {
    const empty = await summaryOf({
      startDate: '2026-11-20T00:00:00.000Z',
      endDate: '2026-11-21T00:00:00.000Z',
    });
    expect(splitOf(empty)).toEqual({
      auto: EMPTY_BUCKET,
      manual: EMPTY_BUCKET,
      unknown: EMPTY_BUCKET,
      classifier: EMPTY_BUCKET,
    });
    expect(empty.usageSelection.auto.costPerRequest).toBe(0);
    expect(usersOf(empty)).toEqual([0, 0, 0, 0]);

    const beforeHistory = await summaryOf({
      startDate: '2026-09-01T00:00:00.000Z',
      endDate: '2026-09-02T00:00:00.000Z',
      allowPartialHistory: true,
    });
    expect(beforeHistory).toMatchObject({ requestCount: 0, effectiveGranularity: 'day' });
    expect(splitOf(beforeHistory).auto).toEqual(EMPTY_BUCKET);
  });
});

describe('scopes and access', () => {
  let orgA: TestOrganization;
  let orgB: TestOrganization;
  let orgC: TestOrganization;

  async function orgUsage(
    testUser: TestUser | null,
    organization: TestOrganization | null,
    requestCount: number,
    autoModel: string | null = null
  ) {
    const fixture = {
      hour: HOUR_10,
      userNumericId: testUser ? numericId(testUser) : null,
      organizationNumericId: organization?.organization_numeric_id ?? null,
      autoModel,
      requestCount,
    };
    await insertUsageHourly(fixture);
    if (autoModel) await insertRoutingUsageHourly(fixture);
  }

  // `user` owns A and B and is only a member of C, which `other` owns. Every
  // row has its own power-of-two request count, so a sum names the rows read.
  // Auto rows are odd powers of two.
  beforeEach(async () => {
    orgA = await createTestOrganization('Summary A', user.id, 0);
    orgB = await createTestOrganization('Summary B', user.id, 0);
    orgC = await createTestOrganization('Summary C', other.id, 0);
    await db.insert(organization_memberships).values([
      { organization_id: orgA.id, kilo_user_id: other.id, role: 'member' },
      { organization_id: orgC.id, kilo_user_id: user.id, role: 'member' },
    ]);

    await orgUsage(user, null, 1);
    await orgUsage(user, orgA, 2, 'kilo-auto/frontier');
    await orgUsage(user, orgB, 4);
    await orgUsage(other, orgA, 8, 'kilo-auto/efficient');
    await orgUsage(null, orgA, 16, 'kilo-auto/efficient');
    await orgUsage(other, null, 32, 'kilo-auto/efficient');
    await orgUsage(user, orgC, 64);
    await orgUsage(other, orgC, 128, 'kilo-auto/efficient');
    await recordRoutingHourComparison(HOUR_10, 5);
  });

  async function autoAndManual(input: Record<string, unknown>, as: TestUser = user) {
    const summary = await expectReconciles(input, as);
    return [summary.usageSelection.auto.requestCount, summary.usageSelection.manual.requestCount];
  }

  test('personal reads cover only the caller', async () => {
    await expect(autoAndManual({})).resolves.toEqual([0, 1]);
    await expect(autoAndManual({ personalScope: 'include-orgs' })).resolves.toEqual([
      2,
      1 + 4 + 64,
    ]);
    await expect(autoAndManual({}, other)).resolves.toEqual([32, 0]);
  });

  test('owners and billing managers read organization-wide, without anonymous usage', async () => {
    await expect(autoAndManual({ organizationId: orgA.id, viewAs: 'org-wide' })).resolves.toEqual([
      2 + 8,
      0,
    ]);
    await db
      .update(organization_memberships)
      .set({ role: 'billing_manager' })
      .where(sql`kilo_user_id = ${other.id} AND organization_id = ${orgA.id}`);
    await expect(
      autoAndManual({ organizationId: orgA.id, viewAs: 'org-wide' }, other)
    ).resolves.toEqual([10, 0]);
    await expect(autoAndManual({ organizationIds: [orgA.id, orgB.id] })).resolves.toEqual([10, 4]);
  });

  test('a member reads only their own usage in the self view', async () => {
    await expect(autoAndManual({ organizationId: orgC.id })).resolves.toEqual([0, 64]);
    await expect(autoAndManual({ organizationId: orgA.id }, other)).resolves.toEqual([8, 0]);
  });

  test.each([
    { name: 'personal', as: () => user, input: () => ({}), users: [0, 1, 0, 1] },
    {
      name: 'personal with organizations',
      as: () => user,
      input: () => ({ personalScope: 'include-orgs' }),
      users: [1, 1, 0, 1],
    },
    { name: 'personal of another user', as: () => other, input: () => ({}), users: [1, 0, 0, 1] },
    {
      name: 'owner organization-wide, without anonymous usage',
      as: () => user,
      input: () => ({ organizationId: orgA.id, viewAs: 'org-wide' }),
      users: [2, 0, 0, 2],
    },
    {
      name: 'owner of several organizations',
      as: () => user,
      input: () => ({ organizationIds: [orgA.id, orgB.id] }),
      users: [2, 1, 0, 2],
    },
    {
      name: 'member self view with manual usage only',
      as: () => user,
      input: () => ({ organizationId: orgC.id }),
      users: [0, 1, 0, 1],
    },
    {
      name: 'member self view with Auto usage only',
      as: () => other,
      input: () => ({ organizationId: orgA.id }),
      users: [1, 0, 0, 1],
    },
  ])('counts distinct users per selection: $name', async ({ as, input, users }) => {
    expect(usersOf(await expectReconciles(input(), as()))).toEqual(users);
  });

  test.each(['admin', 'billing_manager'] as const)(
    'a %s counts distinct users organization-wide',
    async role => {
      await db
        .update(organization_memberships)
        .set({ role })
        .where(sql`kilo_user_id = ${other.id} AND organization_id = ${orgA.id}`);
      const input = { organizationId: orgA.id, viewAs: 'org-wide' };
      expect(usersOf(await expectReconciles(input, other))).toEqual([2, 0, 0, 2]);
    }
  );

  test('counts a deleted user in their selections, like the Usage summary', async () => {
    await db
      .update(kilocode_users)
      .set({
        google_user_email: `deleted+${other.id}@deleted.invalid`,
        blocked_reason: `${SOFT_DELETED_BLOCK_REASON_PREFIX}2026-11-12T00:00:00.000Z`,
      })
      .where(eq(kilocode_users.id, other.id));
    const input = { organizationId: orgA.id, viewAs: 'org-wide' };
    expect(usersOf(await expectReconciles(input))).toEqual([2, 0, 0, 2]);
    expect(usersOf(await expectReconciles({ ...input, excludedUserIds: [other.id] }))).toEqual([
      1, 0, 0, 1,
    ]);
  });

  test('an organization read never counts another organization', async () => {
    for (const scope of [
      { organizationId: orgB.id, viewAs: 'org-wide' as const },
      { organizationIds: [orgB.id] },
      { organizationId: orgB.id },
    ]) {
      const summary = await expectReconciles(scope);
      expect(summary.requestCount).toBe(4);
      expect(splitOf(summary)).toEqual({
        auto: EMPTY_BUCKET,
        manual: [4, 0, 0],
        unknown: EMPTY_BUCKET,
        classifier: EMPTY_BUCKET,
      });
      expect(usersOf(summary)).toEqual([0, 1, 0, 1]);
    }
  });

  test('rejects org-wide view for a plain member before querying', async () => {
    await expect(summaryOf({ organizationId: orgC.id, viewAs: 'org-wide' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(queriesRun()).toBe(0);
  });

  test('rejects an organization the caller does not belong to', async () => {
    const stranger = await insertTestUser();
    await expect(summaryOf({ organizationId: orgA.id }, stranger)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    await expect(summaryOf({ organizationIds: [orgA.id] }, stranger)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(queriesRun()).toBe(0);
  });

  test('rejects organizationIds that the caller cannot all administer', async () => {
    await expect(summaryOf({ organizationIds: [orgA.id, orgC.id] })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(queriesRun()).toBe(0);
  });

  test('rejects another user in the personal scope and in the self view', async () => {
    await expect(summaryOf({ userIds: [other.id] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(summaryOf({ excludedUserIds: [other.id] })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(summaryOf({ organizationId: orgA.id, userIds: [other.id] })).rejects.toMatchObject(
      { code: 'FORBIDDEN' }
    );
    expect(queriesRun()).toBe(0);
  });

  test('refuses a bearer signed for another organization', async () => {
    const signed = createCaller({
      user,
      userBearerFamily: 'uts' as const,
      signedOrganizationId: orgA.id,
    });
    await expect(
      signed.getSummary({ ...baseInput, organizationId: orgB.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      signed.getSummary({ ...baseInput, personalScope: 'include-orgs' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      signed.getSummary({ ...baseInput, organizationId: orgA.id })
    ).resolves.toMatchObject({ requestCount: 2 });
  });
});

// ---------------------------------------------------------------------------
// Row sources
// ---------------------------------------------------------------------------

type RawUsage = {
  createdAt: string;
  userId?: string;
  organizationId?: string | null;
  model?: string;
  autoModel?: string | null;
  apiKind?: (typeof api_kind.$inferInsert)['api_kind'];
  hasError?: boolean;
  cost: number;
  marketCost?: number;
};

async function apiKindId(name: RawUsage['apiKind']): Promise<number | null> {
  if (!name) return null;
  await db.insert(api_kind).values({ api_kind: name }).onConflictDoNothing();
  const [row] = await db
    .select({ id: api_kind.api_kind_id })
    .from(api_kind)
    .where(eq(api_kind.api_kind, name));
  return row.id;
}

async function insertRawUsage(raw: RawUsage): Promise<void> {
  const id = randomUUID();
  const model = raw.model ?? 'acme/alpha';
  await db.insert(microdollar_usage).values({
    id,
    kilo_user_id: raw.userId ?? user.id,
    organization_id: raw.organizationId ?? null,
    cost: raw.cost,
    input_tokens: 1_000,
    output_tokens: 500,
    cache_write_tokens: 50,
    cache_hit_tokens: 200,
    created_at: raw.createdAt,
    provider: 'gateway-a',
    model,
    requested_model: model,
    inference_provider: 'infra-1',
    has_error: raw.hasError ?? false,
  });
  await db.insert(microdollar_usage_metadata).values({
    id,
    created_at: raw.createdAt,
    auto_model_id: await lookupId('autoModel', raw.autoModel),
    api_kind_id: await apiKindId(raw.apiKind),
    is_user_byok: false,
    is_free: false,
    cancelled: false,
    market_cost: raw.marketCost ?? null,
    task_type: raw.autoModel ? TASK_TYPE_CODES.implementation : undefined,
  });
}

/** One raw call per selection, `scale` times the base cost, with an error on Auto and unknown. */
function selectionCalls(createdAt: string, scale: number, owner: Partial<RawUsage> = {}) {
  return [
    { autoModel: 'kilo-auto/frontier', model: 'served/a', hasError: true, cost: 1 * scale },
    { autoModel: null, cost: 2 * scale },
    { autoModel: 'kilo-auto/custom/pool', model: 'served/b', hasError: true, cost: 4 * scale },
    { autoModel: 'kilo-auto/efficient', model: ROUTING_CLASSIFIER_MODEL, cost: 8 * scale },
  ].map(call => ({ ...call, ...owner, createdAt }));
}

async function buildHour(hour: string) {
  await rebuildUsageHourlyHour(hour, { db });
  await rebuildAutoRoutingUsageHour(hour, { db });
}

describe('row sources', () => {
  const builtHour = '2026-12-15T10:00:00.000Z';
  const builtCall = '2026-12-15T10:20:00.000Z';
  const liveCall = '2026-12-15T12:10:00.000Z';
  const today = {
    startDate: '2026-12-15T00:00:00.000Z',
    endDate: '2026-12-16T00:00:00.000Z',
    granularity: 'day' as const,
  };

  function expectedSplit(...scales: number[]) {
    const sum = (base: number) => scales.reduce((total, scale) => total + base * scale, 0);
    const n = scales.length;
    return {
      auto: [n, sum(1), n],
      manual: [n, sum(2), 0],
      unknown: [n, sum(4), n],
      classifier: [n, sum(8), 0],
    };
  }

  beforeEach(async () => {
    for (const call of selectionCalls(builtCall, 10)) await insertRawUsage(call);
    for (const call of selectionCalls(liveCall, 100)) await insertRawUsage(call);
    await buildHour(builtHour);
  });

  test('reads built hours from the rollups, the current hour live, and both in a mixed window', async () => {
    const rollup = await expectReconciles({
      startDate: builtHour,
      endDate: '2026-12-15T11:00:00.000Z',
      granularity: 'hour',
    });
    expect(splitOf(rollup)).toEqual(expectedSplit(10));
    expect(usersOf(rollup)).toEqual([1, 1, 1, 1]);

    const live = await expectReconciles({
      startDate: BUILT_UNTIL,
      endDate: CURRENT_HOUR_END,
      granularity: 'hour',
    });
    expect(splitOf(live)).toEqual(expectedSplit(100));
    expect(usersOf(live)).toEqual([1, 1, 1, 1]);

    const mixed = await expectReconciles(today);
    expect(splitOf(mixed)).toEqual(expectedSplit(10, 100));
    // The same user in two hours, one built and one live, counts once.
    expect(usersOf(mixed)).toEqual([1, 1, 1, 1]);
    expect(await expectReconciles({ ...today, costSource: 'market' })).toMatchObject({
      requestCount: 8,
    });
  });

  test('gives the same split whether the hour reads the routing rollup or the general one', async () => {
    const input = {
      startDate: builtHour,
      endDate: '2026-12-15T11:00:00.000Z',
      granularity: 'hour',
    };
    const markers = await db.select().from(auto_routing_usage_hourly_hours);
    expect(markers.map(marker => marker.general_usage_matches)).toEqual([true]);
    const labelled = await summaryOf(input);
    await db
      .delete(auto_routing_usage_hourly_hours)
      .where(eq(auto_routing_usage_hourly_hours.hour, builtHour));
    const unlabelled = await expectReconciles(input);
    expect(splitOf(unlabelled)).toEqual(splitOf(labelled));
  });

  test('reconciles with the Usage summary when it reads a complete day from usage_daily', async () => {
    for (const call of selectionCalls('2026-12-14T09:15:00.000Z', 1000)) await insertRawUsage(call);
    await buildHour('2026-12-14T09:00:00.000Z');
    await rebuildUsageDailyDay('2026-12-14', { db });
    const summary = await expectReconciles({ ...today, startDate: '2026-12-14T00:00:00.000Z' });
    expect(splitOf(summary)).toEqual(expectedSplit(1000, 10, 100));
  });

  test('serves a complete day from usage_daily without scanning hourly rows', async () => {
    for (const call of selectionCalls('2026-12-14T09:15:00.000Z', 1000)) await insertRawUsage(call);
    await buildHour('2026-12-14T09:00:00.000Z');
    await rebuildUsageDailyDay('2026-12-14', { db });
    await db.execute(sql`DELETE FROM usage_hourly`);
    await db.execute(sql`DELETE FROM auto_routing_usage_hourly`);
    const summary = await summaryOf({
      ...today,
      startDate: '2026-12-14T00:00:00.000Z',
      endDate: '2026-12-15T00:00:00.000Z',
    });
    expect(splitOf(summary)).toEqual(expectedSplit(1000));
    expect(usersOf(summary)).toEqual([1, 1, 1, 1]);
  });

  test('never counts another organization live or from the rollups', async () => {
    const mine = await createTestOrganization('Mine', user.id, 0);
    const outside = await createTestOrganization('Outside', other.id, 0);
    for (const createdAt of [builtCall, liveCall]) {
      for (const call of selectionCalls(createdAt, 1, { organizationId: mine.id })) {
        await insertRawUsage(call);
      }
      for (const call of selectionCalls(createdAt, 7, {
        organizationId: outside.id,
        userId: other.id,
      })) {
        await insertRawUsage(call);
      }
    }
    await buildHour(builtHour);
    const summary = await expectReconciles({
      ...today,
      organizationId: mine.id,
      viewAs: 'org-wide',
    });
    expect(splitOf(summary)).toEqual(expectedSplit(1, 1));
    expect(usersOf(summary)).toEqual([1, 1, 1, 1]);
    await expect(
      summaryOf({ ...today, organizationId: outside.id, viewAs: 'org-wide' })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('counts each user once per selection and once in the totals, over all row sources', async () => {
    const team = await createTestOrganization('Distinct users', user.id, 0);
    const third = await insertTestUser();
    const teamCall = (call: Omit<RawUsage, 'organizationId'>) =>
      insertRawUsage({ ...call, organizationId: team.id });
    // `user` is Auto in the routing rollup and again live, `other` manual in
    // the general rollup, and `third` Auto and manual live. So two Auto and
    // two manual users, with `third` in both.
    await teamCall({ createdAt: builtCall, autoModel: 'kilo-auto/frontier', cost: 1 });
    await teamCall({ createdAt: builtCall, userId: other.id, cost: 2 });
    await teamCall({
      createdAt: liveCall,
      userId: third.id,
      autoModel: 'kilo-auto/frontier',
      cost: 4,
    });
    await teamCall({ createdAt: liveCall, userId: third.id, cost: 8 });
    await teamCall({ createdAt: liveCall, autoModel: 'kilo-auto/efficient', cost: 16 });
    await buildHour(builtHour);

    const summary = await expectReconciles({
      ...today,
      organizationId: team.id,
      viewAs: 'org-wide',
    });
    expect(splitOf(summary)).toEqual({
      auto: [3, 21, 0],
      manual: [2, 10, 0],
      unknown: EMPTY_BUCKET,
      classifier: EMPTY_BUCKET,
    });
    expect(usersOf(summary)).toEqual([2, 2, 0, 3]);
    expect(summary.usageSelection.classifier).not.toHaveProperty('distinctUsers');
  });

  test('counts users whose only usage is embeddings or audio transcriptions', async () => {
    const team = await createTestOrganization('Embeddings and audio', user.id, 0);
    const third = await insertTestUser();
    await insertRawUsage({
      createdAt: builtCall,
      userId: other.id,
      organizationId: team.id,
      apiKind: 'embeddings',
      cost: 1,
    });
    await insertRawUsage({
      createdAt: liveCall,
      userId: third.id,
      organizationId: team.id,
      apiKind: 'audio_transcriptions',
      autoModel: 'kilo-auto/efficient',
      cost: 2,
    });
    await buildHour(builtHour);

    const input = { organizationId: team.id, viewAs: 'org-wide' };
    const mixed = await expectReconciles({ ...today, ...input });
    expect(usersOf(mixed)).toEqual([1, 1, 0, 2]);
    const rollup = await expectReconciles({
      ...input,
      startDate: builtHour,
      endDate: '2026-12-15T11:00:00.000Z',
      granularity: 'hour',
    });
    expect(usersOf(rollup)).toEqual([0, 1, 0, 1]);
  });

  test('counts a Balanced-only user in unknown, not Auto', async () => {
    const team = await createTestOrganization('Balanced', user.id, 0);
    for (const createdAt of [builtCall, liveCall]) {
      await insertRawUsage({
        createdAt,
        userId: other.id,
        organizationId: team.id,
        autoModel: 'kilo-auto/balanced',
        model: 'served/a',
        cost: 1,
      });
    }
    await buildHour(builtHour);

    const summary = await expectReconciles({
      ...today,
      organizationId: team.id,
      viewAs: 'org-wide',
    });
    expect(splitOf(summary)).toEqual({
      auto: EMPTY_BUCKET,
      manual: EMPTY_BUCKET,
      unknown: [2, 2, 0],
      classifier: EMPTY_BUCKET,
    });
    expect(usersOf(summary)).toEqual([0, 0, 1, 1]);
  });

  test('falls back to the built hours when the live read runs out of time', async () => {
    process.env.USAGE_QUERY_TIMEOUT_USER_MS = '1000';
    try {
      await db.transaction(async tx => {
        await tx.execute(sql`LOCK TABLE microdollar_usage IN ACCESS EXCLUSIVE MODE`);
        const summary = await summaryOf(today);
        expect(splitOf(summary)).toEqual(expectedSplit(10));
      });
    } finally {
      delete process.env.USAGE_QUERY_TIMEOUT_USER_MS;
    }
    const fallbacks = jest
      .mocked(console.log)
      .mock.calls.map(([line]) => String(line))
      .filter(line => line.includes('usage_query_live_fallback'))
      .map(line => JSON.parse(line) as unknown);
    expect(fallbacks).toEqual([
      {
        type: 'usage_query_live_fallback',
        route: 'autoRoutingAnalytics.getSummary',
        queryLabel: 'summary',
        scope: 'user',
        postgresCode: '57014',
      },
    ]);
  });

  test('reads a sales demo organization live with the split its rollups gave', async () => {
    const demo = await createTestOrganization('Summary demo', user.id, 0);
    const demoHour = '2026-11-10T08:00:00.000Z';
    for (const call of selectionCalls('2026-11-10T08:30:00.000Z', 3, { organizationId: demo.id })) {
      await insertRawUsage(call);
    }
    await buildHour(demoHour);
    const input = {
      startDate: '2026-11-01T00:00:00.000Z',
      endDate: '2026-12-01T00:00:00.000Z',
      granularity: 'day' as const,
      organizationId: demo.id,
      viewAs: 'org-wide' as const,
    };
    const fromRollup = await expectReconciles(input);
    expect(splitOf(fromRollup)).toEqual(expectedSplit(3));

    await db
      .update(organizations)
      .set({ settings: demoOrganizationSettings(new Date()) })
      .where(eq(organizations.id, demo.id));
    await db.execute(sql`DELETE FROM usage_hourly`);
    await db.execute(sql`DELETE FROM auto_routing_usage_hourly`);
    const live = await expectReconciles(input);
    expect(live).toEqual(fromRollup);
  });
});
