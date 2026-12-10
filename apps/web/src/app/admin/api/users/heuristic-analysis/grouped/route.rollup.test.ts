import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { NextRequest } from 'next/server';
import { sql } from 'drizzle-orm';
import { microdollar_usage } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { demoOrganizationSettings } from '@/lib/organizations/sales-demo-settings';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import { rebuildUsageDailyDay, usageDailyDaysToBuild } from '@/lib/usage-daily-rollup';
import { rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';
import { recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import type { GroupedData, GroupedDataResponse, TimeWindow } from '../types';
import { timeWindowSince } from '../timeWindow';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server');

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

const TIME_DIMENSIONS = ['day', 'week', 'month'] as const;
const TIME_WINDOWS: TimeWindow[] = ['7d', '30d', '90d', 'all'];

// The raw query's time expressions, whose PostgreSQL output the route returned as labels.
const TIME_SQL = {
  day: 'DATE(created_at)',
  week: "DATE_TRUNC('week', created_at)",
  month: "DATE_TRUNC('month', created_at)",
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

/** The route's raw query before it read the rollups, kept as the reference it must match. */
async function referenceGroups(
  userId: string,
  timeDimension: (typeof TIME_DIMENSIONS)[number],
  groupByModel: boolean,
  since: string | null
): Promise<GroupedData[]> {
  const result = await db.execute<{
    time: string | Date;
    model?: string | null;
    count: number;
    cost: number;
    input_tokens: number;
    output_tokens: number;
  }>(sql`
    SELECT
      ${sql.raw(TIME_SQL[timeDimension])} AS time,
      ${groupByModel ? sql`model,` : sql``}
      count(*)::float AS count,
      sum(cost)::float AS cost,
      sum(input_tokens)::float AS input_tokens,
      sum(output_tokens)::float AS output_tokens
    FROM microdollar_usage
    WHERE kilo_user_id = ${userId}
      ${since ? sql`AND created_at >= ${since}::timestamptz` : sql``}
    GROUP BY ${groupByModel ? sql`1, 2` : sql`1`}
    ORDER BY ${groupByModel ? sql`1 DESC, 2` : sql`1 DESC`}
  `);
  return result.rows.map(row => ({
    groups: groupByModel
      ? { [timeDimension]: String(row.time), model: row.model ?? null }
      : { [timeDimension]: String(row.time) },
    count: row.count,
    costDollars: row.cost / 1_000_000,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
  }));
}

describe('GET /admin/api/users/heuristic-analysis/grouped over the usage rollups', () => {
  let userId: string;
  let salesDemoOrganizationId: string;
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
    salesDemoOrganizationId = (
      await createTestOrganization('Sales Demo', user.id, 0, demoOrganizationSettings(new Date()))
    ).id;
    const owners = [
      { kilo_user_id: user.id, organization_id: null },
      { kilo_user_id: user.id, organization_id: organizationId },
      { kilo_user_id: user.id, organization_id: salesDemoOrganizationId },
      { kilo_user_id: otherUser.id, organization_id: null },
      // An organization without a row, whose usage the hourly rollup skips.
      { kilo_user_id: user.id, organization_id: crypto.randomUUID() },
    ];
    await db.insert(microdollar_usage).values(
      usageTimes.flatMap((time, timeIndex) =>
        owners.map((owner, ownerIndex) => {
          const n = timeIndex * owners.length + ownerIndex + 1;
          return {
            ...owner,
            ...MODELS[n % MODELS.length],
            cost: 1_000 * n + 7,
            input_tokens: 100 * n,
            output_tokens: 10 * n + 1,
            cache_write_tokens: 0,
            cache_hit_tokens: 0,
            created_at: iso(time),
          };
        })
      )
    );
    // The per-user daily totals the usage writer keeps alongside each row.
    await db.execute(sql`
      INSERT INTO microdollar_usage_daily (kilo_user_id, organization_id, usage_date, total_cost_microdollars)
      SELECT kilo_user_id, organization_id, (created_at AT TIME ZONE 'UTC')::date, sum(cost)
      FROM microdollar_usage
      GROUP BY 1, 2, 3
    `);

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

  it('returns what the raw query returns for every grouping and time window', async () => {
    for (const timeDimension of TIME_DIMENSIONS) {
      for (const groupByModel of [false, true]) {
        for (const since of TIME_WINDOWS) {
          const groupBy = groupByModel ? `${timeDimension},model` : timeDimension;
          const actual = await routeGroups(userId, groupBy, since);
          const expected = await referenceGroups(
            userId,
            timeDimension,
            groupByModel,
            timeWindowSince(since, Date.now())
          );
          expect({ groupBy, since, data: actual.data }).toEqual({
            groupBy,
            since,
            data: expected,
          });
          expect(actual.truncated).toBe(false);
        }
      }
    }
  });

  it('reads built hours from the rollups, not from raw usage', async () => {
    const before = await routeGroups(userId, 'day,model', 'all');
    // Usage of sales demo and missing organizations stays: the rollups leave it out, so it is
    // always read raw.
    await db.execute(sql`
      DELETE FROM microdollar_usage
      WHERE created_at >= ${iso(builtFrom)}::timestamptz
        AND created_at < ${iso(builtUntil)}::timestamptz
        AND organization_id IS DISTINCT FROM ${salesDemoOrganizationId}::uuid
        AND (organization_id IS NULL OR organization_id IN (SELECT id FROM organizations))
    `);

    expect(await routeGroups(userId, 'day,model', 'all')).toEqual(before);
  });

  it('reads raw usage when grouping by user agent, which the rollups do not hold', async () => {
    const before = await routeGroups(userId, 'day,userAgent', 'all');
    await db.execute(sql`
      DELETE FROM microdollar_usage
      WHERE created_at >= ${iso(builtFrom)}::timestamptz
        AND created_at < ${iso(builtUntil)}::timestamptz
    `);

    const after = await routeGroups(userId, 'day,userAgent', 'all');
    const total = (response: GroupedDataResponse) =>
      response.data.reduce((sum, group) => sum + group.count, 0);
    expect(total(after)).toBeLessThan(total(before));
  });
});
