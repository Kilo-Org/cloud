import { NextRequest } from 'next/server';
import { admin_action_audit_logs, slack_bot_requests, type User } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  slackBotStatsResponseSchema,
  type SlackBotStatsResponse,
} from '@/lib/admin/slack-bot-stats';
import {
  getCachedSlackBotStats,
  invalidateSlackBotStatsCache,
  SLACK_BOT_STATS_CACHE_MAX_ENTRIES,
  SLACK_BOT_STATS_CACHE_TTL_MS,
} from '@/lib/admin/slack-bot-stats-cache';
import { GET } from './route';

const mockRedisGet = jest.fn();
const mockRedisSet = jest.fn();

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: async () => ({ get: mockRedisGet, set: mockRedisSet }),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function baseRow(overrides: Partial<typeof slack_bot_requests.$inferInsert> = {}) {
  return {
    slack_team_id: 'T1',
    slack_channel_id: 'C1',
    slack_user_id: 'U1',
    event_type: 'message' as const,
    user_message: 'hello',
    status: 'success' as const,
    ...overrides,
  };
}

function request(
  query: string,
  headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' }
): NextRequest {
  return new NextRequest(`${APP_URL}/admin/api/slack-bot/stats?${query}`, { headers });
}

function emptyStats(): SlackBotStatsResponse {
  return {
    overview: {
      totalRequests: 0,
      successfulRequests: 0,
      failedRequests: 0,
      successRate: 0,
      avgResponseTimeMs: 0,
      uniqueTeams: 0,
      uniqueUsers: 0,
      cloudAgentSessions: 0,
      requestsLast24h: 0,
      requestsLast7d: 0,
      weeklyActiveUsers: 0,
    },
    dailyStats: [],
    usageByOrg: [],
    usageByUser: [],
    recentRequests: [],
    errorSummary: [],
  };
}

