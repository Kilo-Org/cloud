import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { inspect } from 'util';
import type * as analysisDbModule from './security-analysis';

const mockReturning = jest.fn<() => Promise<unknown[]>>();
const mockWhere = jest.fn<(condition: unknown) => { returning: typeof mockReturning }>(() => ({
  returning: mockReturning,
}));
const mockSet = jest.fn<(values: unknown) => { where: typeof mockWhere }>(() => ({
  where: mockWhere,
}));
const mockUpdate = jest.fn<() => { set: typeof mockSet }>(() => ({ set: mockSet }));
const mockExecute = jest.fn<(query: unknown) => Promise<{ rows: unknown[] }>>(async () => ({
  rows: [],
}));
const mockTransaction = jest.fn<(callback: (tx: unknown) => Promise<unknown>) => Promise<unknown>>(
  async callback => callback({ update: mockUpdate })
);
const mockCaptureException = jest.fn<(...args: unknown[]) => void>();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    execute: mockExecute,
    update: mockUpdate,
    transaction: mockTransaction,
  },
}));

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));

let cleanupStaleAnalyses: typeof analysisDbModule.cleanupStaleAnalyses;
let clearAnalysisStatus: typeof analysisDbModule.clearAnalysisStatus;
let enqueueBacklogFindings: typeof analysisDbModule.enqueueBacklogFindings;
let updateAnalysisStatus: typeof analysisDbModule.updateAnalysisStatus;
let transitionAutoAnalysisQueueFromCallback: typeof analysisDbModule.transitionAutoAnalysisQueueFromCallback;

beforeAll(async () => {
  ({
    cleanupStaleAnalyses,
    clearAnalysisStatus,
    enqueueBacklogFindings,
    transitionAutoAnalysisQueueFromCallback,
    updateAnalysisStatus,
  } = await import('./security-analysis'));
});

beforeEach(() => {
  jest.clearAllMocks();
  mockReturning.mockImplementation(async () => []);
});

describe('cleanupStaleAnalyses', () => {
  it('adds anti-join exclusion for queue-owned pending/running rows', async () => {
    await cleanupStaleAnalyses(30);

    expect(mockWhere).toHaveBeenCalledTimes(1);
    const whereArg = mockWhere.mock.calls[0][0];
    const serialized = inspect(whereArg, { depth: 10 });
    expect(serialized).toContain('security_analysis_queue');
    expect(serialized).toContain('pending');
    expect(serialized).toContain('running');
  });
});

describe('retired web sync queue policy surface', () => {
  it('does not expose obsolete sync queue policy helpers', async () => {
    const analysisDb = await import('./security-analysis');

    expect('getOwnerAutoAnalysisEnabledAt' in analysisDb).toBe(false);
    expect('isFindingEligibleForAutoAnalysis' in analysisDb).toBe(false);
    expect('syncAutoAnalysisQueueForFinding' in analysisDb).toBe(false);
    expect('dequeueSupersededFindings' in analysisDb).toBe(false);
  });
});

describe('updateAnalysisStatus telemetry', () => {
  it('captures the update field names without their values', async () => {
    mockReturning.mockImplementationOnce(async () => {
      throw new Error('update failed');
    });

    await expect(
      updateAnalysisStatus('finding-1', 'running', {
        sessionId: 'session-1',
        error: 'analysis error sentinel',
        analysis: {
          sandboxAnalysis: { rawMarkdown: 'analysis content sentinel' },
        } as never,
      })
    ).rejects.toThrow('update failed');

    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const [, context] = mockCaptureException.mock.calls[0] as [
      unknown,
      { tags: Record<string, string>; extra: Record<string, unknown> },
    ];
    expect(context).toEqual({
      tags: { operation: 'updateAnalysisStatus' },
      extra: {
        findingId: 'finding-1',
        status: 'running',
        updatedFields: ['sessionId', 'error', 'analysis'],
      },
    });
    expect(JSON.stringify(context)).not.toContain('sentinel');
  });

  it('projects lifecycle status onto the active queue row in the same transaction', async () => {
    mockReturning.mockResolvedValueOnce([{ id: 'finding-1' }]);

    await expect(
      updateAnalysisStatus('finding-1', 'running', { sessionId: 'session-1' })
    ).resolves.toBe(true);

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    const queueSet = mockSet.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(queueSet).toMatchObject({ queue_status: 'running' });
    const queueWhere = inspect(mockWhere.mock.calls[0]?.[0], { depth: 10 });
    expect(queueWhere).toContain('security_analysis_queue');
    expect(queueWhere).toContain('pending');
    expect(queueWhere).toContain('running');
    const findingSet = mockSet.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(findingSet).toMatchObject({ analysis_status: 'running', session_id: 'session-1' });
  });

  it('returns false without reporting telemetry when the guarded finding update matches no row', async () => {
    mockReturning.mockResolvedValueOnce([]);

    await expect(updateAnalysisStatus('finding-1', 'running')).resolves.toBe(false);

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });
});

describe('clearAnalysisStatus queue projection', () => {
  it('settles an active queue row as skipped when clearing the finding lifecycle', async () => {
    await clearAnalysisStatus('finding-1');

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    const queueSet = mockSet.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(queueSet).toMatchObject({
      queue_status: 'completed',
      failure_code: 'SKIPPED_NO_LONGER_ELIGIBLE',
      last_error_redacted: null,
    });
    const findingSet = mockSet.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(findingSet).toMatchObject({ analysis_status: null });
  });
});

describe('transitionAutoAnalysisQueueFromCallback lifecycle projection', () => {
  it('guards pre-start skip settlements from overwriting an active finding lifecycle', async () => {
    await transitionAutoAnalysisQueueFromCallback({
      findingId: 'finding-1',
      attemptToken: 'attempt-1',
      toStatus: 'completed',
      failureCode: 'SKIPPED_ALREADY_IN_PROGRESS',
    });

    expect(mockExecute).toHaveBeenCalledTimes(1);
    const query = inspect(mockExecute.mock.calls[0]?.[0], { depth: 10 });
    expect(query).toContain('q.failure_code');
    expect(query).toContain('NOT IN');
    expect(query).toContain('SKIPPED_ALREADY_IN_PROGRESS');
    expect(query).toContain('SKIPPED_NO_LONGER_ELIGIBLE');
    expect(query).toContain('REOPEN_LOOP_GUARD');
  });
});

describe('enqueueBacklogFindings', () => {
  it('writes admitted_config_revision into the queue rows', async () => {
    const mockExecute = jest.fn(async (_query: unknown) => ({ rows: [{ id: 'a' }, { id: 'b' }] }));

    const count = await enqueueBacklogFindings({
      owner: { userId: 'user-1' },
      autoAnalysisMinSeverity: 'high',
      tx: { execute: mockExecute } as never,
      admittedConfigRevision: 7,
    });

    expect(count).toBe(2);
    const serialized = inspect(mockExecute.mock.calls[0]?.[0], { depth: 10 });
    expect(serialized).toContain('admitted_config_revision');
    expect(serialized).toContain('7');
  });
});
