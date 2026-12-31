jest.mock('@/lib/cron-auth', () => ({
  cronAuthorizationRefusal: jest.fn(),
  logCronAuthorizationRefusal: jest.fn(),
}));

jest.mock('@/lib/kfactory/content', () => ({
  cleanAbandonedKFactoryContent: jest.fn(),
}));

jest.mock('@/lib/kfactory/instructions', () => ({
  cleanAbandonedKFactoryInstructions: jest.fn(),
}));

jest.mock('@/lib/kfactory/blob', () => ({
  kfactoryBlobStore: jest.fn(),
}));

jest.mock('@/lib/kfactory/runtime', () => ({
  kfactoryEnabled: jest.fn(),
  withKFactoryDatabase: jest.fn(),
}));

jest.mock('@kilocode/worker-utils/scheduled-job-observability', () => ({
  createScheduledJobRun: jest.fn(options => ({
    ...options,
    runId: 'run-id',
    startedAt: Date.now(),
  })),
  buildScheduledJobSuccessEvent: jest.fn((run, fields) => ({
    outcome: 'succeeded',
    job_name: run.jobName,
    ...fields,
  })),
  buildScheduledJobFailureEvent: jest.fn(options => ({
    outcome: 'failed',
    job_name: options.jobName,
    exception_name: options.error instanceof Error ? options.error.name : 'UnknownError',
    ...options.metadata,
  })),
  emitScheduledJobEvent: jest.fn(),
}));

import { cronAuthorizationRefusal, logCronAuthorizationRefusal } from '@/lib/cron-auth';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { cleanAbandonedKFactoryContent } from '@/lib/kfactory/content';
import { cleanAbandonedKFactoryInstructions } from '@/lib/kfactory/instructions';
import { kfactoryEnabled, withKFactoryDatabase } from '@/lib/kfactory/runtime';
import { emitScheduledJobEvent } from '@kilocode/worker-utils/scheduled-job-observability';
import { GET, maxDuration } from './route';

const MAX_BATCHES_PER_KIND = 10;
const WORK_BUDGET_MS = 120_000;

const mockCronAuthorizationRefusal = jest.mocked(cronAuthorizationRefusal);
const mockLogCronAuthorizationRefusal = jest.mocked(logCronAuthorizationRefusal);
const mockKfactoryEnabled = jest.mocked(kfactoryEnabled);
const mockWithKFactoryDatabase = jest.mocked(withKFactoryDatabase);
const mockKfactoryBlobStore = jest.mocked(kfactoryBlobStore);
const mockCleanContent = jest.mocked(cleanAbandonedKFactoryContent);
const mockCleanInstructions = jest.mocked(cleanAbandonedKFactoryInstructions);
const mockEmitScheduledJobEvent = jest.mocked(emitScheduledJobEvent);

const store = {
  namespace: 'test-store',
  put: jest.fn(),
  get: jest.fn(),
  delete: jest.fn(),
};

function makeRequest() {
  return new Request('https://example.test/api/cron/reap-abandoned-kfactory-uploads', {
    method: 'GET',
  });
}