describe('GET /admin/api/slack-bot/stats', () => {
  let viewer: User;
  let windows: Map<string, string>;

  beforeEach(async () => {
    await cleanupDbForTest();
    jest.clearAllMocks();
    invalidateSlackBotStatsCache();
    mockRedisGet.mockReset();
    mockRedisSet.mockReset();
    windows = new Map();
    mockRedisGet.mockImplementation(async (key: string) => windows.get(key) ?? null);
    mockRedisSet.mockImplementation(async (key: string, value: string) => {
      windows.set(key, value);
      return 'OK';
    });
    viewer = await insertTestUser({ is_admin: true, can_view_sessions: true });
    mockedGetUserFromAuth.mockResolvedValue({
      user: viewer,
      authFailedResponse: null,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('refuses cross-origin requests before authentication or auditing', async () => {
    const response = await GET(request('days=30&limit=10', { 'sec-fetch-site': 'cross-site' }));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Cross-origin request refused' });
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    const auditRows = await db.select().from(admin_action_audit_logs);
    expect(auditRows).toEqual([]);
  });

  it('requires session viewing access before reading stats or recording an audit entry', async () => {
    await db.insert(slack_bot_requests).values([baseRow({ user_message: 'customer prompt' })]);
    const adminWithoutView = await insertTestUser({ is_admin: true });
    mockedGetUserFromAuth.mockResolvedValue({
      user: adminWithoutView,
      authFailedResponse: null,
    });
    const selectSpy = jest.spyOn(readDb, 'select');

    const response = await GET(request('days=30&limit=10'));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Session viewing access required' });
    expect(selectSpy).not.toHaveBeenCalled();
    const auditRows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, adminWithoutView.id));
    expect(auditRows).toEqual([]);
  });

  it('records an audit entry for authorized access without customer prompt or error text', async () => {
    await db.insert(slack_bot_requests).values([
      baseRow({
        user_message_truncated: 'private customer prompt',
        status: 'error',
        error_message: 'private failure detail',
      }),
    ]);

    const response = await GET(request('days=30&limit=10'));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.recentRequests[0].userMessageTruncated).toBe('private customer prompt');
    const auditRows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, viewer.id));
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      action: 'slack_bot.stats.view',
      target_type: null,
      target_id: null,
      metadata: { days: 30, limit: 10 },
    });
    const stored = JSON.stringify({
      message: auditRows[0].message,
      metadata: auditRows[0].metadata,
    });
    expect(stored).not.toContain('private customer prompt');
    expect(stored).not.toContain('private failure detail');
    expect(stored).not.toContain(viewer.google_user_email);
  });

  it('coalesces repeated polls of the same stats window', async () => {
    const first = await GET(request('days=30&limit=10'));
    const second = await GET(request('days=30&limit=10'));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const auditRows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, viewer.id));
    expect(auditRows).toHaveLength(1);
    expect(mockRedisGet).toHaveBeenCalledTimes(2);
    expect(mockRedisSet).toHaveBeenCalledTimes(1);
    expect(mockRedisGet).toHaveBeenCalledWith(
      `admin:slack-bot-stats-view-audit:v1:${viewer.id}:30:10`
    );
    expect(mockRedisSet).toHaveBeenCalledWith(
      `admin:slack-bot-stats-view-audit:v1:${viewer.id}:30:10`,
      '1',
      { px: 300_000 }
    );
  });

  it('records another audit entry when the stats window changes', async () => {
    await GET(request('days=30&limit=10'));
    await GET(request('days=7&limit=10'));

    const auditRows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, viewer.id));
    expect(auditRows).toHaveLength(2);
    expect(auditRows.map(row => row.metadata)).toEqual(
      expect.arrayContaining([
        { days: 30, limit: 10 },
        { days: 7, limit: 10 },
      ])
    );
  });

  it('records an audit entry when the coalescing store is unavailable', async () => {
    mockRedisGet.mockRejectedValueOnce(new Error('store unavailable'));
    mockRedisSet.mockRejectedValueOnce(new Error('store unavailable'));

    const response = await GET(request('days=30&limit=10'));

    expect(response.status).toBe(200);
    const auditRows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, viewer.id));
    expect(auditRows).toHaveLength(1);
  });

  it('scopes stats to the requested window and reads from the replica', async () => {
    await db.insert(slack_bot_requests).values([
      baseRow({
        slack_user_id: 'U-old',
        created_at: daysAgo(40),
        status: 'error',
        error_message: 'old',
      }),
      baseRow({ slack_user_id: 'U-recent', created_at: daysAgo(0.01) }),
      baseRow({
        slack_user_id: 'U-recent',
        created_at: daysAgo(0.02),
        status: 'error',
        error_message: 'recent',
      }),
    ]);
    const selectSpy = jest.spyOn(readDb, 'select');

    const response = await GET(request('days=not-a-number&limit=not-a-number'));

    expect(response.status).toBe(200);
    const body = slackBotStatsResponseSchema.parse(await response.json());
    expect(body.overview.totalRequests).toBe(2);
    expect(body.overview.failedRequests).toBe(1);
    expect(body.overview.requestsLast7d).toBe(2);
    expect(body.overview.weeklyActiveUsers).toBe(1);
    expect(body.usageByUser).toHaveLength(1);
    expect(body.usageByUser[0]).toMatchObject({ slackUserId: 'U-recent', totalRequests: 2 });
    expect(body.errorSummary).toHaveLength(1);
    expect(body.errorSummary[0]).toMatchObject({ errorMessage: 'recent', count: 1 });
    expect(
      body.dailyStats.reduce(
        (sum: number, day: { totalRequests: number }) => sum + day.totalRequests,
        0
      )
    ).toBe(2);
    expect(selectSpy).toHaveBeenCalledTimes(7);
  });

  it('clamps non-positive days and limit to one', async () => {
    await db
      .insert(slack_bot_requests)
      .values([
        baseRow({ slack_user_id: 'U-two-days', created_at: daysAgo(2) }),
        baseRow({ slack_user_id: 'U-recent', created_at: daysAgo(0.01) }),
        baseRow({ slack_user_id: 'U-recent', created_at: daysAgo(0.02) }),
      ]);

    const response = await GET(request('days=0&limit=0'));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.overview.totalRequests).toBe(2);
    expect(body.recentRequests).toHaveLength(1);
  });

  it('clamps days above the maximum to 365', async () => {
    await db
      .insert(slack_bot_requests)
      .values([
        baseRow({ slack_user_id: 'U-old', created_at: daysAgo(400) }),
        baseRow({ slack_user_id: 'U-recent', created_at: daysAgo(0.01) }),
      ]);

    const response = await GET(request('days=999999'));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.overview.totalRequests).toBe(1);
  });

  it('serves repeated requests for the same clamped window from cache', async () => {
    await db.insert(slack_bot_requests).values([baseRow({ created_at: daysAgo(0.01) })]);
    const selectSpy = jest.spyOn(readDb, 'select');

    const first = await GET(request('days=30&limit=10'));
    const second = await GET(request('days=30&limit=10'));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await first.json()).toEqual(await second.json());
    expect(selectSpy).toHaveBeenCalledTimes(7);
  });

  it('shares one in-flight aggregation across concurrent requests', async () => {
    await db.insert(slack_bot_requests).values([baseRow({ created_at: daysAgo(0.01) })]);
    const selectSpy = jest.spyOn(readDb, 'select');

    const [first, second] = await Promise.all([
      GET(request('days=30&limit=10')),
      GET(request('days=30&limit=10')),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(selectSpy).toHaveBeenCalledTimes(7);
  });

  it('keeps separate cache entries for different windows', async () => {
    await db.insert(slack_bot_requests).values([baseRow({ created_at: daysAgo(0.01) })]);
    const selectSpy = jest.spyOn(readDb, 'select');

    await GET(request('days=30&limit=10'));
    await GET(request('days=7&limit=10'));

    expect(selectSpy).toHaveBeenCalledTimes(14);
  });

  it('reads fresh data after explicit cache invalidation', async () => {
    await db.insert(slack_bot_requests).values([baseRow({ created_at: daysAgo(0.01) })]);
    const selectSpy = jest.spyOn(readDb, 'select');

    await GET(request('days=30&limit=10'));
    invalidateSlackBotStatsCache();
    await GET(request('days=30&limit=10'));

    expect(selectSpy).toHaveBeenCalledTimes(14);
  });
});

