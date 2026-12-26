import { NextRequest } from 'next/server';
import { microdollar_usage, microdollar_usage_metadata } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { PaginatedRawDataResponse, SessionsResponse } from '../types';
import { GET as getRaw } from '../raw/route';
import { GET as getSessions } from './route';

jest.mock('@kilocode/web-shared/lib/user/server');

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

async function insertUsage(
  userId: string,
  usage: { model: string; cost: number; createdAt: string; sessionId: string | null }
) {
  const [row] = await db
    .insert(microdollar_usage)
    .values({
      kilo_user_id: userId,
      model: usage.model,
      cost: usage.cost,
      input_tokens: 10,
      output_tokens: 20,
      cache_write_tokens: 3,
      cache_hit_tokens: 4,
      created_at: usage.createdAt,
    })
    .returning({ id: microdollar_usage.id, created_at: microdollar_usage.created_at });
  await db.insert(microdollar_usage_metadata).values({
    id: row.id,
    created_at: row.created_at,
    session_id: usage.sessionId,
  });
  return row.id;
}

function request(route: 'raw' | 'sessions', query: string) {
  return new NextRequest(
    `http://localhost:3000/admin/api/users/heuristic-analysis/${route}?${query}`
  );
}

describe('session and filtered usage routes', () => {
  let userId: string;
  let ids: { a1: string; a2: string; b1: string; none: string };

  beforeEach(async () => {
    const admin = await insertTestUser({ is_admin: true });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    const user = await insertTestUser();
    userId = encodeURIComponent(user.id);
    ids = {
      a1: await insertUsage(user.id, {
        model: 'model-a',
        cost: 1_000,
        createdAt: '2026-10-19T10:00:00.000Z',
        sessionId: 'session-a',
      }),
      a2: await insertUsage(user.id, {
        model: 'model-b',
        cost: 2_000_000,
        createdAt: '2026-10-19T10:05:00.000Z',
        sessionId: 'session-a',
      }),
      b1: await insertUsage(user.id, {
        model: 'model-a',
        cost: 0,
        createdAt: '2026-10-20T09:00:00.000Z',
        sessionId: 'session-b',
      }),
      none: await insertUsage(user.id, {
        model: 'model-a',
        cost: 500,
        createdAt: '2026-10-18T09:00:00.000Z',
        sessionId: null,
      }),
    };
  });

  test('sums usage per session, most recent session first', async () => {
    const response = await getSessions(request('sessions', `userId=${userId}&since=all`));
    expect(response.status).toBe(200);
    const body = (await response.json()) as SessionsResponse;
    expect(body.truncated).toBe(false);
    expect(body.data.map(session => session.sessionId)).toEqual(['session-b', 'session-a', null]);
    expect(body.data[1]).toEqual(
      expect.objectContaining({
        count: 2,
        costDollars: 2.001,
        inputTokens: 20,
        outputTokens: 40,
        cacheHitTokens: 8,
        cacheWriteTokens: 6,
        models: ['model-a', 'model-b'],
      })
    );
  });

  test('raw view lists one session oldest first', async () => {
    const response = await getRaw(request('raw', `userId=${userId}&since=all&sessionId=session-a`));
    const body = (await response.json()) as PaginatedRawDataResponse;
    expect(body.data.map(row => row.id)).toEqual([ids.a1, ids.a2]);
  });

  test('raw view pages through one session oldest first', async () => {
    const query = `userId=${userId}&since=all&sessionId=session-a&limit=1`;
    const first = (await (await getRaw(request('raw', query))).json()) as PaginatedRawDataResponse;
    expect(first.data.map(row => row.id)).toEqual([ids.a1]);
    const cursor = first.pagination.nextCursor as string;
    const second = (await (
      await getRaw(request('raw', `${query}&page=2&cursor=${cursor}`))
    ).json()) as PaginatedRawDataResponse;
    expect(second.data.map(row => row.id)).toEqual([ids.a2]);
    expect(second.pagination.hasMore).toBe(false);
  });

  test('raw view applies the date range, model and cost bounds', async () => {
    const response = await getRaw(
      request(
        'raw',
        `userId=${userId}&from=2026-10-19T00:00:00Z&to=2026-10-21T00:00:00Z&model=model-a&minCost=0.000001`
      )
    );
    const body = (await response.json()) as PaginatedRawDataResponse;
    expect(body.data.map(row => row.id)).toEqual([ids.a1]);
  });

  test('rejects invalid filters', async () => {
    const response = await getSessions(request('sessions', `userId=${userId}&minCost=-1`));
    expect(response.status).toBe(400);
  });
});
