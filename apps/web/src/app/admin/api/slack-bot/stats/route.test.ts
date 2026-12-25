import { NextRequest } from 'next/server';
import { admin_action_audit_logs, slack_bot_requests, type User } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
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

  beforeEach(async () => {
    await cleanupDbForTest();
    jest.clearAllMocks();
    viewer = await insertTestUser({ is_admin: true, can_view_sessions: true });
    mockedGetUserFromAuth.mockResolvedValue({
      user: viewer,
      authFailedResponse: null,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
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
        user_message: 'private customer prompt',
        status: 'error',
        error_message: 'private failure detail',
      }),
    ]);

    const response = await GET(request('days=30&limit=10'));

    expect(response.status).toBe(200);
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
});