describe('slack bot stats cache', () => {
  beforeEach(() => {
    invalidateSlackBotStatsCache();
  });

  it('coalesces concurrent loads for the same key', async () => {
    let resolveLoader: ((value: SlackBotStatsResponse) => void) | undefined;
    const loader = jest.fn(
      () =>
        new Promise<SlackBotStatsResponse>(resolve => {
          resolveLoader = resolve;
        })
    );

    const first = getCachedSlackBotStats(30, 10, loader);
    const second = getCachedSlackBotStats(30, 10, loader);
    resolveLoader?.(emptyStats());

    expect(await first).toEqual(await second);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('does not cache rejected loads and retries on the next call', async () => {
    const loader = jest
      .fn<Promise<SlackBotStatsResponse>, []>()
      .mockRejectedValueOnce(new Error('replica unavailable'))
      .mockResolvedValueOnce(emptyStats());

    await expect(getCachedSlackBotStats(30, 10, loader)).rejects.toThrow('replica unavailable');
    await expect(getCachedSlackBotStats(30, 10, loader)).resolves.toEqual(emptyStats());
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('prevents an in-flight load started before invalidation from repopulating the cache', async () => {
    let resolveStale: ((value: SlackBotStatsResponse) => void) | undefined;
    const stats = emptyStats();
    stats.overview.totalRequests = 7;
    const staleLoader = jest.fn(
      () =>
        new Promise<SlackBotStatsResponse>(resolve => {
          resolveStale = resolve;
        })
    );
    const freshLoader = jest.fn().mockResolvedValue(stats);

    const stale = getCachedSlackBotStats(30, 10, staleLoader);
    invalidateSlackBotStatsCache();
    expect(await getCachedSlackBotStats(30, 10, freshLoader)).toEqual(stats);
    resolveStale?.(emptyStats());
    await stale;

    expect(await getCachedSlackBotStats(30, 10, freshLoader)).toEqual(stats);
    expect(freshLoader).toHaveBeenCalledTimes(1);
  });

  it('bounds entries and evicts the least recently used key', async () => {
    const loader = jest.fn(async () => emptyStats());

    await getCachedSlackBotStats(1, 1, loader);
    for (let index = 0; index < SLACK_BOT_STATS_CACHE_MAX_ENTRIES; index += 1) {
      await getCachedSlackBotStats(1, index + 2, loader);
    }

    expect(loader).toHaveBeenCalledTimes(SLACK_BOT_STATS_CACHE_MAX_ENTRIES + 1);

    await getCachedSlackBotStats(1, 1, loader);
    expect(loader).toHaveBeenCalledTimes(SLACK_BOT_STATS_CACHE_MAX_ENTRIES + 2);

    await getCachedSlackBotStats(1, SLACK_BOT_STATS_CACHE_MAX_ENTRIES + 1, loader);
    expect(loader).toHaveBeenCalledTimes(SLACK_BOT_STATS_CACHE_MAX_ENTRIES + 2);
  });

  it('keeps a recently accessed key across eviction, including the last-entry fast path', async () => {
    const loader = jest.fn(async () => emptyStats());

    for (let index = 0; index < SLACK_BOT_STATS_CACHE_MAX_ENTRIES; index += 1) {
      await getCachedSlackBotStats(1, index + 1, loader);
    }
    expect(loader).toHaveBeenCalledTimes(SLACK_BOT_STATS_CACHE_MAX_ENTRIES);

    // Re-hit the oldest key through the map lookup path and then the
    // last-entry fast path so it becomes most recently used.
    await getCachedSlackBotStats(1, 1, loader);
    await getCachedSlackBotStats(1, 1, loader);
    await getCachedSlackBotStats(1, SLACK_BOT_STATS_CACHE_MAX_ENTRIES + 1, loader);

    await getCachedSlackBotStats(1, 1, loader);
    expect(loader).toHaveBeenCalledTimes(SLACK_BOT_STATS_CACHE_MAX_ENTRIES + 1);

    // The least recently used key (2) was evicted instead.
    await getCachedSlackBotStats(1, 2, loader);
    expect(loader).toHaveBeenCalledTimes(SLACK_BOT_STATS_CACHE_MAX_ENTRIES + 2);
  });

  it('keeps serving the next 60s poll and reloads after the cache TTL expires', async () => {
    jest.useFakeTimers();
    try {
      const loader = jest.fn(async () => emptyStats());

      await getCachedSlackBotStats(30, 10, loader);
      jest.advanceTimersByTime(60_000);
      await getCachedSlackBotStats(30, 10, loader);
      expect(loader).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(SLACK_BOT_STATS_CACHE_TTL_MS - 60_000 - 1);
      await getCachedSlackBotStats(30, 10, loader);
      expect(loader).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(1);
      await getCachedSlackBotStats(30, 10, loader);
      expect(loader).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});
