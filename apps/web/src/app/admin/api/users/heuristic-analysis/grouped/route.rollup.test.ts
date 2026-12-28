import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { NextRequest } from 'next/server';
import { sql } from 'drizzle-orm';
import { microdollar_usage, microdollar_usage_metadata } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  demoOrganizationSettings,
  isSalesDemoSettings,
} from '@/lib/organizations/sales-demo-settings';
import { clearUsageCoverageCacheForTest, getUsageCoverage } from '@/lib/usage-analytics/coverage';
import { rebuildUsageDailyDay, usageDailyDaysToBuild } from '@/lib/usage-daily-rollup';
import { rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';
import { lookupId, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import type { GroupedData, GroupedDataResponse, TimeWindow } from '../types';
import { timeWindowSince } from '../timeWindow';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server');

// The exhaustive grouping matrix runs hundreds of rollup reads against Postgres and seeds
// hourly and daily rollups in the hook, which can exceed the default 5s budget under CI load.
jest.setTimeout(30_000);

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

const MODELS = [
  { requested_model: 'anthropic/claude-sonnet', model: 'anthropic/claude-sonnet-served' },
  { requested_model: null, model: 'openai/gpt-mini' },
  { requested_model: 'kilo-auto/frontier', model: null },
];

const TIME_DIMENSIONS = ['day', 'week', 'month', 'total'] as const;
const OTHER_DIMENSIONS = [
  [],
  ['model'],
  ['feature'],
  ['model', 'feature'],
  ['feature', 'model'],
  ['organization'],
  ['organization', 'model'],
  ['organization', 'feature'],
  ['organization', 'model', 'feature'],
] as const;
const TIME_WINDOWS: TimeWindow[] = ['7d', '30d', '90d', 'all'];

// Usage without a feature has no metadata row.
const FEATURES = ['vscode-extension', 'cli', null, 'cloud-agent'];

// The raw query's time buckets, pinned to UTC, labelled as PostgreSQL printed them under a UTC
// session.
const TIME_SQL = {
  total: 'NULL::text',
  day: "to_char(mu.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')",
  week: "to_char(date_trunc('week', mu.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') || ' 00:00:00+00'",
  month:
    "to_char(date_trunc('month', mu.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') || ' 00:00:00+00'",
} as const;

const OTHER_SQL = {
  model: 'mu.model',
  feature: 'f.feature',
  organization: "o.name || ' (' || mu.organization_id::text || ')'",
} as const;

async function routeGroups(userId: string, groupBy: string, since: TimeWindow) {
  const response = await GET(
    new NextRequest(
      `http://localhost:3000/admin/api/users/heuristic-analysis/grouped?userId=${encodeURIComponent(userId)}&groupBy=${groupBy}&since=${since}`
    )
  );
  expect(response.status).toBe(200);
  return (await response.json()) as GroupedDataResponse;
}

/**
 * The route's raw query before it read the rollups, restricted to what the rollups hold: whole
 * built hours from the first hour at or after the window's start, of a user with a row, in
 * personal and non-demo organization usage. It is the reference the route must match.
 */
async function referenceGroups(
  userId: string,
  timeDimension: (typeof TIME_DIMENSIONS)[number],
  otherDimensions: readonly (keyof typeof OTHER_SQL)[],
  since: string | null
): Promise<GroupedData[]> {
  const coverage = await getUsageCoverage();
  if (!coverage) return [];
  const startMs = Math.max(
    since ? Math.ceil(Date.parse(since) / HOUR_MS) * HOUR_MS : -Infinity,
    Date.parse(coverage.startDate)
  );
  const columns = sql.join(
    otherDimensions.map(
      dimension => sql`${sql.raw(OTHER_SQL[dimension])} AS ${sql.raw(dimension)}, `
    ),
    sql``
  );
  const positions = sql.raw(
    Array.from({ length: otherDimensions.length + 1 }, (_, i) => i + 1).join(', ')
  );
  const order = sql.raw(['1 DESC', ...otherDimensions.map((_, i) => String(i + 2))].join(', '));
  const result = await db.execute<
    {
      time: string | Date;
      count: number;
      cost: number;
      input_tokens: number;
      output_tokens: number;
    } & { [dimension in keyof typeof OTHER_SQL]?: string | null }
  >(sql`
    SELECT
      ${sql.raw(TIME_SQL[timeDimension])} AS time,
      ${columns}
      count(*)::float AS count,
      sum(mu.cost)::float AS cost,
      sum(mu.input_tokens)::float AS input_tokens,
      sum(mu.output_tokens)::float AS output_tokens
    FROM microdollar_usage mu
    LEFT JOIN organizations o ON o.id = mu.organization_id
    LEFT JOIN microdollar_usage_metadata meta ON meta.id = mu.id
    LEFT JOIN feature f ON f.feature_id = meta.feature_id
    WHERE mu.kilo_user_id = ${userId}
      AND mu.kilo_user_id IN (SELECT id FROM kilocode_users)
      AND (mu.organization_id IS NULL OR mu.organization_id IN (
        SELECT id FROM organizations WHERE NOT ${isSalesDemoSettings(sql`settings`)}
      ))
      AND mu.created_at >= ${iso(startMs)}::timestamptz
      AND mu.created_at < ${coverage.endDate}::timestamptz
    GROUP BY ${positions}
    ORDER BY ${order}
  `);
  return result.rows.map(row => ({
    groups: {
      ...(timeDimension === 'total' ? {} : { [timeDimension]: String(row.time) }),
      ...Object.fromEntries(otherDimensions.map(dimension => [dimension, row[dimension] ?? null])),
    },
    count: row.count,
    costDollars: row.cost / 1_000_000,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
  }));
}

describe('GET /admin/api/users/heuristic-analysis/grouped over the usage rollups', () => {
  let userId: string;
  let salesDemoOrganizationId: string;
  let unmappedOrganizationId: string;
  let builtFrom: number;
  let builtUntil: number;

  beforeEach(async () => {
    await cleanupDbForTest();
    clearUsageCoverageCacheForTest();
    jest.spyOn(console, 'log').mockImplementation(() => {});

    // 12:30 UTC, so a window's start falls mid-hour and the built hours end inside a UTC day.
    const now = Math.floor(Date.now() / DAY_MS) * DAY_MS - 11.5 * HOUR_MS;
    jest.useFakeTimers({ now, doNotFake: ['nextTick', 'performance', 'setImmediate'] });
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
    builtFrom = hourStart - 60 * DAY_MS;
    builtUntil = hourStart - 5 * HOUR_MS;
    const usageTimes = [
      now - 200 * DAY_MS,
      builtFrom - 1,
      builtFrom,
      now - 45 * DAY_MS,
      now - 30 * DAY_MS - 60 * 1000,
      now - 30 * DAY_MS + 60 * 1000,
      now - 10 * DAY_MS,
      now - 7 * DAY_MS - 60 * 1000,
      now - 7 * DAY_MS + 60 * 1000,
      now - 2 * DAY_MS,
      builtUntil - 1,
      builtUntil,
      now - 60 * 1000,
    ];

    const user = await insertTestUser();
    const otherUser = await insertTestUser();
    userId = user.id;
    const organizationId = (await createTestOrganization('Rollup Org', user.id, 0)).id;
    // A same-named organization with usage but no direct membership for this user.
    const otherOrganizationId = (await createTestOrganization('Rollup Org', otherUser.id, 0)).id;
    salesDemoOrganizationId = (
      await createTestOrganization('Sales Demo', user.id, 0, demoOrganizationSettings(new Date()))
    ).id;
    unmappedOrganizationId = crypto.randomUUID();
    const owners = [
      { kilo_user_id: user.id, organization_id: null },
      { kilo_user_id: user.id, organization_id: organizationId },
      { kilo_user_id: user.id, organization_id: otherOrganizationId },
      { kilo_user_id: user.id, organization_id: salesDemoOrganizationId },
      { kilo_user_id: otherUser.id, organization_id: null },
      { kilo_user_id: otherUser.id, organization_id: otherOrganizationId },
      // An organization without a row, whose usage the hourly rollup skips.
      { kilo_user_id: user.id, organization_id: unmappedOrganizationId },
    ];
    const featureIds = await Promise.all(
      FEATURES.map(feature => (feature ? lookupId('feature', feature) : null))
    );
    const inserted = await db
      .insert(microdollar_usage)
      .values(
        usageTimes.flatMap((time, timeIndex) =>
          owners.map((owner, ownerIndex) => {
            const n = timeIndex * owners.length + ownerIndex + 1;
            return {
              ...owner,
              ...MODELS[n % MODELS.length],
              cost: owner.organization_id === otherOrganizationId ? 0 : 1_000 * n + 7,
              input_tokens: 100 * n,
              output_tokens: 10 * n + 1,
              cache_write_tokens: 0,
              cache_hit_tokens: 0,
              created_at: iso(time),
            };
          })
        )
      )
      .returning({ id: microdollar_usage.id, created_at: microdollar_usage.created_at });
    // The hourly rollup reads a request's feature from its metadata row.
    await db.insert(microdollar_usage_metadata).values(
      inserted.flatMap(({ id, created_at }, index) => {
        const featureId = featureIds[index % featureIds.length];
        return featureId === null ? [] : [{ id, created_at, feature_id: featureId }];
      })
    );

    const builtHours = new Set(
      usageTimes
        .filter(time => time >= builtFrom && time < builtUntil)
        .map(time => Math.floor(time / HOUR_MS) * HOUR_MS)
    );
    for (const hour of builtHours) await rebuildUsageHourlyHour(iso(hour), { db });
    await recordUsageHours(iso(builtFrom), iso(builtUntil));
    for (const day of await usageDailyDaysToBuild(db)) await rebuildUsageDailyDay(day, { db });

    const mockedAdmin = await insertTestUser({ is_admin: true });
    mockedGetUserFromAuth.mockResolvedValue({ user: mockedAdmin, authFailedResponse: null });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('returns what the raw query returns over the built hours for every grouping and time window', async () => {
    let compared = 0;
    for (const timeDimension of TIME_DIMENSIONS) {
      for (const otherDimensions of OTHER_DIMENSIONS) {
        for (const since of TIME_WINDOWS) {
          const groupBy = [timeDimension, ...otherDimensions].join(',');
          const actual = await routeGroups(userId, groupBy, since);
          const expected = await referenceGroups(
            userId,
            timeDimension,
            otherDimensions,
            timeWindowSince(since, Date.now())
          );
          expect({ groupBy, since, data: actual.data }).toEqual({
            groupBy,
            since,
            data: expected,
          });
          expect(actual.truncated).toBe(false);
          expect(actual.coverage).toEqual({ startDate: iso(builtFrom), endDate: iso(builtUntil) });
          compared++;
        }
      }
    }
    expect(compared).toBe(TIME_DIMENSIONS.length * OTHER_DIMENSIONS.length * TIME_WINDOWS.length);
  });

  it('groups by feature, with usage without a feature in a null group', async () => {
    const { data } = await routeGroups(userId, 'month,feature', 'all');

    expect(new Set(data.map(group => group.groups.feature))).toEqual(
      new Set(['vscode-extension', 'cli', 'cloud-agent', null])
    );
  });

  it('groups by day, model and feature at once', async () => {
    const { data } = await routeGroups(userId, 'day,model,feature', 'all');

    expect(data.length).toBeGreaterThan(0);
    for (const group of data) {
      expect(Object.keys(group.groups).sort()).toEqual(['day', 'feature', 'model']);
    }
    const total = (since: TimeWindow, groupBy: string) =>
      routeGroups(userId, groupBy, since).then(response =>
        response.data.reduce((sum, group) => sum + group.count, 0)
      );
    expect(await total('all', 'day,model,feature')).toBe(await total('all', 'day'));
  });

  it('reads built hours from the rollups, not from raw usage', async () => {
    const before = await routeGroups(userId, 'total,organization,model,feature', 'all');
    await db.execute(sql`
      DELETE FROM microdollar_usage
      WHERE created_at >= ${iso(builtFrom)}::timestamptz
        AND created_at < ${iso(builtUntil)}::timestamptz
    `);

    expect(await routeGroups(userId, 'total,organization,model,feature', 'all')).toEqual(before);
  });

  it('counts neither unbuilt hours, history before built coverage nor sales demo usage', async () => {
    const rawCount = async (condition: ReturnType<typeof sql>) =>
      (
        await db.execute<{ count: number }>(sql`
          SELECT count(*)::float AS count
          FROM microdollar_usage
          WHERE kilo_user_id = ${userId} AND ${condition}
        `)
      ).rows[0].count;
    const builtRange = sql`created_at >= ${iso(builtFrom)}::timestamptz AND created_at < ${iso(builtUntil)}::timestamptz`;

    const { data } = await routeGroups(userId, 'month', 'all');

    const counted = data.reduce((sum, group) => sum + group.count, 0);
    expect(counted).toBe(
      await rawCount(sql`${builtRange} AND (organization_id IS NULL OR organization_id IN (
        SELECT id FROM organizations WHERE NOT ${isSalesDemoSettings(sql`settings`)}
      ))`)
    );
    // Each kind of usage the route leaves out exists in the fixture.
    expect(await rawCount(sql`created_at >= ${iso(builtUntil)}::timestamptz`)).toBeGreaterThan(0);
    expect(await rawCount(sql`created_at < ${iso(builtFrom)}::timestamptz`)).toBeGreaterThan(0);
    expect(
      await rawCount(sql`${builtRange} AND organization_id = ${salesDemoOrganizationId}::uuid`)
    ).toBeGreaterThan(0);
    expect(
      await rawCount(sql`${builtRange} AND organization_id = ${unmappedOrganizationId}::uuid`)
    ).toBeGreaterThan(0);
  });

  it('returns no groups while nothing is built', async () => {
    await db.execute(sql`DELETE FROM usage_hourly_hours`);
    clearUsageCoverageCacheForTest();

    expect(await routeGroups(userId, 'day,model', 'all')).toEqual({
      data: [],
      truncated: false,
      coverage: null,
    });
  });
});
