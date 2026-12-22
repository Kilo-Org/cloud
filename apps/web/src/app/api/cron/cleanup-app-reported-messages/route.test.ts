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
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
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

function reportRow(createdAt: string, kiloUserId: string | null, text: string) {
  return {
    report_type: 'unparsed',
    signature: { type: 'object' },
    message: { text },
    created_at: createdAt,
    cli_session_id: null,
    mode: null,
    model: null,
    kilo_user_id: kiloUserId,
  };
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

  it('deletes reports older than 90 days while preserving recent rows', async () => {
    const user = await insertTestUser();
    await db
      .insert(app_reported_messages)
      .values([
        reportRow(daysAgo(91), user.id, 'expired owned report'),
        reportRow(daysAgo(100), null, 'expired legacy unowned report'),
        reportRow(daysAgo(89), user.id, 'recent report'),
      ]);

    const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.deletedCount).toBe(2);
    expect(body.hasMore).toBe(false);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'succeeded', deleted_count: 2 })
    );

    const remaining = await db
      .select({ message: app_reported_messages.message })
      .from(app_reported_messages);
    expect(remaining).toEqual([{ message: { text: 'recent report' } }]);
  });

  it('emits only counts and never a synthetic canary report payload', async () => {
    const canary = 'CANARY_APP_REPORTED_MESSAGE_RETENTION_9c2e';
    const user = await insertTestUser();
    await db.insert(app_reported_messages).values(reportRow(daysAgo(91), user.id, canary));
    const consoleSpies = (['log', 'info', 'warn', 'error'] as const).map(level =>
      jest.spyOn(console, level).mockImplementation(() => {})
    );
    try {
      const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(JSON.stringify(body)).not.toContain(canary);
      expect(JSON.stringify(mockEmitScheduledJobEvent.mock.calls)).not.toContain(canary);
      expect(JSON.stringify(consoleSpies.flatMap(spy => spy.mock.calls))).not.toContain(canary);
    } finally {
      for (const spy of consoleSpies) spy.mockRestore();
    }
  });

  it('keeps a canary out of failure-path events and logs', async () => {
    const canary = 'CANARY_APP_REPORTED_MESSAGE_FAILURE_8a4f';
    const user = await insertTestUser();
    await db.insert(app_reported_messages).values(reportRow(daysAgo(91), user.id, canary));
    const transactionSpy = jest
      .spyOn(db, 'transaction')
      .mockRejectedValueOnce(new Error(`cleanup failed while processing ${canary}`) as never);
    const consoleSpies = (['log', 'info', 'warn', 'error'] as const).map(level =>
      jest.spyOn(console, level).mockImplementation(() => {})
    );
    try {
      let failure: unknown;
      try {
        await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).not.toContain(canary);
      expect(JSON.stringify(failure)).not.toContain(canary);
      expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'failed' })
      );
      expect(JSON.stringify(mockEmitScheduledJobEvent.mock.calls)).not.toContain(canary);
      expect(JSON.stringify(consoleSpies.flatMap(spy => spy.mock.calls))).not.toContain(canary);
    } finally {
      transactionSpy.mockRestore();
      for (const spy of consoleSpies) spy.mockRestore();
    }
  });
});
