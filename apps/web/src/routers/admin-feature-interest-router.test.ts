const mockPosthogQuery = jest.fn();

jest.mock('@/lib/posthog-query', () => ({
  posthogQuery: (...args: unknown[]) => mockPosthogQuery(...args),
}));

import type { PostHogQueryResponse } from '@/lib/posthog-query';
import {
  FEATURE_INTEREST_CACHE_MAX_ENTRIES,
  FEATURE_INTEREST_EVENTS,
  escapeHogQLLikePattern,
  escapeHogQLStringLiteral,
  fetchFeatureInterestDetail,
  fetchFeatureInterestList,
  fetchFeatureInterestTimeline,
  invalidateFeatureInterestCache,
} from './admin-feature-interest-router';

const ok = (results: unknown[][]): PostHogQueryResponse => ({
  status: 'ok',
  body: { results },
});

const errorResult = (): PostHogQueryResponse => ({
  status: 'error',
  statusCode: 500,
  error: { error: 'fixture failure' },
});

function defer<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const expectedEventPredicate = `event IN (${FEATURE_INTEREST_EVENTS.map(event => `'${event}'`).join(', ')})`;

beforeEach(() => {
  invalidateFeatureInterestCache();
  mockPosthogQuery.mockReset();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('feature interest query structure', () => {
  it('uses an explicit event allowlist and bounded 90-day window for list queries', async () => {
    mockPosthogQuery.mockImplementation(async (name: string) =>
      ok(name === 'feature_interest_leaderboard' ? [['feature', 2, 3]] : [['slug', 1, 1]])
    );

    const result = await fetchFeatureInterestList();

    expect(mockPosthogQuery).toHaveBeenCalledTimes(2);
    for (const [name, query] of mockPosthogQuery.mock.calls as [string, string][]) {
      expect(name).toMatch(/^feature_interest_/);
      expect(query).toContain(expectedEventPredicate);
      expect(query).toContain('timestamp >= now() - INTERVAL 90 DAY');
      expect(query).not.toMatch(/event\s+LIKE/i);
      expect(query).not.toContain('%early%');
      expect(query).not.toContain('%beta%');
    }
    expect(result.leaderboard).toEqual([
      { feature: 'feature', unique_signups: 2, total_signups: 3 },
    ]);
    expect(result.bySlug).toEqual([{ feature_slug: 'slug', unique_signups: 1, total_signups: 1 }]);
  });

  it('caps list window days at 365', async () => {
    mockPosthogQuery.mockResolvedValue(ok([]));

    await fetchFeatureInterestList(500);

    for (const [, query] of mockPosthogQuery.mock.calls as [string, string][]) {
      expect(query).toContain('timestamp >= now() - INTERVAL 365 DAY');
    }
  });

  it('uses the event allowlist and bounded week window for timeline queries', async () => {
    mockPosthogQuery.mockResolvedValue(ok([['2026-01-05', 'feature', 4]]));

    const result = await fetchFeatureInterestTimeline(12);

    const [, query] = mockPosthogQuery.mock.calls[0] as [string, string];
    expect(query).toContain(expectedEventPredicate);
    expect(query).toContain('timestamp >= now() - INTERVAL 12 WEEK');
    expect(query).not.toMatch(/event\s+LIKE/i);
    expect(result.timeline).toEqual([
      { week_start: '2026-01-05', feature: 'feature', signups: 4 },
    ]);
  });

  it('caps timeline weeks at 52', async () => {
    mockPosthogQuery.mockResolvedValue(ok([]));

    await fetchFeatureInterestTimeline(100);

    const [, query] = mockPosthogQuery.mock.calls[0] as [string, string];
    expect(query).toContain('timestamp >= now() - INTERVAL 52 WEEK');
  });
});

describe('feature interest detail queries', () => {
  it('escapes equality literals and LIKE wildcards separately', async () => {
    mockPosthogQuery.mockImplementation(async (name: string) =>
      name === 'feature_interest_users' ? ok([]) : ok([[0]])
    );

    await fetchFeatureInterestDetail({
      slug: "o'reilly_feature",
      limit: 10,
      offset: 0,
      days: 30,
    });

    const usersCall = (mockPosthogQuery.mock.calls as [string, string][]).find(
      ([name]) => name === 'feature_interest_users'
    );
    const countCall = (mockPosthogQuery.mock.calls as [string, string][]).find(
      ([name]) => name === 'feature_interest_count'
    );
    for (const call of [usersCall, countCall]) {
      expect(call).toBeDefined();
      const [, query] = call!;
      expect(query).toContain(expectedEventPredicate);
      expect(query).toContain('timestamp >= now() - INTERVAL 30 DAY');
      expect(query).toContain("properties.feature_slug = 'o\\'reilly_feature'");
      expect(query).toContain("properties.features LIKE '%o\\'reilly\\_feature%'");
    }
    expect(escapeHogQLStringLiteral("a_b%c'd\\e")).toBe("a_b%c\\'d\\\\e");
    expect(escapeHogQLLikePattern("a_b%c'd\\e")).toBe("a\\_b\\%c\\'d\\\\e");
  });

  it('fetches limit + 1 rows and returns at most limit users with hasMore', async () => {
    mockPosthogQuery.mockImplementation(async (name: string) =>
      name === 'feature_interest_users'
        ? ok([
            ['a@example.com', 'A', 'Co', 'Eng', '2026-01-03T00:00:00Z'],
            ['b@example.com', 'B', null, null, '2026-01-02T00:00:00Z'],
            ['c@example.com', 'C', null, null, '2026-01-01T00:00:00Z'],
          ])
        : ok([[3]])
    );

    const result = await fetchFeatureInterestDetail({
      slug: 'feature_slug',
      limit: 2,
      offset: 4,
      days: 90,
    });

    const [, usersQuery] = (mockPosthogQuery.mock.calls as [string, string][]).find(
      ([name]) => name === 'feature_interest_users'
    )!;
    expect(usersQuery).toContain('LIMIT 3');
    expect(usersQuery).toContain('OFFSET 4');
    expect(result.users).toHaveLength(2);
    expect(result.hasMore).toBe(true);
    expect(result.total_count).toBe(3);
    expect(result.feature).toBe('feature_slug');
  });

  it('reports hasMore false when no extra row is returned', async () => {
    mockPosthogQuery.mockImplementation(async (name: string) =>
      name === 'feature_interest_users'
        ? ok([['a@example.com', 'A', null, null, '2026-01-01T00:00:00Z']])
        : ok([[1]])
    );

    const result = await fetchFeatureInterestDetail({ slug: 'feature', limit: 1, offset: 0 });

    expect(result.users).toHaveLength(1);
    expect(result.hasMore).toBe(false);
  });
});

describe('feature interest response cache', () => {
  it('caches responses per query input', async () => {
    mockPosthogQuery.mockResolvedValue(ok([['2026-01-05', 'feature', 1]]));

    await fetchFeatureInterestTimeline(12);
    await fetchFeatureInterestTimeline(12);
    expect(mockPosthogQuery).toHaveBeenCalledTimes(1);

    await fetchFeatureInterestTimeline(4);
    expect(mockPosthogQuery).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent in-flight requests', async () => {
    const pending = defer<PostHogQueryResponse>();
    mockPosthogQuery.mockReturnValue(pending.promise);

    const first = fetchFeatureInterestTimeline(8);
    const second = fetchFeatureInterestTimeline(8);
    expect(mockPosthogQuery).toHaveBeenCalledTimes(1);

    pending.resolve(ok([['2026-01-05', 'feature', 1]]));
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(a.timeline).toHaveLength(1);
  });

  it('does not cache errors', async () => {
    mockPosthogQuery
      .mockResolvedValueOnce(errorResult())
      .mockResolvedValueOnce(ok([['2026-01-05', 'feature', 7]]));

    await expect(fetchFeatureInterestTimeline(6)).rejects.toThrow(
      'Failed to fetch feature interest timeline'
    );
    await expect(fetchFeatureInterestTimeline(6)).resolves.toMatchObject({
      timeline: [{ week_start: '2026-01-05', feature: 'feature', signups: 7 }],
    });
    expect(mockPosthogQuery).toHaveBeenCalledTimes(2);
  });

  it('expires entries after the TTL', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    mockPosthogQuery.mockResolvedValue(ok([]));

    await fetchFeatureInterestTimeline(12);
    await fetchFeatureInterestTimeline(12);
    expect(mockPosthogQuery).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_000_000 + 5 * 60 * 1000);
    await fetchFeatureInterestTimeline(12);
    expect(mockPosthogQuery).toHaveBeenCalledTimes(2);
  });

  it('evicts oldest entries at the max entry cap', async () => {
    mockPosthogQuery.mockResolvedValue(ok([]));

    for (let i = 0; i <= FEATURE_INTEREST_CACHE_MAX_ENTRIES; i += 1) {
      await fetchFeatureInterestDetail({ slug: `slug-${i}`, limit: 1 });
    }
    expect(mockPosthogQuery).toHaveBeenCalledTimes((FEATURE_INTEREST_CACHE_MAX_ENTRIES + 1) * 2);

    await fetchFeatureInterestDetail({
      slug: `slug-${FEATURE_INTEREST_CACHE_MAX_ENTRIES}`,
      limit: 1,
    });
    expect(mockPosthogQuery).toHaveBeenCalledTimes((FEATURE_INTEREST_CACHE_MAX_ENTRIES + 1) * 2);

    await fetchFeatureInterestDetail({ slug: 'slug-0', limit: 1 });
    expect(mockPosthogQuery).toHaveBeenCalledTimes(
      (FEATURE_INTEREST_CACHE_MAX_ENTRIES + 1) * 2 + 2
    );
  });

  it('clears cached responses and fences pre-invalidation in-flight work', async () => {
    mockPosthogQuery.mockResolvedValue(ok([['2026-01-05', 'old', 1]]));
    await fetchFeatureInterestTimeline(9);

    const stale = defer<PostHogQueryResponse>();
    const fresh = defer<PostHogQueryResponse>();
    mockPosthogQuery
      .mockReset()
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise);

    const staleRequest = fetchFeatureInterestTimeline(10);
    expect(mockPosthogQuery).toHaveBeenCalledTimes(1);

    invalidateFeatureInterestCache();
    const freshRequest = fetchFeatureInterestTimeline(10);
    expect(mockPosthogQuery).toHaveBeenCalledTimes(2);

    stale.resolve(ok([['2026-01-05', 'stale', 1]]));
    await expect(staleRequest).resolves.toMatchObject({
      timeline: [{ feature: 'stale' }],
    });

    fresh.resolve(ok([['2026-01-05', 'fresh', 1]]));
    await expect(freshRequest).resolves.toMatchObject({
      timeline: [{ feature: 'fresh' }],
    });

    const cached = await fetchFeatureInterestTimeline(10);
    expect(cached.timeline).toEqual([{ week_start: '2026-01-05', feature: 'fresh', signups: 1 }]);
    expect(mockPosthogQuery).toHaveBeenCalledTimes(2);
  });
});
