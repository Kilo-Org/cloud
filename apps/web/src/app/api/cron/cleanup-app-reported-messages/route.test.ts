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

import { app_reported_messages } from '@kilocode/db/schema';
import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { emitScheduledJobEvent } from '@kilocode/worker-utils/scheduled-job-observability';
import { GET, maxDuration } from './route';

const mockEmitScheduledJobEvent = jest.mocked(emitScheduledJobEvent);

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1_000).toISOString();
}

function makeRequest(headers?: Record<string, string>) {
  return new NextRequest('https://example.test/api/cron/cleanup-app-reported-messages', {
    method: 'GET',
    headers,
  });
}

describe('GET /api/cron/cleanup-app-reported-messages', () => {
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

  it('deletes expired and unowned reported messages in batches without leaking payloads', async () => {
    const owner = await insertTestUser();
    const otherUser = await insertTestUser();
    await db.insert(app_reported_messages).values([
      {
        kilo_user_id: owner.id,
        report_type: 'unparsed',
        signature: { kind: 'expired-signature-canary-do-not-leak' },
        message: { content: 'Expired reported message canary do-not-leak' },
        mode: 'synthetic-mode-canary-do-not-leak',
        model: 'synthetic-model-canary-do-not-leak',
        created_at: daysAgo(91),
      },
      {
        kilo_user_id: null,
        report_type: 'unstyled',
        signature: {},
        message: { content: 'Legacy unowned canary do-not-leak' },
        created_at: daysAgo(120),
      },
      {
        kilo_user_id: null,
        report_type: 'unparsed',
        signature: {},
        message: { content: 'Rollout unowned canary do-not-leak' },
        created_at: daysAgo(1),
      },
      {
        kilo_user_id: otherUser.id,
        report_type: 'unparsed',
        signature: {},
        message: { content: 'Recent synthetic reported message' },
        created_at: daysAgo(89),
      },
    ]);

    const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
    const body = await response.json();
    const serializedResponse = JSON.stringify(body);
    const emittedEvents = JSON.stringify(mockEmitScheduledJobEvent.mock.calls);

    expect(response.status).toBe(200);
    expect(body.deletedCount).toBe(3);
    expect(body).not.toHaveProperty('message');
    expect(body).not.toHaveProperty('signature');
    expect(body).not.toHaveProperty('mode');
    expect(body).not.toHaveProperty('model');
    expect(serializedResponse).not.toContain('canary');
    expect(emittedEvents).not.toContain('canary');
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({ deleted_app_reported_messages_count: 3, has_more: false })
    );
    const remaining = await db.select().from(app_reported_messages);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].kilo_user_id).toBe(otherUser.id);
    expect(remaining[0].message).toEqual({ content: 'Recent synthetic reported message' });
  });
});
