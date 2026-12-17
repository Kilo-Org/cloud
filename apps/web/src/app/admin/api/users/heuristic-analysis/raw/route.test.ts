import { NextRequest } from 'next/server';
import { microdollar_usage, microdollar_usage_metadata } from '@kilocode/db/schema';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import type * as DrizzleModule from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { PaginatedRawDataResponse } from '../types';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server');

type CapturedQuery = { sql: string; params: unknown[] };
const capturedReadSql: CapturedQuery[] = [];

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual<typeof DrizzleModule>('@kilocode/web-shared/lib/drizzle');
  const actualReadSelect = actual.readDb.select.bind(actual.readDb) as unknown as (
    ...args: unknown[]
  ) => {
    from: (...fromArgs: unknown[]) => {
      toSQL?: () => CapturedQuery;
      then?: (...thenArgs: unknown[]) => unknown;
    };
  };
  const readSelect = jest.fn((...args: unknown[]) => {
    const builder = actualReadSelect(...args);
    const originalFrom = builder.from.bind(builder);
    builder.from = (...fromArgs: unknown[]) => {
      const query = originalFrom(...fromArgs);
      const originalThen = query.then?.bind(query);
      if (originalThen) {
        query.then = (...thenArgs: unknown[]) => {
          if (typeof query.toSQL === 'function') {
            capturedReadSql.push(query.toSQL());
          }
          return originalThen(...thenArgs);
        };
      }
      return query;
    };
    return builder;
  });
  const actualPrimarySelect = actual.db.select.bind(actual.db) as unknown as (
    ...args: unknown[]
  ) => unknown;
  const primarySelect = jest.fn((...args: unknown[]) => actualPrimarySelect(...args));
  const primaryDb = new Proxy(actual.db, {
    get(target, prop, receiver) {
      if (prop === 'select') return primarySelect;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    ...actual,
    db: primaryDb,
    readDb: { select: readSelect },
  };
});

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedReadDbSelect = jest.mocked(readDb.select);
const mockedPrimaryDbSelect = jest.mocked(db.select);

const SAME_TIMESTAMP = '2026-01-02T00:00:00.000Z';
const OLDER_TIMESTAMP = '2026-01-01T00:00:00.000Z';
const IDS = {
  newest: '00000000-0000-4000-8000-000000000005',
  newer: '00000000-0000-4000-8000-000000000004',
  middle: '00000000-0000-4000-8000-000000000003',
  older: '00000000-0000-4000-8000-000000000002',
  oldest: '00000000-0000-4000-8000-000000000001',
};

function createRawRequest(params: URLSearchParams): NextRequest {
  return new NextRequest(`${APP_URL}/admin/api/users/heuristic-analysis/raw?${params.toString()}`);
}

async function insertUsageRow(userId: string, id: string, createdAt: string) {
  await db.insert(microdollar_usage).values({
    id,
    kilo_user_id: userId,
    created_at: createdAt,
    model: 'test-model',
    cost: 1,
    input_tokens: 1,
    output_tokens: 1,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
  });
}

