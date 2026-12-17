import { NextRequest, NextResponse } from 'next/server';
import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import type * as DrizzleModule from '@kilocode/web-shared/lib/drizzle';
import { organizations, slack_bot_requests } from '@kilocode/db/schema';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual<typeof DrizzleModule>('@kilocode/web-shared/lib/drizzle');
  const primaryDb = {
    insert: (...args: unknown[]) =>
      (actual.db.insert as unknown as (...inner: unknown[]) => unknown)(...args),
    select: (...args: unknown[]) =>
      (actual.db.select as unknown as (...inner: unknown[]) => unknown)(...args),
  };
  const replicaDb = {
    select: (...args: unknown[]) =>
      (actual.readDb.select as unknown as (...inner: unknown[]) => unknown)(...args),
  };
  return { ...actual, db: primaryDb, readDb: replicaDb };
});

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

type DailyStat = {
  date: string;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  avgResponseTimeMs: number;
};

type OrgUsage = {
  organizationId: string;
  organizationName: string;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  uniqueUsers: number;
  lastRequestAt: string;
};

type UserUsage = {
  slackUserId: string;
  slackTeamId: string;
  slackTeamName: string | null;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  lastRequestAt: string;
};

type RecentRequest = {
  id: string;
  createdAt: string;
  organizationName: string | null;
  toolCallsMade: string[] | null;
};

type StatsResponse = {
  overview: {
    totalRequests: number;
    successfulRequests: number;
    failedRequests: number;
    successRate: number;
    avgResponseTimeMs: number;
    uniqueTeams: number;
    uniqueUsers: number;
    cloudAgentSessions: number;
    requestsLast24h: number;
    requestsLast7d: number;
    weeklyActiveUsers: number;
  };
  dailyStats: DailyStat[];
  usageByOrg: OrgUsage[];
  usageByUser: UserUsage[];
  recentRequests: RecentRequest[];
  errorSummary: { errorMessage: string; count: number; lastOccurrence: string }[];
};

function statsRequest(query = ''): NextRequest {
  return new NextRequest(`https://example.com/admin/api/slack-bot/stats${query}`);
}

async function getStats(query = ''): Promise<StatsResponse> {
  const response = await GET(statsRequest(query));
  expect(response.status).toBe(200);
  return (await response.json()) as StatsResponse;
}

function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

function neverResolvingBuilder(value: unknown): unknown {
  return new Proxy(value as object, {
    get(target, property) {
      if (property === 'then') return () => new Promise(() => {});
      const field = Reflect.get(target, property, target);
      if (typeof field !== 'function') return field;
      return (...args: unknown[]) => {
        const result = field.apply(target, args);
        return result !== null && typeof result === 'object'
          ? neverResolvingBuilder(result)
          : result;
      };
    },
  });
}

