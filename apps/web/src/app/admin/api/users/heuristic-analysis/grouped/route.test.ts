import { NextRequest } from 'next/server';
import { sql } from 'drizzle-orm';
import { microdollar_usage } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import { rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';
import { recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import type { GroupedDataResponse } from '../types';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server');

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

async function getGrouped(userId: string, groupBy: string): Promise<GroupedDataResponse> {
  const response = await GET(
    new NextRequest(
      `http://localhost:3000/admin/api/users/heuristic-analysis/grouped?userId=${encodeURIComponent(userId)}&groupBy=${groupBy}&since=all`
    )
  );
  expect(response.status).toBe(200);
  return (await response.json()) as GroupedDataResponse;
}

const USAGE_TIME = '2026-11-01T12:00:00Z';

/** Builds the rollups for the hour the usage helpers insert into. */
async function buildUsageHour(): Promise<void> {
  await rebuildUsageHourlyHour(USAGE_TIME, { db });
  await recordUsageHours('2026-11-01T11:00:00Z', '2026-11-01T14:00:00Z');
  clearUsageCoverageCacheForTest();
}

async function getStatus(userId: string, groupBy: string): Promise<number> {
  const response = await GET(
    new NextRequest(
      `http://localhost:3000/admin/api/users/heuristic-analysis/grouped?userId=${encodeURIComponent(userId)}&groupBy=${groupBy}&since=all`
    )
  );
  return response.status;
}

/** One usage row per model, all on the same day. */
async function insertModelUsage(userId: string, models: string[]): Promise<void> {
  await db.insert(microdollar_usage).values(
    models.map(model => ({
      kilo_user_id: userId,
      model,
      cost: 1,
      input_tokens: 1,
      output_tokens: 1,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      created_at: USAGE_TIME,
    }))
  );
}

/** One usage row per feature, all on the same day, with the metadata the hourly rollup reads. */
async function insertFeatureUsage(userId: string, features: string[]): Promise<void> {
  await db.execute(sql`
    WITH features AS (
      INSERT INTO feature (feature)
      SELECT unnest(${sql.param(features)}::text[])
      RETURNING feature_id
    ),
    usage AS (
      INSERT INTO microdollar_usage
        (kilo_user_id, model, cost, input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens, created_at)
      SELECT ${userId}, 'model', 1, 1, 1, 0, 0, ${USAGE_TIME}::timestamptz
      FROM features
      RETURNING id
    )
    INSERT INTO microdollar_usage_metadata (id, created_at, feature_id)
    SELECT usage.id, ${USAGE_TIME}::timestamptz, features.feature_id
    FROM (SELECT id, row_number() OVER () AS n FROM usage) usage
    JOIN (SELECT feature_id, row_number() OVER () AS n FROM features) features USING (n)
  `);
}

const padded = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix}-${String(i).padStart(3, '0')}`);

describe('GET /admin/api/users/heuristic-analysis/grouped', () => {
  beforeEach(async () => {
    const admin = await insertTestUser({ is_admin: true });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    clearUsageCoverageCacheForTest();
  });

  it('returns every group when under the cap', async () => {
    const user = await insertTestUser();
    await insertModelUsage(user.id, ['model-a', 'model-b']);
    await buildUsageHour();

    const body = await getGrouped(user.id, 'day,model');

    expect(body.truncated).toBe(false);
    expect(body.data.map(group => group.groups.model)).toEqual(['model-a', 'model-b']);
  });

  it.each([
    ['day', { day: '2026-11-01' }],
    ['week', { week: '2026-10-26 00:00:00+00' }],
    ['month', { month: '2026-11-01 00:00:00+00' }],
    ['total', {}],
  ])('groups usage by %s in UTC', async (timeDimension, expectedGroups) => {
    const user = await insertTestUser();
    await insertModelUsage(user.id, ['model-a']);
    await buildUsageHour();

    const body = await getGrouped(user.id, timeDimension);

    expect(body.data).toEqual([
      {
        groups: expectedGroups,
        count: 1,
        costDollars: 0.000001,
        inputTokens: 1,
        outputTokens: 1,
      },
    ]);
  });

  it('caps model groups at 500 and reports truncation', async () => {
    const user = await insertTestUser();
    await insertModelUsage(user.id, padded('model', 501));
    await buildUsageHour();

    const body = await getGrouped(user.id, 'day,model');

    expect(body.truncated).toBe(true);
    expect(body.data).toHaveLength(500);
    expect(body.data.at(-1)?.groups.model).toBe('model-499');
  }, 30_000);

  it('caps feature groups at 500 and reports truncation', async () => {
    const user = await insertTestUser();
    await insertFeatureUsage(user.id, padded(`feature-${user.id}`, 501));
    await buildUsageHour();

    const body = await getGrouped(user.id, 'day,feature');

    expect(body.truncated).toBe(true);
    expect(body.data).toHaveLength(500);
    expect(body.data.at(-1)?.groups.feature).toBe(`feature-${user.id}-499`);
  }, 30_000);

  it('caps groups of model and feature together', async () => {
    const user = await insertTestUser();
    await insertFeatureUsage(user.id, padded(`feature-${user.id}`, 501));
    await buildUsageHour();

    const body = await getGrouped(user.id, 'day,model,feature');

    expect(body.truncated).toBe(true);
    expect(body.data).toHaveLength(500);
  }, 30_000);

  it.each([
    ['user agent, which is no longer grouped by', 'day,userAgent'],
    ['a repeated dimension', 'day,model,model'],
    ['a repeated feature after model', 'day,feature,model,feature'],
    ['a repeated organization', 'total,organization,feature,organization'],
    ['no time dimension', 'model'],
    ['a time dimension after the first', 'day,week'],
    ['an unknown dimension', 'day,unknown'],
  ])('rejects %s', async (_name, groupBy) => {
    const user = await insertTestUser();

    expect(await getStatus(user.id, groupBy)).toBe(400);
  });

  it.each(['week', 'month', 'day,model', 'week,feature', 'month,feature,model'])(
    'accepts groupBy %s',
    async groupBy => {
      const user = await insertTestUser();

      expect(await getStatus(user.id, groupBy)).toBe(200);
    }
  );
});
