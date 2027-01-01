import { NextRequest } from 'next/server';
import { kilocode_users } from '@kilocode/db';
import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { PgDialect } from 'drizzle-orm/pg-core';
import { eq, type SQL } from 'drizzle-orm';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  defineTestUser,
  defineTestUserInsert,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  ACCOUNT_DEDUPLICATION_MAX_CACHED_GROUPS,
  invalidateAccountDeduplicationCache,
} from '@/lib/admin/account-deduplication';
import { GET, MAX_ACCOUNTS_PER_GROUP, type AccountDeduplicationResponse } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

const groups = [
  { email: 'a@example.com', reasons: ['test', 'test'] },
  { email: 'b@example.com', reasons: ['test', null] },
  { email: 'c@example.com', reasons: [null, null] },
];

async function getResponse(params: Record<string, string>) {
  return GET(
    new NextRequest(
      `http://localhost/admin/api/account-deduplication?${new URLSearchParams(params)}`
    )
  );
}

async function getPage(params: Record<string, string>) {
  const response = await getResponse(params);
  expect(response.status).toBe(200);
  return (await response.json()) as AccountDeduplicationResponse;
}

function queryTexts(spy: jest.SpiedFunction<typeof readDb.execute>): string[] {
  return spy.mock.calls.map(call => new PgDialect().sqlToQuery(call[0] as SQL).sql);
}

function overflowSummaryRows() {
  return Array.from({ length: ACCOUNT_DEDUPLICATION_MAX_CACHED_GROUPS + 1 }, () => ({
    normalized_email: 'overflow@example.com',
    account_count: 2,
    has_unblocked: true,
  }));
}

beforeEach(async () => {
  invalidateAccountDeduplicationCache();
  jest.mocked(getUserFromAuth).mockResolvedValue({
    user: defineTestUser({ is_admin: true }),
    authFailedResponse: null,
  });
  await db
    .insert(kilocode_users)
    .values(
      groups.flatMap(group =>
        group.reasons.map(blocked_reason =>
          defineTestUserInsert({ normalized_email: group.email, blocked_reason })
        )
      )
    );
});

afterEach(async () => {
  invalidateAccountDeduplicationCache();
  jest.restoreAllMocks();
  await cleanupDbForTest();
});