describe('GET /admin/api/users/heuristic-analysis/raw', () => {
  beforeEach(async () => {
    capturedReadSql.length = 0;
    mockedReadDbSelect.mockClear();
    mockedPrimaryDbSelect.mockClear();
    const admin = await insertTestUser({ is_admin: true });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
  });

  test('returns the usage view rows of the user from the read database', async () => {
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

    mockedPrimaryDbSelect.mockClear();
    const response = await GET(
      createRawRequest(new URLSearchParams({ userId: user.id, since: 'all' }))
    );

    expect(response.status).toBe(200);
    expect(mockedReadDbSelect).toHaveBeenCalledTimes(1);
    expect(mockedPrimaryDbSelect).not.toHaveBeenCalled();
    expect(capturedReadSql).toHaveLength(1);
    expect(capturedReadSql[0].sql.toLowerCase()).not.toContain('offset');
    expect(capturedReadSql[0].sql.toLowerCase()).toMatch(
      /order by .*created_at.* desc, .*id.* desc/
    );

    const body = (await response.json()) as PaginatedRawDataResponse;
    expect(body.pagination).toEqual({
      page: 1,
      limit: 100,
      hasMore: false,
      nextCursor: null,
    });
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

  test('paginates deterministically across equal timestamps with keyset cursors and no OFFSET', async () => {
    const user = await insertTestUser();
    await insertUsageRow(user.id, IDS.newest, SAME_TIMESTAMP);
    await insertUsageRow(user.id, IDS.newer, SAME_TIMESTAMP);
    await insertUsageRow(user.id, IDS.middle, SAME_TIMESTAMP);
    await insertUsageRow(user.id, IDS.older, OLDER_TIMESTAMP);
    await insertUsageRow(user.id, IDS.oldest, OLDER_TIMESTAMP);

    const seenIds: string[] = [];
    const pageNumbers: number[] = [];
    let cursor: string | null = null;
    mockedPrimaryDbSelect.mockClear();

    for (let requestedPage = 1; requestedPage <= 4; requestedPage++) {
      const params = new URLSearchParams({
        userId: user.id,
        since: 'all',
        limit: '2',
        page: String(requestedPage),
      });
      if (cursor) params.set('cursor', cursor);

      const response = await GET(createRawRequest(params));

      expect(response.status).toBe(200);
      const body = (await response.json()) as PaginatedRawDataResponse;
      pageNumbers.push(body.pagination.page);
      seenIds.push(...body.data.map(row => row.id));

      if (!body.pagination.hasMore) {
        expect(body.pagination.nextCursor).toBeNull();
        break;
      }
      expect(typeof body.pagination.nextCursor).toBe('string');
      cursor = body.pagination.nextCursor;
    }

    expect(pageNumbers).toEqual([1, 2, 3]);
    expect(seenIds).toEqual([IDS.newest, IDS.newer, IDS.middle, IDS.older, IDS.oldest]);
    expect(mockedReadDbSelect).toHaveBeenCalledTimes(3);
    expect(mockedPrimaryDbSelect).not.toHaveBeenCalled();
    expect(capturedReadSql).toHaveLength(3);
    for (const query of capturedReadSql) {
      const normalized = query.sql.toLowerCase();
      expect(normalized).not.toContain('offset');
      expect(normalized).toContain('limit');
      expect(query.params).toContain(3); // limit + 1
    }
    // Subsequent pages must include the index-friendly keyset bound created_at <= cursor
    // combined with the strict (created_at < cursor OR id < cursor) tie-breaker.
    for (const query of capturedReadSql.slice(1)) {
      const normalized = query.sql.toLowerCase();
      expect(normalized).toContain('"created_at" <=');
      expect(normalized).toContain('"created_at" <');
      expect(normalized).toContain('"id" <');
    }
  });

  test('seeks from the cursor instead of offsetting when newer rows are inserted', async () => {
    const user = await insertTestUser();
    const localIds = {
      insertedAfterPage1: '00000000-0000-4000-8000-000000000016',
      newer: '00000000-0000-4000-8000-000000000014',
      middle: '00000000-0000-4000-8000-000000000013',
      older: '00000000-0000-4000-8000-000000000012',
    };
    await insertUsageRow(user.id, localIds.newer, SAME_TIMESTAMP);
    await insertUsageRow(user.id, localIds.middle, SAME_TIMESTAMP);
    await insertUsageRow(user.id, localIds.older, OLDER_TIMESTAMP);

    const firstResponse = await GET(
      createRawRequest(new URLSearchParams({ userId: user.id, since: 'all', limit: '2' }))
    );
    expect(firstResponse.status).toBe(200);
    const firstBody = (await firstResponse.json()) as PaginatedRawDataResponse;
    expect(firstBody.data.map(row => row.id)).toEqual([localIds.newer, localIds.middle]);
    expect(typeof firstBody.pagination.nextCursor).toBe('string');

    // A newer row arrives after the first page was fetched. A keyset seek from
    // the returned cursor must not be shifted by the new row, whereas OFFSET
    // pagination would skip into different rows.
    await insertUsageRow(user.id, localIds.insertedAfterPage1, SAME_TIMESTAMP);

    const secondResponse = await GET(
      createRawRequest(
        new URLSearchParams({
          userId: user.id,
          since: 'all',
          limit: '2',
          page: '2',
          cursor: firstBody.pagination.nextCursor as string,
        })
      )
    );
    expect(secondResponse.status).toBe(200);
    const secondBody = (await secondResponse.json()) as PaginatedRawDataResponse;
    expect(secondBody.data.map(row => row.id)).toEqual([localIds.older]);
    expect(secondBody.pagination.hasMore).toBe(false);
  });

  test('rejects malformed cursors, invalid pages, and cursorless pages after the first', async () => {
    const user = await insertTestUser();
    const missingIdCursor = Buffer.from(JSON.stringify({ createdAt: SAME_TIMESTAMP })).toString(
      'base64url'
    );
    const invalidTimestampCursor = Buffer.from(
      JSON.stringify({ createdAt: 'hello 2020', id: IDS.newest })
    ).toString('base64url');
    const impossibleDateCursor = Buffer.from(
      JSON.stringify({ createdAt: '2026-02-30T00:00:00.000Z', id: IDS.newest })
    ).toString('base64url');
    const invalidUuidCursor = Buffer.from(
      JSON.stringify({ createdAt: SAME_TIMESTAMP, id: 'not-a-uuid' })
    ).toString('base64url');

    const invalidQueries: Array<Record<string, string>> = [
      { page: '2', limit: '2', since: 'all' },
      { page: '2', limit: '2', since: 'all', cursor: '' },
      { page: '2', limit: '2', since: 'all', cursor: 'not-a-cursor' },
      { page: '2', limit: '2', since: 'all', cursor: missingIdCursor },
      { page: '2', limit: '2', since: 'all', cursor: invalidTimestampCursor },
      { page: '2', limit: '2', since: 'all', cursor: impossibleDateCursor },
      { page: '2', limit: '2', since: 'all', cursor: invalidUuidCursor },
      { page: '0', limit: '2', since: 'all' },
      { page: '-1', limit: '2', since: 'all' },
      { page: 'abc', limit: '2', since: 'all' },
    ];

    mockedPrimaryDbSelect.mockClear();
    for (const query of invalidQueries) {
      const params = new URLSearchParams(query);
      params.set('userId', user.id);
      const response = await GET(createRawRequest(params));
      expect(response.status).toBe(400);
    }
    expect(mockedReadDbSelect).not.toHaveBeenCalled();
    expect(mockedPrimaryDbSelect).not.toHaveBeenCalled();
  });
});
