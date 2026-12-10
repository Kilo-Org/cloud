import { NextRequest } from 'next/server';
import { sql } from 'drizzle-orm';
import { microdollar_usage } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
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
      created_at: '2026-11-01T12:00:00Z',
    }))
  );
}

/** One usage row per user agent, all on the same day, with the metadata the usage view joins. */
async function insertUserAgentUsage(userId: string, userAgents: string[]): Promise<void> {
  await db.execute(sql`
    WITH agents AS (
      INSERT INTO http_user_agent (http_user_agent)
      SELECT unnest(${sql.param(userAgents)}::text[])
      RETURNING http_user_agent_id
    ),
    usage AS (
      INSERT INTO microdollar_usage
        (kilo_user_id, model, cost, input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens, created_at)
      SELECT ${userId}, 'model', 1, 1, 1, 0, 0, '2026-11-01T12:00:00Z'::timestamptz
      FROM agents
      RETURNING id
    )
    INSERT INTO microdollar_usage_metadata (id, created_at, message_id, http_user_agent_id)
    SELECT usage.id, '2026-11-01T12:00:00Z'::timestamptz, usage.id::text, agents.http_user_agent_id
    FROM (SELECT id, row_number() OVER () AS n FROM usage) usage
    JOIN (SELECT http_user_agent_id, row_number() OVER () AS n FROM agents) agents USING (n)
  `);
}

const padded = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix}-${String(i).padStart(3, '0')}`);

describe('GET /admin/api/users/heuristic-analysis/grouped', () => {
  beforeEach(async () => {
    const admin = await insertTestUser({ is_admin: true });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
  });

  it('returns every group when under the cap', async () => {
    const user = await insertTestUser();
    await insertModelUsage(user.id, ['model-a', 'model-b']);

    const body = await getGrouped(user.id, 'day,model');

    expect(body.truncated).toBe(false);
    expect(body.data.map(group => group.groups.model)).toEqual(['model-a', 'model-b']);
  });

  it('caps model groups at 500 and reports truncation', async () => {
    const user = await insertTestUser();
    await insertModelUsage(user.id, padded('model', 501));

    const body = await getGrouped(user.id, 'day,model');

    expect(body.truncated).toBe(true);
    expect(body.data).toHaveLength(500);
    expect(body.data.at(-1)?.groups.model).toBe('model-499');
  });

  it('caps user agent groups at 500 and reports truncation', async () => {
    const user = await insertTestUser();
    await insertUserAgentUsage(user.id, padded(`agent-${user.id}`, 501));

    const body = await getGrouped(user.id, 'day,userAgent');

    expect(body.truncated).toBe(true);
    expect(body.data).toHaveLength(500);
    expect(body.data.at(-1)?.groups.userAgent).toBe(`agent-${user.id}-499`);
  });
});