describe('admin account review results', () => {
  it('applies the selected group criteria to results and totals', async () => {
    const result = await getPage({ hideAllBlocked: 'true' });
    expect(result.groups.map(group => group.normalized_email)).toEqual([
      'b@example.com',
      'c@example.com',
    ]);
    expect(result.pagination).toEqual({ page: 1, limit: 20, total: 2, totalPages: 1 });
    expect(result.groups[0].users.map(user => user.blocked_reason).sort()).toEqual([null, 'test']);
    expect(result.groups[1].users.map(user => user.blocked_reason)).toEqual([null, null]);
  });

  it('treats blocked_at-only accounts as blocked in filtering and response', async () => {
    const blockedAt = '2025-01-01T00:00:00.000Z';
    await db
      .insert(kilocode_users)
      .values([
        defineTestUserInsert({ normalized_email: 'd@example.com', blocked_at: blockedAt }),
        defineTestUserInsert({ normalized_email: 'd@example.com', blocked_at: blockedAt }),
        defineTestUserInsert({ normalized_email: 'e@example.com', blocked_at: blockedAt }),
        defineTestUserInsert({ normalized_email: 'e@example.com', blocked_at: null }),
      ]);

    const result = await getPage({ hideAllBlocked: 'true' });

    expect(result.groups.map(group => group.normalized_email)).toEqual([
      'b@example.com',
      'c@example.com',
      'e@example.com',
    ]);
    const eGroup = result.groups.find(group => group.normalized_email === 'e@example.com');
    expect(eGroup?.users.map(user => user.blocked_at).sort()).toEqual([blockedAt, null].sort());
  });

  it('returns the complete default result set', async () => {
    const result = await getPage({});
    expect(result.groups.map(group => group.normalized_email)).toEqual(
      groups.map(group => group.email)
    );
    expect(result.pagination).toEqual({ page: 1, limit: 20, total: 3, totalPages: 1 });
  });

  it('paginates the selected result set', async () => {
    const first = await getPage({ hideAllBlocked: 'true', limit: '1' });
    const second = await getPage({ hideAllBlocked: 'true', limit: '1', page: '2' });
    expect(first.groups.map(group => group.normalized_email)).toEqual(['b@example.com']);
    expect(second.groups.map(group => group.normalized_email)).toEqual(['c@example.com']);
    expect(first.pagination).toEqual({ page: 1, limit: 1, total: 2, totalPages: 2 });
    expect(second.pagination).toEqual({ page: 2, limit: 1, total: 2, totalPages: 2 });
  });

  it('lists a bounded slice of a large group and reports its full size', async () => {
    const largeEmail = 'large@example.com';
    const largeGroupSize = MAX_ACCOUNTS_PER_GROUP + 5;
    await db
      .insert(kilocode_users)
      .values(
        Array.from({ length: largeGroupSize }, () =>
          defineTestUserInsert({ normalized_email: largeEmail })
        )
      );

    const result = await getPage({});

    expect(result.pagination.total).toBe(4);
    const largeGroup = result.groups.find(group => group.normalized_email === largeEmail);
    expect(largeGroup?.users).toHaveLength(MAX_ACCOUNTS_PER_GROUP);
    expect(largeGroup?.account_count).toBe(largeGroupSize);
    const aGroup = result.groups.find(group => group.normalized_email === 'a@example.com');
    expect(aGroup?.users).toHaveLength(2);
    expect(aGroup?.account_count).toBe(2);
  });

  it('reads the accounts of a large group in creation order', async () => {
    const largeEmail = 'ordered@example.com';
    const oldestFirst = Array.from({ length: MAX_ACCOUNTS_PER_GROUP + 1 }, (_, i) =>
      new Date(Date.UTC(2024, 0, 1, 0, 0, i)).toISOString()
    );
    await db.insert(kilocode_users).values(
      oldestFirst
        .slice()
        .reverse()
        .map(created_at => defineTestUserInsert({ normalized_email: largeEmail, created_at }))
    );

    const result = await getPage({});
    const largeGroup = result.groups.find(group => group.normalized_email === largeEmail);
    const expected = oldestFirst.slice(0, MAX_ACCOUNTS_PER_GROUP);
    expect(largeGroup?.users.map(user => new Date(user.created_at).getTime())).toEqual(
      expected.map(createdAt => new Date(createdAt).getTime())
    );
  });

  it('keeps exact pagination totals on out-of-range pages and empty results', async () => {
    const outOfRange = await getPage({ limit: '1', page: '10' });
    expect(outOfRange.groups).toEqual([]);
    expect(outOfRange.pagination).toEqual({ page: 10, limit: 1, total: 3, totalPages: 3 });

    const empty = await getPage({ minAccounts: '100', page: '2', limit: '5' });
    expect(empty.groups).toEqual([]);
    expect(empty.pagination).toEqual({ page: 2, limit: 5, total: 0, totalPages: 1 });
  });

  it('loads the summary once and fetches a bounded account slice', async () => {
    const executeSpy = jest.spyOn(readDb, 'execute');
    const selectSpy = jest.spyOn(readDb, 'select');

    const result = await getPage({ limit: '1' });

    expect(result.groups).toHaveLength(1);
    expect(result.pagination).toEqual({ page: 1, limit: 1, total: 3, totalPages: 3 });
    expect(executeSpy).toHaveBeenCalledTimes(2);
    expect(selectSpy).not.toHaveBeenCalled();

    const texts = queryTexts(executeSpy);
    const summaryQuery = texts.find(text => /has_unblocked/i.test(text));
    const pageQuery = texts.find(text => !/has_unblocked/i.test(text));
    expect(summaryQuery).toBeDefined();
    expect(summaryQuery?.match(/GROUP BY/gi)).toHaveLength(1);
    expect(summaryQuery).toContain('ORDER BY');
    expect(summaryQuery).toMatch(/LIMIT \$\d+/);
    expect(pageQuery).toBeDefined();
    expect(pageQuery).not.toMatch(/GROUP BY/i);
    expect(pageQuery).toContain('CROSS JOIN LATERAL');
    expect(pageQuery).toMatch(/LIMIT \$\d+/);
    expect(pageQuery).not.toMatch(/\brow_number\s*\(/i);
    expect(pageQuery).not.toMatch(/count\s*\(\s*\*\s*\)\s*OVER/i);
  });

  it('reuses the cached ordered summary across pages and filters without regrouping', async () => {
    const executeSpy = jest.spyOn(readDb, 'execute');

    await getPage({ limit: '1', page: '1' });
    await getPage({ limit: '1', page: '2' });
    await getPage({ limit: '2', hideAllBlocked: 'true' });
    await getPage({ minAccounts: '3' });
    await getPage({ minAccounts: '100' });
    await getPage({ limit: '1', page: '10' });

    const texts = queryTexts(executeSpy);
    expect(texts.filter(text => /GROUP BY/i.test(text))).toHaveLength(1);
    expect(texts).toHaveLength(4);
    for (const text of texts.slice(1)) {
      expect(text).toContain('CROSS JOIN LATERAL');
      expect(text).not.toMatch(/GROUP BY/i);
    }
  });

  it('serves warm empty and out-of-range pages without querying the database', async () => {
    await getPage({});
    const executeSpy = jest.spyOn(readDb, 'execute');

    const empty = await getPage({ minAccounts: '100', page: '2', limit: '5' });
    expect(empty.groups).toEqual([]);
    expect(empty.pagination).toEqual({ page: 2, limit: 5, total: 0, totalPages: 1 });

    const outOfRange = await getPage({ limit: '1', page: '10' });
    expect(outOfRange.groups).toEqual([]);
    expect(outOfRange.pagination).toEqual({ page: 10, limit: 1, total: 3, totalPages: 3 });
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('refreshes the cached summary after explicit invalidation', async () => {
    const first = await getPage({ hideAllBlocked: 'true' });
    expect(first.groups.map(group => group.normalized_email)).toEqual([
      'b@example.com',
      'c@example.com',
    ]);

    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'test', blocked_at: new Date().toISOString() })
      .where(eq(kilocode_users.normalized_email, 'c@example.com'));
    invalidateAccountDeduplicationCache();

    const refreshed = await getPage({ hideAllBlocked: 'true' });
    expect(refreshed.groups.map(group => group.normalized_email)).toEqual(['b@example.com']);
    expect(refreshed.pagination).toEqual({ page: 1, limit: 20, total: 1, totalPages: 1 });
  });

  it('falls back to the bounded grouped query when the summary overflows', async () => {
    const executeSpy = jest.spyOn(readDb, 'execute');
    executeSpy.mockResolvedValueOnce({ rows: overflowSummaryRows() } as never);

    const first = await getPage({});
    expect(first.groups.map(group => group.normalized_email)).toEqual([
      'a@example.com',
      'b@example.com',
      'c@example.com',
    ]);
    expect(first.pagination).toEqual({ page: 1, limit: 20, total: 3, totalPages: 1 });

    const second = await getPage({});
    expect(second.groups.map(group => group.normalized_email)).toEqual([
      'a@example.com',
      'b@example.com',
      'c@example.com',
    ]);

    const texts = queryTexts(executeSpy);
    expect(texts).toHaveLength(3);
    expect(texts[0]).toMatch(/has_unblocked/i);
    expect(texts[0]).toMatch(/LIMIT \$\d+/);
    expect(texts[1]).toContain('duplicate_groups AS MATERIALIZED');
    expect(texts[1]).toContain('LEFT JOIN LATERAL');
    expect(texts[2]).toContain('duplicate_groups AS MATERIALIZED');
    expect(texts[2]).toContain('LEFT JOIN LATERAL');
    expect(texts.filter(text => /GROUP BY/i.test(text))).toHaveLength(3);
  });

  it('rejects query parameters that are not valid numbers', async () => {
    const invalidParams: Record<string, string>[] = [
      { page: 'abc' },
      { limit: '0' },
      { minAccounts: '1' },
      { minAccounts: 'x' },
    ];
    for (const params of invalidParams) {
      const response = await getResponse(params);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Invalid query parameters' });
    }
  });
});
