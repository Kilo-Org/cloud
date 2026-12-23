import { NextRequest } from 'next/server';

beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});

jest.mock('@kilocode/worker-utils/scheduled-job-observability', () => ({
  createScheduledJobRun: jest.fn(() => ({ runId: 'run-id' })),
  buildScheduledJobSuccessEvent: jest.fn((_run, fields) => ({ outcome: 'succeeded', ...fields })),
  buildScheduledJobFailureEvent: jest.fn((_run, error) => ({
    outcome: 'failed',
    exception_name: error instanceof Error ? error.name : 'UnknownError',
  })),
  emitScheduledJobEvent: jest.fn(),
}));

import { cloud_agent_feedback } from '@kilocode/db/schema';
import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { emitScheduledJobEvent } from '@kilocode/worker-utils/scheduled-job-observability';
import { GET, maxDuration } from './route';

const mockEmitScheduledJobEvent = jest.mocked(emitScheduledJobEvent);

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1_000).toISOString();
}

function makeRequest(headers?: Record<string, string>) {
  return new NextRequest('https://example.test/api/cron/cleanup-cloud-agent-feedback', {
    method: 'GET',
    headers,
  });
}

describe('GET /api/cron/cleanup-cloud-agent-feedback', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(cleanupDbForTest);

  it('exports maxDuration of 300 seconds', () => {
    expect(maxDuration).toBe(300);
  });

  it('rejects requests without authorization', async () => {
    const response = await GET(makeRequest());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(mockEmitScheduledJobEvent).not.toHaveBeenCalled();
  });

  it('deletes cloud agent feedback older than 90 days including orphaned rows while preserving recent rows', async () => {
    const owner = await insertTestUser();
    const otherUser = await insertTestUser();
    await db.insert(cloud_agent_feedback).values([
      {
        kilo_user_id: owner.id,
        cloud_agent_session_id: 'session-expired',
        feedback_text: 'Expired canary do-not-leak',
        recent_messages: [{ role: 'user', text: 'expired message canary do-not-leak', ts: 1 }],
        created_at: daysAgo(91),
      },
      {
        kilo_user_id: null,
        cloud_agent_session_id: 'session-orphaned',
        feedback_text: 'Orphaned canary do-not-leak',
        recent_messages: [
          { role: 'assistant', text: 'orphaned message canary do-not-leak', ts: 2 },
        ],
        created_at: daysAgo(120),
      },
      {
        kilo_user_id: otherUser.id,
        cloud_agent_session_id: 'session-recent',
        feedback_text: 'Recent synthetic feedback',
        recent_messages: [{ role: 'user', text: 'recent synthetic message', ts: 3 }],
        created_at: daysAgo(89),
      },
    ]);

    const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
    const body = await response.json();
    const serializedResponse = JSON.stringify(body);
    const emittedEvents = JSON.stringify(mockEmitScheduledJobEvent.mock.calls);

    expect(response.status).toBe(200);
    expect(body.deletedCount).toBe(2);
    expect(body).not.toHaveProperty('feedbackText');
    expect(body).not.toHaveProperty('recentMessages');
    expect(serializedResponse).not.toContain('canary');
    expect(emittedEvents).not.toContain('canary');
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({ deleted_cloud_agent_feedback_count: 2, has_more: false })
    );
    const remaining = await db.select().from(cloud_agent_feedback);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].kilo_user_id).toBe(otherUser.id);
    expect(remaining[0].feedback_text).toBe('Recent synthetic feedback');
  });
});
