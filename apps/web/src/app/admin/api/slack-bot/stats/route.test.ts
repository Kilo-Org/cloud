import { NextRequest } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { admin_action_audit_logs, slack_bot_requests, type User } from '@kilocode/db/schema';
import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { GET } from './route';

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

function request(query: string): NextRequest {
  return new NextRequest(`${APP_URL}/admin/api/slack-bot/stats?${query}`);
}

describe('GET /admin/api/slack-bot/stats', () => {
  let viewer: User;
  let plainAdmin: User;

  beforeEach(async () => {
    await cleanupDbForTest();
    jest.clearAllMocks();
    viewer = await insertTestUser({ is_admin: true, can_view_sessions: true });
    plainAdmin = await insertTestUser({ is_admin: true });
    mockedGetUserFromAuth.mockResolvedValue({
      user: viewer,
      authFailedResponse: null,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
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
    const body = await response.json();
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

  it('records an audit log entry for an authorized stats view', async () => {
    const response = await GET(request(''));

    expect(response.status).toBe(200);
    const rows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(
        and(
          eq(admin_action_audit_logs.actor_id, viewer.id),
          eq(admin_action_audit_logs.action, 'slack_bot.stats.view')
        )
      );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'success', target_type: null, target_id: null });
  });

  it('rejects admins without primary can_view_sessions before querying or auditing', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { ...plainAdmin, can_view_sessions: true },
      authFailedResponse: null,
    });
    const selectSpy = jest.spyOn(readDb, 'select');

    const response = await GET(request(''));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Session viewing access required' });
    expect(selectSpy).not.toHaveBeenCalled();
    const rows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, plainAdmin.id));
    expect(rows).toHaveLength(0);
  });
});