describe('GET /api/cron/reap-abandoned-kfactory-uploads', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCronAuthorizationRefusal.mockResolvedValue(null);
    mockKfactoryEnabled.mockReturnValue(true);
    mockWithKFactoryDatabase.mockImplementation(
      async (operation: (db: never) => Promise<unknown>) => operation({} as never)
    );
    mockKfactoryBlobStore.mockResolvedValue(store);
    mockCleanContent.mockResolvedValue(0);
    mockCleanInstructions.mockResolvedValue(0);
  });

  it('exports maxDuration of 300 seconds', () => {
    expect(maxDuration).toBe(300);
  });

  it('logs and returns authorization refusals before touching KFactory or telemetry', async () => {
    const refusal = new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
    mockCronAuthorizationRefusal.mockResolvedValueOnce(refusal);
    const request = makeRequest();

    const response = await GET(request);

    expect(response).toBe(refusal);
    expect(mockLogCronAuthorizationRefusal).toHaveBeenCalledWith(
      request,
      refusal,
      'reap-abandoned-kfactory-uploads'
    );
    expect(mockKfactoryEnabled).not.toHaveBeenCalled();
    expect(mockWithKFactoryDatabase).not.toHaveBeenCalled();
    expect(mockKfactoryBlobStore).not.toHaveBeenCalled();
    expect(mockCleanContent).not.toHaveBeenCalled();
    expect(mockCleanInstructions).not.toHaveBeenCalled();
    expect(mockEmitScheduledJobEvent).not.toHaveBeenCalled();
  });

  it('skips database and blob access but still emits a completion event when KFactory is disabled', async () => {
    mockKfactoryEnabled.mockReturnValue(false);

    const response = await GET(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      skipped: true,
      deletedContentCount: 0,
      deletedInstructionCount: 0,
      contentHasMore: false,
      instructionsHasMore: false,
      hasMore: false,
    });
    expect(mockWithKFactoryDatabase).not.toHaveBeenCalled();
    expect(mockKfactoryBlobStore).not.toHaveBeenCalled();
    expect(mockCleanContent).not.toHaveBeenCalled();
    expect(mockCleanInstructions).not.toHaveBeenCalled();
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'succeeded',
        job_name: 'web.reap_abandoned_kfactory_uploads',
        skipped: true,
      })
    );
  });

  it('runs both cleanups sequentially in one database operation and sums bounded batches', async () => {
    const order: string[] = [];
    mockCleanContent
      .mockImplementationOnce(async () => {
        order.push('content');
        return 25;
      })
      .mockImplementationOnce(async () => {
        order.push('content');
        return 25;
      })
      .mockImplementationOnce(async () => {
        order.push('content');
        return 3;
      });
    mockCleanInstructions
      .mockImplementationOnce(async () => {
        order.push('instructions');
        return 25;
      })
      .mockImplementationOnce(async () => {
        order.push('instructions');
        return 0;
      });

    const response = await GET(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      skipped: false,
      deletedContentCount: 53,
      deletedInstructionCount: 25,
      contentHasMore: false,
      instructionsHasMore: false,
      hasMore: false,
    });
    expect(mockWithKFactoryDatabase).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['content', 'content', 'content', 'instructions', 'instructions']);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'succeeded',
        deleted_content_count: 53,
        deleted_instruction_count: 25,
        has_more: false,
      })
    );
  });

  it('reports hasMore when a kind is capped by MAX_BATCHES_PER_KIND', async () => {
    mockCleanContent.mockResolvedValue(25);
    mockCleanInstructions.mockResolvedValue(0);

    const response = await GET(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mockCleanContent).toHaveBeenCalledTimes(MAX_BATCHES_PER_KIND);
    expect(body).toMatchObject({
      deletedContentCount: 25 * MAX_BATCHES_PER_KIND,
      deletedInstructionCount: 0,
      contentHasMore: true,
      instructionsHasMore: false,
      hasMore: true,
    });
  });

  it('reports hasMore when a kind is capped by the work budget deadline', async () => {
    const startedAt = 1_000_000;
    const dateNow = jest
      .spyOn(Date, 'now')
      .mockReturnValueOnce(startedAt)
      .mockReturnValueOnce(startedAt)
      .mockReturnValue(startedAt + WORK_BUDGET_MS);
    mockCleanContent.mockResolvedValueOnce(25);

    try {
      const response = await GET(makeRequest());
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(mockCleanContent).toHaveBeenCalledTimes(1);
      expect(mockCleanInstructions).not.toHaveBeenCalled();
      expect(body).toMatchObject({
        deletedContentCount: 25,
        deletedInstructionCount: 0,
        contentHasMore: true,
        instructionsHasMore: true,
        hasMore: true,
      });
    } finally {
      dateNow.mockRestore();
    }
  });

  it('continues with instructions when content cleanup fails and redacts diagnostics', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockCleanContent.mockRejectedValueOnce(
      new Error('canary-content-failure owner-canary-1 content/canary-object-key')
    );
    mockCleanInstructions.mockResolvedValueOnce(2);

    try {
      const response = await GET(makeRequest());
      const body = await response.json();
      const serialized = JSON.stringify({
        body,
        telemetry: mockEmitScheduledJobEvent.mock.calls,
        logs: consoleError.mock.calls,
      });

      expect(response.status).toBe(500);
      expect(body).toEqual({
        success: false,
        error: 'Abandoned KFactory upload cleanup failed',
      });
      expect(mockCleanInstructions).toHaveBeenCalledTimes(1);
      expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: 'failed',
          error_name: 'Error',
          deleted_content_count: 0,
          deleted_instruction_count: 2,
          // The failed batch did not finish, so more rows may remain.
          has_more: true,
        })
      );
      expect(serialized).not.toContain('canary');
    } finally {
      consoleError.mockRestore();
    }
  });

  it('preserves accumulated deletion counts and has_more after a mid-run content failure', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockCleanContent
      .mockResolvedValueOnce(25)
      .mockRejectedValueOnce(
        new Error('canary-content-failure owner-canary-2 content/canary-object-key')
      );
    mockCleanInstructions.mockResolvedValueOnce(7);

    try {
      const response = await GET(makeRequest());
      const body = await response.json();
      const serialized = JSON.stringify({
        body,
        telemetry: mockEmitScheduledJobEvent.mock.calls,
        logs: consoleError.mock.calls,
      });

      expect(response.status).toBe(500);
      expect(body).toEqual({
        success: false,
        error: 'Abandoned KFactory upload cleanup failed',
      });
      expect(mockCleanContent).toHaveBeenCalledTimes(2);
      expect(mockCleanInstructions).toHaveBeenCalledTimes(1);
      expect(mockEmitScheduledJobEvent).toHaveBeenCalledTimes(1);
      expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: 'failed',
          error_name: 'Error',
          deleted_content_count: 25,
          deleted_instruction_count: 7,
          has_more: true,
        })
      );
      expect(serialized).not.toContain('canary');
      expect(serialized).not.toContain('canary-object-key');
    } finally {
      consoleError.mockRestore();
    }
  });

  it('returns 500 with sanitized telemetry when only instructions cleanup fails', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockCleanContent.mockResolvedValueOnce(4);
    mockCleanInstructions
      .mockResolvedValueOnce(25)
      .mockRejectedValueOnce(
        new Error('canary-instructions-failure owner-canary-3 instructions/canary-object-key')
      );

    try {
      const response = await GET(makeRequest());
      const body = await response.json();
      const serialized = JSON.stringify({
        body,
        telemetry: mockEmitScheduledJobEvent.mock.calls,
        logs: consoleError.mock.calls,
      });

      expect(response.status).toBe(500);
      expect(body).toEqual({
        success: false,
        error: 'Abandoned KFactory upload cleanup failed',
      });
      expect(mockCleanContent).toHaveBeenCalledTimes(1);
      expect(mockCleanInstructions).toHaveBeenCalledTimes(2);
      expect(mockEmitScheduledJobEvent).toHaveBeenCalledTimes(1);
      expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: 'failed',
          error_name: 'Error',
          deleted_content_count: 4,
          deleted_instruction_count: 25,
          has_more: true,
        })
      );
      expect(mockEmitScheduledJobEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'succeeded' })
      );
      expect(serialized).not.toContain('canary');
      expect(serialized).not.toContain('canary-object-key');
    } finally {
      consoleError.mockRestore();
    }
  });

  it('reports failure metadata with has_more when both cleanups fail', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockCleanContent.mockRejectedValueOnce(new Error('canary-content-failure'));
    mockCleanInstructions.mockRejectedValueOnce(new Error('canary-instruction-failure'));

    try {
      const response = await GET(makeRequest());
      const body = await response.json();
      const serialized = JSON.stringify({
        body,
        telemetry: mockEmitScheduledJobEvent.mock.calls,
        logs: consoleError.mock.calls,
      });

      expect(response.status).toBe(500);
      expect(body).toEqual({
        success: false,
        error: 'Abandoned KFactory upload cleanup failed',
      });
      expect(mockEmitScheduledJobEvent).toHaveBeenCalledTimes(1);
      expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: 'failed',
          deleted_content_count: 0,
          deleted_instruction_count: 0,
          has_more: true,
        })
      );
      expect(serialized).not.toContain('canary');
    } finally {
      consoleError.mockRestore();
    }
  });

  it('returns 500 with sanitized telemetry when database or blob acquisition fails', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockKfactoryBlobStore.mockRejectedValueOnce(
      new Error('kfactory-blob-failure raw-connection-details')
    );

    try {
      const response = await GET(makeRequest());
      const body = await response.json();
      const serialized = JSON.stringify({
        body,
        telemetry: mockEmitScheduledJobEvent.mock.calls,
        logs: consoleError.mock.calls,
      });

      expect(response.status).toBe(500);
      expect(body).toEqual({
        success: false,
        error: 'Abandoned KFactory upload cleanup failed',
      });
      expect(mockCleanContent).not.toHaveBeenCalled();
      expect(mockCleanInstructions).not.toHaveBeenCalled();
      expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'failed', error_name: 'Error' })
      );
      expect(serialized).not.toContain('kfactory-blob-failure');
      expect(serialized).not.toContain('raw-connection-details');
    } finally {
      consoleError.mockRestore();
    }
  });
});
