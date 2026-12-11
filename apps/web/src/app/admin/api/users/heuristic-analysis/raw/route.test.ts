import { NextRequest } from 'next/server';
import { microdollar_usage, microdollar_usage_metadata } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { PaginatedRawDataResponse } from '../types';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server');

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

describe('GET /admin/api/users/heuristic-analysis/raw', () => {
  beforeEach(async () => {
    const admin = await insertTestUser({ is_admin: true });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
  });

  test('returns the usage view rows of the user', async () => {
    const user = await insertTestUser();
    const [usage] = await db
      .insert(microdollar_usage)
      .values({
        kilo_user_id: user.id,
        model: 'test-model',
        cost: 5,
        input_tokens: 1,
        output_tokens: 2,
        cache_write_tokens: 0,
        cache_hit_tokens: 0,
      })
      .returning({ id: microdollar_usage.id, created_at: microdollar_usage.created_at });
    await db
      .insert(microdollar_usage_metadata)
      .values({ id: usage.id, created_at: usage.created_at, status_code: 200 });

    const response = await GET(
      new NextRequest(
        `http://localhost:3000/admin/api/users/heuristic-analysis/raw?userId=${encodeURIComponent(user.id)}&since=all`
      )
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as PaginatedRawDataResponse;
    expect(body.pagination).toEqual({ page: 1, limit: 100, hasMore: false });
    expect(body.data).toEqual([
      expect.objectContaining({
        id: usage.id,
        kilo_user_id: user.id,
        model: 'test-model',
        cost: 5,
        status_code: 200,
        is_ja4_whitelisted: false,
      }),
    ]);
  });
});
