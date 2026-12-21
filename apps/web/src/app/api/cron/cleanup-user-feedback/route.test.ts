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

import { user_feedback } from '@kilocode/db/schema';
import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { emitScheduledJobEvent } from '@kilocode/worker-utils/scheduled-job-observability';
import { GET, maxDuration } from './route';

const mockEmitScheduledJobEvent = jest.mocked(emitScheduledJobEvent);

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1_000).toISOString();
}

function feedbackRow(feedbackText: string, createdAt: string) {
  return {
    feedback_text: feedbackText,
    context_json: { marker: 'CANARY_USER_FEEDBACK_CONTEXT' },
    created_at: createdAt,
  };
}

function makeRequest(headers?: Record<string, string>) {
  return new NextRequest('https://example.test/api/cron/cleanup-user-feedback', {
    method: 'GET',
    headers,
  });
}

describe('GET /api/cron/cleanup-user-feedback', () => {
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

  it('deletes only feedback older than 90 days and never exposes content', async () => {
    await db
      .insert(user_feedback)
      .values([
        feedbackRow('CANARY_USER_FEEDBACK_OLD', daysAgo(91)),
        feedbackRow('CANARY_USER_FEEDBACK_RECENT', daysAgo(89)),
      ]);

    const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.deletedCount).toBe(1);
    expect(body.hasMore).toBe(false);
    expect(JSON.stringify(body)).not.toContain('CANARY_USER_FEEDBACK');
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({ deleted_user_feedback_count: 1, has_more: false })
    );
    expect(JSON.stringify(mockEmitScheduledJobEvent.mock.calls)).not.toContain(
      'CANARY_USER_FEEDBACK'
    );

    const remaining = await db.select().from(user_feedback);
    expect(remaining.map(row => row.feedback_text)).toEqual(['CANARY_USER_FEEDBACK_RECENT']);
  });
});
