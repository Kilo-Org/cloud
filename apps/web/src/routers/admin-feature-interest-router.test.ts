import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as TRPCServer from '@trpc/server';
import type { PostHogQueryResponse } from '@/lib/posthog-query';
import type * as AdminFeatureInterestRouterModule from './admin-feature-interest-router';

const mockPosthogQuery = jest.fn<(name: string, query: string) => Promise<PostHogQueryResponse>>();

jest.mock('@/lib/posthog-query', () => ({ posthogQuery: mockPosthogQuery }));

jest.mock('@kilocode/web-shared/lib/trpc/init', () => {
  const { initTRPC } = jest.requireActual<typeof TRPCServer>('@trpc/server');
  const t = initTRPC.create();
  return {
    createTRPCRouter: t.router,
    adminProcedure: t.procedure,
  };
});

// This repo's transform does not hoist `jest.mock` above static imports, so require the
// router under test after the module mocks are registered.
const {
  adminFeatureInterestRouter,
  FEATURE_INTEREST_CACHE_MAX_ENTRIES,
  FEATURE_INTEREST_CACHE_MAX_WEIGHT,
  FEATURE_INTEREST_CACHE_TTL_MS,
  FEATURE_INTEREST_DETAIL_DEFAULT_LIMIT,
  FEATURE_INTEREST_DETAIL_MAX_LIMIT,
  FEATURE_INTEREST_EVENTS,
  FEATURE_INTEREST_EXPORT_MAX_LIMIT,
  FEATURE_INTEREST_LOOKBACK_DAYS,
  invalidateFeatureInterestCache,
} = jest.requireActual<typeof AdminFeatureInterestRouterModule>('./admin-feature-interest-router');

type FeatureInterestCaller = {
  list: () => Promise<{
    leaderboard: unknown[];
    bySlug: unknown[];
    leaderboardQuery: string;
    bySlugQuery: string;
  }>;
  timeline: (input: { weeks?: number }) => Promise<{ timeline: unknown[]; query: string }>;
  detail: (input: {
    slug: string;
    name?: string | null;
    limit?: number;
    offset?: number;
  }) => Promise<{
    feature: string;
    users: unknown[];
    total_count: number;
    usersQuery: string;
    countQuery: string;
  }>;
  exportDetail: (input: { slug: string; name?: string | null }) => Promise<{
    feature: string;
    users: unknown[];
    total_count: number;
    usersQuery: string;
    countQuery: string;
  }>;
};

const createCaller = (
  adminFeatureInterestRouter as unknown as { createCaller: (ctx: object) => FeatureInterestCaller }
).createCaller;

const ok = (results: unknown[][] = []): PostHogQueryResponse => ({
  status: 'ok',
  body: { results },
});

const errorResult = (): PostHogQueryResponse => ({
  status: 'error',
  statusCode: 500,
  error: { error: 'upstream failure' },
});

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