beforeEach(async () => {
  await cleanupDbForTest();
  jest.clearAllMocks();
  mockedGetUserFromAuth.mockResolvedValue({
    user: defineTestUser({ is_admin: true }),
    authFailedResponse: null,
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('rejects non-admin callers before touching any database', async () => {
  const denied = NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  mockedGetUserFromAuth.mockResolvedValue({ user: null, authFailedResponse: denied });
  const readSpy = jest.spyOn(readDb, 'select');
  const primarySpy = jest.spyOn(db, 'select');

  const response = await GET(statsRequest());

  expect(response).toBe(denied);
  expect(mockedGetUserFromAuth).toHaveBeenCalledWith({ adminOnly: true });
  expect(readSpy).not.toHaveBeenCalled();
  expect(primarySpy).not.toHaveBeenCalled();
});

it('returns zero defaults for every section when there are no requests', async () => {
  const body = await getStats();

  expect(body).toEqual({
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
  });
});

it('aggregates every window and section in one replica pass of six queries', async () => {
  const [org] = await db
    .insert(organizations)
    .values({ name: 'Acme' })
    .returning({ id: organizations.id });
  const firstId = '00000000-0000-4000-8000-000000000001';
  const secondId = '00000000-0000-4000-8000-000000000002';
  const firstCreatedAt = hoursAgo(2);
  const secondCreatedAt = hoursAgo(5);
  await db.insert(slack_bot_requests).values([
    {
      id: firstId,
      owned_by_organization_id: org!.id,
      slack_team_id: 'T1',
      slack_channel_id: 'C1',
      slack_user_id: 'U1',
      event_type: 'app_mention',
      user_message: 'first',
      user_message_truncated: 'first',
      status: 'success',
      response_time_ms: 100,
      cloud_agent_session_id: 'session-1',
      tool_calls_made: ['spawn_cloud_agent'],
      created_at: firstCreatedAt,
    },
    {
      id: secondId,
      owned_by_organization_id: org!.id,
      slack_team_id: 'T1',
      slack_channel_id: 'C1',
      slack_user_id: 'U2',
      event_type: 'message',
      user_message: 'second',
      status: 'success',
      response_time_ms: 300,
      created_at: secondCreatedAt,
    },
    {
      id: '00000000-0000-4000-8000-000000000003',
      owned_by_organization_id: org!.id,
      slack_team_id: 'T1',
      slack_channel_id: 'C1',
      slack_user_id: 'U1',
      event_type: 'message',
      user_message: 'third',
      status: 'error',
      error_message: 'boom',
      created_at: hoursAgo(3 * 24),
    },
    {
      id: '00000000-0000-4000-8000-000000000004',
      slack_team_id: 'T2',
      slack_channel_id: 'C2',
      slack_user_id: 'U3',
      event_type: 'message',
      user_message: 'fourth',
      status: 'error',
      error_message: 'boom',
      response_time_ms: 50,
      created_at: hoursAgo(10 * 24),
    },
    {
      id: '00000000-0000-4000-8000-000000000005',
      slack_team_id: 'T3',
      slack_channel_id: 'C3',
      slack_user_id: 'U1',
      event_type: 'app_mention',
      user_message: 'fifth',
      status: 'success',
      response_time_ms: 51,
      cloud_agent_session_id: 'session-2',
      created_at: hoursAgo(40 * 24),
    },
  ]);

  const readSpy = jest.spyOn(readDb, 'select');
  const primarySpy = jest.spyOn(db, 'select');
  const body = await getStats('?days=7&limit=2');

  expect(readSpy).toHaveBeenCalledTimes(6);
  expect(primarySpy).not.toHaveBeenCalled();
  expect(body.overview).toEqual({
    totalRequests: 5,
    successfulRequests: 3,
    failedRequests: 2,
    successRate: 60,
    avgResponseTimeMs: 125,
    uniqueTeams: 3,
    uniqueUsers: 3,
    cloudAgentSessions: 2,
    requestsLast24h: 2,
    requestsLast7d: 3,
    weeklyActiveUsers: 2,
  });
  expect(body.dailyStats.reduce((sum, day) => sum + day.totalRequests, 0)).toBe(3);
  expect(body.usageByOrg).toEqual([
    {
      organizationId: org!.id,
      organizationName: 'Acme',
      totalRequests: 3,
      successfulRequests: 2,
      failedRequests: 1,
      uniqueUsers: 2,
      lastRequestAt: expect.any(String),
    },
  ]);
  expect(Date.parse(body.usageByOrg[0]!.lastRequestAt)).toBe(Date.parse(firstCreatedAt));
  expect(
    body.usageByUser
      .map(user => [user.slackUserId, user.slackTeamId, user.totalRequests])
      .sort((a, b) => String(a).localeCompare(String(b)))
  ).toEqual([
    ['U1', 'T1', 2],
    ['U1', 'T3', 1],
    ['U2', 'T1', 1],
    ['U3', 'T2', 1],
  ]);
  expect(body.usageByUser[0]!.slackTeamId).toBe('T1');
  expect(body.recentRequests.map(request => request.id)).toEqual([firstId, secondId]);
  expect(body.recentRequests[0]).toMatchObject({
    organizationName: 'Acme',
    toolCallsMade: ['spawn_cloud_agent'],
  });
  expect(body.errorSummary).toEqual([
    { errorMessage: 'boom', count: 2, lastOccurrence: expect.any(String) },
  ]);
});

it('starts all six reads before awaiting any of them', async () => {
  const originalSelect = readDb.select;
  const selectSpy = jest
    .spyOn(readDb, 'select')
    .mockImplementation(
      (...args) =>
        neverResolvingBuilder(originalSelect(...args)) as ReturnType<typeof originalSelect>
    );

  void GET(statsRequest());
  await new Promise(resolve => setImmediate(resolve));

  expect(selectSpy).toHaveBeenCalledTimes(6);
});
