import { randomUUID } from 'crypto';
import { NextRequest } from 'next/server';

const cronAccess = randomUUID();

beforeEach(() => {
  process.env.CRON_SECRET = cronAccess;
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

import {
  impact_advocate_participants,
  impact_advocate_registration_attempts,
} from '@kilocode/db/schema';
import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { emitScheduledJobEvent } from '@kilocode/worker-utils/scheduled-job-observability';
import { GET, maxDuration } from './route';

const mockEmitScheduledJobEvent = jest.mocked(emitScheduledJobEvent);

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1_000).toISOString();
}

function makeRequest(headers?: Record<string, string>) {
  return new NextRequest(
    'https://example.test/api/cron/cleanup-impact-advocate-registration-attempts',
    {
      method: 'GET',
      headers,
    }
  );
}

describe('GET /api/cron/cleanup-impact-advocate-registration-attempts', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(cleanupDbForTest);

  it('exports maxDuration of 300 seconds', () => {
    expect(maxDuration).toBe(300);
  });

  it('rejects requests without authorization and emits no events', async () => {
    const response = await GET(makeRequest());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(mockEmitScheduledJobEvent).not.toHaveBeenCalled();
  });

  it('deletes attempts older than 90 days while preserving recent rows and redacting canaries', async () => {
    const user = await insertTestUser();
    const [participant] = await db
      .insert(impact_advocate_participants)
      .values({
        user_id: user.id,
        advocate_id: 'advocate-canary-1',
        advocate_account_id: 'account-canary-1',
      })
      .returning();

    await db.insert(impact_advocate_registration_attempts).values([
      {
        participant_id: participant.id,
        dedupe_key: 'expired-canary',
        opaque_cookie_value: 'marker-expired',
        cookie_value_length: 21,
        request_payload: {
          email: 'canary-expired@example.test',
          accountId: 'account-canary-expired',
        },
        response_payload: { echo: 'canary-response-expired' },
        response_status_code: 200,
        attempt_count: 1,
        created_at: daysAgo(91),
      },
      {
        participant_id: participant.id,
        dedupe_key: 'recent-canary',
        opaque_cookie_value: 'marker-recent',
        cookie_value_length: 19,
        request_payload: {
          email: 'canary-recent@example.test',
          accountId: 'account-canary-recent',
        },
        response_payload: { echo: 'canary-response-recent' },
        response_status_code: 200,
        attempt_count: 1,
        created_at: daysAgo(89),
      },
    ]);

    const response = await GET(makeRequest({ authorization: `Bearer ${cronAccess}` }));
    const body = await response.json();
    const serializedResponse = JSON.stringify(body);
    const emittedEvents = JSON.stringify(mockEmitScheduledJobEvent.mock.calls);

    expect(response.status).toBe(200);
    expect(body.deletedCount).toBe(1);
    expect(body.hasMore).toBe(false);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        deleted_impact_advocate_registration_attempts_count: 1,
        has_more: false,
      })
    );
    for (const canary of [
      'marker-expired',
      'marker-recent',
      'canary-expired@example.test',
      'canary-recent@example.test',
      'canary-response-expired',
      'canary-response-recent',
    ]) {
      expect(serializedResponse).not.toContain(canary);
      expect(emittedEvents).not.toContain(canary);
    }
    const remaining = await db.select().from(impact_advocate_registration_attempts);
    expect(remaining.map(row => row.dedupe_key)).toEqual(['recent-canary']);
  });
});
