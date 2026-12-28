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

import { code_indexing_search } from '@kilocode/db/schema';
import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { emitScheduledJobEvent } from '@kilocode/worker-utils/scheduled-job-observability';
import { GET, maxDuration } from './route';

const mockEmitScheduledJobEvent = jest.mocked(emitScheduledJobEvent);

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1_000).toISOString();
}

function makeRequest(headers?: Record<string, string>) {
  return new NextRequest('https://example.test/api/cron/cleanup-code-indexing-search', {
    method: 'GET',
    headers,
  });
}

describe('GET /api/cron/cleanup-code-indexing-search', () => {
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

  it('deletes search history older than 30 days while preserving recent rows', async () => {
    const owner = await insertTestUser();
    const organizationId = crypto.randomUUID();
    await db.insert(code_indexing_search).values([
      {
        organization_id: organizationId,
        kilo_user_id: owner.id,
        query: 'synthetic expired query canary do-not-leak',
        project_id: 'expired-project',
        metadata: { results: ['expired metadata canary do-not-leak'] },
        created_at: daysAgo(31),
      },
      {
        organization_id: organizationId,
        kilo_user_id: owner.id,
        query: 'synthetic recent query',
        project_id: 'recent-project',
        metadata: { results: ['recent metadata'] },
        created_at: daysAgo(29),
      },
    ]);

    const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
    const body = await response.json();
    const serializedResponse = JSON.stringify(body);
    const emittedEvents = JSON.stringify(mockEmitScheduledJobEvent.mock.calls);

    expect(response.status).toBe(200);
    expect(body.deletedCount).toBe(1);
    expect(body).not.toHaveProperty('query');
    expect(body).not.toHaveProperty('metadata');
    expect(serializedResponse).not.toContain('canary');
    expect(emittedEvents).not.toContain('canary');
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({ deleted_code_indexing_search_count: 1, has_more: false })
    );
    const remaining = await db.select().from(code_indexing_search);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].query).toBe('synthetic recent query');
    expect(remaining[0].project_id).toBe('recent-project');
  });
});
