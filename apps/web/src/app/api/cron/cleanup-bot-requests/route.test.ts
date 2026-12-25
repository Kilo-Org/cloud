import { NextRequest } from 'next/server';

beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});

jest.mock('@kilocode/worker-utils/scheduled-job-observability', () => ({
  createScheduledJobRun: jest.fn(() => ({ runId: 'run-id' })),
  buildScheduledJobSuccessEvent: jest.fn((_run, fields) => ({ outcome: 'succeeded', ...fields })),
  buildScheduledJobFailureEvent: jest.fn((_run, error) => ({
    outcome: 'failed',
    error: error instanceof Error ? error.message : String(error),
  })),
  emitScheduledJobEvent: jest.fn(),
}));

import {
  bot_request_cloud_agent_sessions,
  bot_requests,
  slack_bot_requests,
} from '@kilocode/db/schema';
import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { emitScheduledJobEvent } from '@kilocode/worker-utils/scheduled-job-observability';
import { eq } from 'drizzle-orm';
import { GET, maxDuration } from './route';

const mockEmitScheduledJobEvent = jest.mocked(emitScheduledJobEvent);

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1_000).toISOString();
}

function makeRequest(headers?: Record<string, string>) {
  return new NextRequest('https://example.test/api/cron/cleanup-bot-requests', {
    method: 'GET',
    headers,
  });
}

describe('GET /api/cron/cleanup-bot-requests', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(cleanupDbForTest);

  it('exports maxDuration of 300 seconds', () => {
    expect(maxDuration).toBe(300);
  });

  it('rejects requests without authorization', async () => {
    const response = await GET(makeRequest());

    expect(response.status).toBe(401);
    expect(mockEmitScheduledJobEvent).not.toHaveBeenCalled();
  });

  it('deletes expired bot requests and child sessions while keeping recent ones', async () => {
    const user = await insertTestUser();
    const inserted = await db
      .insert(bot_requests)
      .values(
        [91, 89].map(age => ({
          created_by: user.id,
          platform: 'slack',
          platform_thread_id: `thread-${age}`,
          platform_message_id: `message-${age}`,
          user_message: `prompt-${age}`,
          created_at: daysAgo(age),
        }))
      )
      .returning({ id: bot_requests.id, platform_thread_id: bot_requests.platform_thread_id });

    const expiredRequest = inserted.find(row => row.platform_thread_id === 'thread-91')!;
    const recentRequest = inserted.find(row => row.platform_thread_id === 'thread-89')!;
    await db.insert(bot_request_cloud_agent_sessions).values([
      {
        bot_request_id: expiredRequest.id,
        cloud_agent_session_id: 'session-expired',
        final_message: 'expired assistant response',
      },
      {
        bot_request_id: recentRequest.id,
        cloud_agent_session_id: 'session-recent',
        final_message: 'recent assistant response',
      },
    ]);

    const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.deletedCount).toBe(1);
    expect(body.deletedBotRequestsCount).toBe(1);
    expect(body.deletedSlackBotRequestsCount).toBe(0);
    expect(body.hasMore).toBe(false);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'succeeded',
        deleted_bot_requests_count: 1,
        deleted_slack_bot_requests_count: 0,
        deleted_count: 1,
        has_more: false,
      })
    );

    const remainingRequests = await db.select().from(bot_requests);
    expect(remainingRequests.map(row => row.platform_thread_id)).toEqual(['thread-89']);

    const remainingSessions = await db.select().from(bot_request_cloud_agent_sessions);
    expect(remainingSessions.map(row => row.cloud_agent_session_id)).toEqual(['session-recent']);
    expect(
      await db
        .select()
        .from(bot_request_cloud_agent_sessions)
        .where(eq(bot_request_cloud_agent_sessions.bot_request_id, expiredRequest.id))
    ).toHaveLength(0);
  });

  it('deletes expired slack bot requests while keeping recent ones and does not emit message content', async () => {
    const canaryMessage = 'CANARY_SYNTHETIC_MESSAGE_00000000-0000-4000-8000-000000000001';
    const canarySlackUser = 'CANARY_SYNTHETIC_SLACK_USER_00000000-0000-4000-8000-000000000001';

    await db.insert(slack_bot_requests).values(
      [91, 89].map(age => ({
        slack_team_id: `team-${age}`,
        slack_channel_id: `channel-${age}`,
        slack_user_id: canarySlackUser,
        event_type: 'app_mention' as const,
        user_message: canaryMessage,
        user_message_truncated: canaryMessage.slice(0, 200),
        status: 'success' as const,
        created_at: daysAgo(age),
      }))
    );

    const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.deletedCount).toBe(1);
    expect(body.deletedBotRequestsCount).toBe(0);
    expect(body.deletedSlackBotRequestsCount).toBe(1);
    expect(body.hasMore).toBe(false);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'succeeded',
        deleted_bot_requests_count: 0,
        deleted_slack_bot_requests_count: 1,
        deleted_count: 1,
        has_more: false,
      })
    );

    const serializedEvent = JSON.stringify(mockEmitScheduledJobEvent.mock.calls);
    expect(serializedEvent).not.toContain(canaryMessage);
    expect(serializedEvent).not.toContain(canarySlackUser);

    const remainingRequests = await db.select().from(slack_bot_requests);
    expect(remainingRequests.map(row => row.slack_team_id)).toEqual(['team-89']);
  });
});