describe('adminFeatureInterestRouter', () => {
  let caller: FeatureInterestCaller;
  let now: number;

  beforeEach(() => {
    now = 1_800_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    invalidateFeatureInterestCache();
    mockPosthogQuery.mockReset();
    caller = createCaller({});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('bounds every HogQL query with a timestamp lookback predicate', async () => {
    mockPosthogQuery.mockResolvedValue(ok());

    const listResult = await caller.list();
    const timelineResult = await caller.timeline({ weeks: 8 });
    const detailResult = await caller.detail({ slug: 'feature-one', name: 'Feature One' });

    const queries = mockPosthogQuery.mock.calls.map(([name, query]) => ({ name, query }));
    for (const { query } of queries) {
      expect(query).toContain('timestamp >= now() - INTERVAL');
    }

    const lookback = `INTERVAL ${FEATURE_INTEREST_LOOKBACK_DAYS} DAY`;
    expect(listResult.leaderboardQuery).toContain(lookback);
    expect(listResult.bySlugQuery).toContain(lookback);
    expect(detailResult.usersQuery).toContain(lookback);
    expect(detailResult.countQuery).toContain(lookback);
    expect(timelineResult.query).toContain('INTERVAL 8 WEEK');
    expect(listResult).toEqual(expect.objectContaining({ leaderboard: [], bySlug: [] }));
    expect(detailResult).toEqual(
      expect.objectContaining({ feature: 'Feature One', users: [], total_count: 0 })
    );
  });

  it('filters all HogQL queries with an explicit event allowlist instead of LIKE', async () => {
    mockPosthogQuery.mockResolvedValue(ok());

    const listResult = await caller.list();
    const timelineResult = await caller.timeline({ weeks: 8 });
    const detailResult = await caller.detail({ slug: 'feature-one', name: 'Feature One' });
    const exportResult = await caller.exportDetail({ slug: 'feature-one', name: 'Feature One' });

    const queries = [
      listResult.leaderboardQuery,
      listResult.bySlugQuery,
      timelineResult.query,
      detailResult.usersQuery,
      detailResult.countQuery,
      exportResult.usersQuery,
      exportResult.countQuery,
    ];

    expect(FEATURE_INTEREST_EVENTS.length).toBeGreaterThan(0);
    for (const query of queries) {
      expect(query).toContain('event IN (');
      expect(query).not.toMatch(/event\s+LIKE/i);
      for (const event of FEATURE_INTEREST_EVENTS) {
        expect(query).toContain(`'${event}'`);
      }
    }
  });

  it('bounds detail pagination defaults and maximum limit', async () => {
    mockPosthogQuery.mockResolvedValue(ok());

    expect(FEATURE_INTEREST_DETAIL_DEFAULT_LIMIT).toBe(100);
    expect(FEATURE_INTEREST_DETAIL_MAX_LIMIT).toBe(1000);

    const defaultResult = await caller.detail({ slug: 'feature-one' });
    expect(defaultResult.usersQuery).toContain('LIMIT 100');
    expect(defaultResult.usersQuery).toContain('OFFSET 0');

    const pagedResult = await caller.detail({ slug: 'feature-one', limit: 25, offset: 50 });
    expect(pagedResult.usersQuery).toContain('LIMIT 25');
    expect(pagedResult.usersQuery).toContain('OFFSET 50');

    await expect(
      caller.detail({ slug: 'feature-one', limit: FEATURE_INTEREST_DETAIL_MAX_LIMIT + 1 })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(caller.detail({ slug: 'feature-one', limit: 1.5 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(caller.detail({ slug: 'feature-one', offset: -1 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });

    const maxResult = await caller.detail({
      slug: 'feature-one',
      limit: FEATURE_INTEREST_DETAIL_MAX_LIMIT,
    });
    expect(maxResult.usersQuery).toContain(`LIMIT ${FEATURE_INTEREST_DETAIL_MAX_LIMIT}`);
  });

  it('aggregates detail rows per email with a deterministic pagination order', async () => {
    mockPosthogQuery.mockImplementation((name: string) =>
      Promise.resolve(
        name === 'feature_interest_count'
          ? ok([[2]])
          : ok([
              ['b@example.test', 'B', null, null, '2026-01-02T00:00:00Z'],
              ['a@example.test', 'A', null, null, '2026-01-02T00:00:00Z'],
            ])
      )
    );

    const result = await caller.detail({
      slug: 'feature-one',
      name: 'Feature One',
      limit: 50,
      offset: 100,
    });

    expect(result.users).toHaveLength(2);
    expect(result.total_count).toBe(2);
    for (const query of [result.usersQuery, result.countQuery]) {
      expect(query).toContain('properties.email IS NOT NULL');
    }
    expect(result.usersQuery).toContain('GROUP BY properties.email');
    expect(result.usersQuery).toContain('argMax(properties.name, timestamp) as name');
    expect(result.usersQuery).toContain('argMax(properties.company, timestamp) as company');
    expect(result.usersQuery).toContain('argMax(properties.role, timestamp) as role');
    expect(result.usersQuery).toContain('max(timestamp) as signed_up_at');
    expect(result.usersQuery).toContain('ORDER BY signed_up_at DESC, email ASC');
    expect(result.usersQuery).toContain('LIMIT 50');
    expect(result.usersQuery).toContain('OFFSET 100');
  });

  it('exports all matching unique signups through a separate query', async () => {
    mockPosthogQuery.mockResolvedValue(ok());

    const result = await caller.exportDetail({ slug: 'feature-one', name: 'Feature One' });

    expect(result.usersQuery).toContain('GROUP BY properties.email');
    expect(result.usersQuery).toContain('ORDER BY signed_up_at DESC, email ASC');
    expect(result.usersQuery).toContain(`LIMIT ${FEATURE_INTEREST_EXPORT_MAX_LIMIT}`);
    expect(result.usersQuery).toContain('OFFSET 0');
    expect(result.countQuery).toContain('count(DISTINCT properties.email)');
  });

  it('caches export results and clears them on explicit invalidation', async () => {
    mockPosthogQuery.mockResolvedValue(ok());

    await caller.exportDetail({ slug: 'export-feature' });
    await caller.exportDetail({ slug: 'export-feature' });
    expect(mockPosthogQuery).toHaveBeenCalledTimes(2);

    invalidateFeatureInterestCache();
    await caller.exportDetail({ slug: 'export-feature' });
    expect(mockPosthogQuery).toHaveBeenCalledTimes(4);
  });

  it('serves repeated list, timeline, and detail calls from cache', async () => {
    mockPosthogQuery.mockResolvedValue(ok());

    const firstList = await caller.list();
    const secondList = await caller.list();
    expect(secondList).toEqual(firstList);
    expect(mockPosthogQuery).toHaveBeenCalledTimes(2);

    await caller.timeline({ weeks: 12 });
    await caller.timeline({ weeks: 12 });
    expect(mockPosthogQuery).toHaveBeenCalledTimes(3);

    await caller.detail({ slug: 'cached-feature' });
    await caller.detail({ slug: 'cached-feature' });
    expect(mockPosthogQuery).toHaveBeenCalledTimes(5);

    await caller.detail({ slug: 'different-feature' });
    expect(mockPosthogQuery).toHaveBeenCalledTimes(7);
  });

  it('deduplicates concurrent in-flight queries', async () => {
    let resolveQuery: (value: PostHogQueryResponse) => void = () => {};
    const pending = new Promise<PostHogQueryResponse>(resolve => {
      resolveQuery = resolve;
    });
    mockPosthogQuery.mockReturnValueOnce(pending);

    const first = caller.timeline({ weeks: 4 });
    const second = caller.timeline({ weeks: 4 });
    await settle();
    expect(mockPosthogQuery).toHaveBeenCalledTimes(1);

    resolveQuery(ok([['2026-01-05', 'feature', 3]]));
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toEqual(secondResult);
    expect(firstResult.timeline).toEqual([
      { week_start: '2026-01-05', feature: 'feature', signups: 3 },
    ]);
    expect(mockPosthogQuery).toHaveBeenCalledTimes(1);
  });

  it('expires cached entries after the TTL', async () => {
    mockPosthogQuery.mockResolvedValue(ok());

    await caller.list();
    expect(mockPosthogQuery).toHaveBeenCalledTimes(2);

    now += FEATURE_INTEREST_CACHE_TTL_MS + 1;
    await caller.list();
    expect(mockPosthogQuery).toHaveBeenCalledTimes(4);
  });

  it('evicts the least recently used entry past the max size', async () => {
    mockPosthogQuery.mockResolvedValue(ok());

    for (let i = 0; i < FEATURE_INTEREST_CACHE_MAX_ENTRIES; i += 1) {
      await caller.detail({ slug: `slug-${i}` });
    }
    expect(mockPosthogQuery).toHaveBeenCalledTimes(FEATURE_INTEREST_CACHE_MAX_ENTRIES * 2);

    await caller.detail({ slug: 'slug-extra' });
    expect(mockPosthogQuery).toHaveBeenCalledTimes((FEATURE_INTEREST_CACHE_MAX_ENTRIES + 1) * 2);

    await caller.detail({ slug: 'slug-0' });
    expect(mockPosthogQuery).toHaveBeenCalledTimes((FEATURE_INTEREST_CACHE_MAX_ENTRIES + 2) * 2);

    await caller.detail({ slug: `slug-${FEATURE_INTEREST_CACHE_MAX_ENTRIES - 1}` });
    expect(mockPosthogQuery).toHaveBeenCalledTimes((FEATURE_INTEREST_CACHE_MAX_ENTRIES + 2) * 2);
  });

  it('evicts entries when the total cached payload exceeds the weight cap', async () => {
    const largeName = 'x'.repeat(Math.ceil(FEATURE_INTEREST_CACHE_MAX_WEIGHT * 0.4));
    mockPosthogQuery.mockImplementation((name: string) =>
      Promise.resolve(
        name === 'feature_interest_count'
          ? ok([[1]])
          : ok([['user@example.test', largeName, null, null, '2026-01-01']])
      )
    );

    for (const slug of ['slug-a', 'slug-b', 'slug-c']) {
      await caller.detail({ slug });
    }
    expect(mockPosthogQuery).toHaveBeenCalledTimes(6);

    // Three ~40% entries cannot fit under the weight cap, so loading the oldest
    // evicts it and leaves the two newest entries cached.
    await caller.detail({ slug: 'slug-a' });
    expect(mockPosthogQuery).toHaveBeenCalledTimes(8);

    // Reloading slug-a evicts slug-b (now least recently used), keeping slug-c cached.
    await caller.detail({ slug: 'slug-c' });
    expect(mockPosthogQuery).toHaveBeenCalledTimes(8);

    await caller.detail({ slug: 'slug-b' });
    expect(mockPosthogQuery).toHaveBeenCalledTimes(10);
  });

  it('skips caching oversized entries without evicting existing entries', async () => {
    const oversizedName = 'x'.repeat(FEATURE_INTEREST_CACHE_MAX_WEIGHT);
    mockPosthogQuery.mockImplementation((name: string, query: string) =>
      Promise.resolve(
        name === 'feature_interest_count'
          ? ok([[1]])
          : ok([
              [
                'user@example.test',
                query.includes('oversized') ? oversizedName : 'small',
                null,
                null,
                '2026-01-01',
              ],
            ])
      )
    );

    await caller.detail({ slug: 'small' });
    await caller.detail({ slug: 'small' });
    expect(mockPosthogQuery).toHaveBeenCalledTimes(2);

    await caller.detail({ slug: 'oversized' });
    await caller.detail({ slug: 'oversized' });
    expect(mockPosthogQuery).toHaveBeenCalledTimes(6);

    await caller.detail({ slug: 'small' });
    expect(mockPosthogQuery).toHaveBeenCalledTimes(6);
  });

  it('prunes expired entries before evicting live entries', async () => {
    mockPosthogQuery.mockResolvedValue(ok());

    await caller.detail({ slug: 'expired' });
    now += Math.floor(FEATURE_INTEREST_CACHE_TTL_MS / 2) + 1;
    for (let i = 0; i < FEATURE_INTEREST_CACHE_MAX_ENTRIES - 1; i += 1) {
      await caller.detail({ slug: `live-${i}` });
    }
    expect(mockPosthogQuery).toHaveBeenCalledTimes(FEATURE_INTEREST_CACHE_MAX_ENTRIES * 2);

    // Refresh the older entry so it is most-recently-used while still holding the earlier expiry.
    await caller.detail({ slug: 'expired' });
    now += Math.floor(FEATURE_INTEREST_CACHE_TTL_MS / 2) + 1;

    await caller.detail({ slug: 'new-entry' });
    expect(mockPosthogQuery).toHaveBeenCalledTimes((FEATURE_INTEREST_CACHE_MAX_ENTRIES + 1) * 2);

    await caller.detail({ slug: 'live-0' });
    expect(mockPosthogQuery).toHaveBeenCalledTimes((FEATURE_INTEREST_CACHE_MAX_ENTRIES + 1) * 2);
  });

  it('clears cached results on explicit invalidation', async () => {
    mockPosthogQuery.mockResolvedValue(ok());

    await caller.list();
    await caller.list();
    expect(mockPosthogQuery).toHaveBeenCalledTimes(2);

    invalidateFeatureInterestCache();
    await caller.list();
    expect(mockPosthogQuery).toHaveBeenCalledTimes(4);
  });

  it('does not cache failed queries', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockPosthogQuery.mockResolvedValueOnce(errorResult());

    await expect(caller.timeline({ weeks: 6 })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
    expect(consoleError).toHaveBeenCalled();

    mockPosthogQuery.mockResolvedValueOnce(ok([['2026-01-05', 'feature', 1]]));
    const result = await caller.timeline({ weeks: 6 });
    expect(result.timeline).toEqual([{ week_start: '2026-01-05', feature: 'feature', signups: 1 }]);
    expect(mockPosthogQuery).toHaveBeenCalledTimes(2);
  });

  it('does not let a pre-invalidation response overwrite fresh cache state', async () => {
    let resolveFirst: (value: PostHogQueryResponse) => void = () => {};
    const firstPending = new Promise<PostHogQueryResponse>(resolve => {
      resolveFirst = resolve;
    });
    mockPosthogQuery.mockReturnValueOnce(firstPending);

    const firstCall = caller.timeline({ weeks: 5 });
    await settle();
    expect(mockPosthogQuery).toHaveBeenCalledTimes(1);
    invalidateFeatureInterestCache();

    mockPosthogQuery.mockResolvedValueOnce(ok([['2026-01-05', 'fresh', 9]]));
    const secondResult = await caller.timeline({ weeks: 5 });
    expect(secondResult.timeline).toEqual([
      { week_start: '2026-01-05', feature: 'fresh', signups: 9 },
    ]);

    resolveFirst(ok([['2026-01-05', 'stale', 1]]));
    await firstCall;

    const thirdResult = await caller.timeline({ weeks: 5 });
    expect(thirdResult.timeline).toEqual([
      { week_start: '2026-01-05', feature: 'fresh', signups: 9 },
    ]);
    expect(mockPosthogQuery).toHaveBeenCalledTimes(2);
  });
});
