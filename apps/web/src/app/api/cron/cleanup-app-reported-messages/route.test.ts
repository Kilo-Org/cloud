import { NextRequest } from 'next/server';
import { app_reported_messages } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq } from 'drizzle-orm';

jest.mock('@kilocode/worker-utils/scheduled-job-observability', () => ({
  createScheduledJobRun: jest.fn(() => ({ runId: 'run-id' })),
  buildScheduledJobSuccessEvent: jest.fn((_run, fields) => ({ outcome: 'succeeded', ...fields })),
  buildScheduledJobFailureEvent: jest.fn((_run, error) => ({
    outcome: 'failed',
    exception_name: error instanceof Error ? error.name : 'UnknownError',
  })),
  emitScheduledJobEvent: jest.fn(),
}));

import { emitScheduledJobEvent } from '@kilocode/worker-utils/scheduled-job-observability';
import { GET, maxDuration } from './route';

const mockEmitScheduledJobEvent = jest.mocked(emitScheduledJobEvent);

function makeRequest(headers?: Record<string, string>) {
  return new NextRequest('https://example.test/api/cron/cleanup-app-reported-messages', {
    method: 'GET',
    headers,
  });
}

describe('GET /api/cron/cleanup-app-reported-messages', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CRON_SECRET = 'cron-secret';
  });

  it('exports maxDuration of 300 seconds', () => {
    expect(maxDuration).toBe(300);
  });

  it('rejects requests without authorization', async () => {
    const response = await GET(makeRequest());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(mockEmitScheduledJobEvent).not.toHaveBeenCalled();
  });

  it('deletes retained reports and never emits message content', async () => {
    const canary = `SYNTHETIC_CANARY_CRON_${crypto.randomUUID()}`;
    const [report] = await db
      .insert(app_reported_messages)
      .values({
        report_type: 'unparsed',
        signature: { text: canary },
        message: { text: canary },
        created_at: '2000-01-01T00:00:00.000Z',
      })
      .returning({ report_id: app_reported_messages.report_id });
    if (!report) throw new Error('Missing inserted reported message');

    const unauthorized = await GET(makeRequest());
    expect(unauthorized.status).toBe(401);

    try {
      const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(JSON.stringify(body)).not.toContain(canary);
      expect(JSON.stringify(mockEmitScheduledJobEvent.mock.calls)).not.toContain(canary);
      expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: 'succeeded',
          retention_days: 90,
        })
      );

      const remaining = await db
        .select({ report_id: app_reported_messages.report_id })
        .from(app_reported_messages)
        .where(eq(app_reported_messages.report_id, report.report_id));
      expect(remaining).toEqual([]);
    } finally {
      await db
        .delete(app_reported_messages)
        .where(eq(app_reported_messages.report_id, report.report_id));
    }
  });
});
