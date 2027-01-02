import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deleteRetainedSecurityAgentCommands,
  reconcileStaleSecurityAgentCommands,
} from '@kilocode/db';
import { getWorkerDb } from '@kilocode/db/client';
import { discoverDueOwners, reconcileStaleAnalysisQueueRows } from './db/queries.js';
import {
  discoverQueuedRemediationAttempts,
  recoverStaleRemediationLaunchAttempts,
} from './remediation.js';
import { dispatchDueOwners } from './dispatcher.js';

const loggerMock = vi.hoisted(() => {
  const logger = {
    withTags: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
  };
  logger.withTags.mockReturnValue(logger);
  return logger;
});

vi.mock('@kilocode/db', () => ({
  deleteRetainedSecurityAgentCommands: vi.fn(),
  reconcileStaleSecurityAgentCommands: vi.fn(),
}));
vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
vi.mock('./db/queries.js', () => ({
  discoverDueOwners: vi.fn(),
  reconcileStaleAnalysisQueueRows: vi.fn(),
}));
vi.mock('./remediation.js', () => ({
  discoverQueuedRemediationAttempts: vi.fn(),
  recoverStaleRemediationLaunchAttempts: vi.fn(),
}));
vi.mock('./logger.js', () => ({
  logger: loggerMock,
  sanitizedExceptionName: (error: unknown) =>
    error instanceof Error ? error.name : 'UnknownError',
}));

const ownerQueueSend = vi.fn();
const remediationQueueSend = vi.fn();

function env(): CloudflareEnv {
  return {
    ENVIRONMENT: 'test',
    CF_VERSION_METADATA: { id: 'version-123', tag: '', timestamp: '' },
    HYPERDRIVE: { connectionString: 'postgres://sensitive-connection' },
    OWNER_QUEUE: { sendBatch: ownerQueueSend },
    REMEDIATION_ATTEMPT_QUEUE: { sendBatch: remediationQueueSend },
  } as unknown as CloudflareEnv;
}

beforeEach(() => {
  vi.clearAllMocks();
  loggerMock.withTags.mockReturnValue(loggerMock);
  vi.mocked(getWorkerDb).mockReturnValue({} as never);
  vi.mocked(reconcileStaleAnalysisQueueRows).mockResolvedValue({
    requeuedPendingCount: 1,
    failedRunningCount: 2,
  });
  vi.mocked(reconcileStaleSecurityAgentCommands).mockResolvedValue({
    staleAccepted: [{ id: 'sensitive-command-id' }],
    staleRunning: [{ id: 'another-sensitive-command-id' }],
  } as never);
  vi.mocked(deleteRetainedSecurityAgentCommands).mockResolvedValue(3);
  vi.mocked(discoverDueOwners).mockResolvedValue([{ type: 'user', id: 'sensitive-owner-id' }]);
  vi.mocked(recoverStaleRemediationLaunchAttempts).mockResolvedValue({
    requeuedCount: 2,
    failedCount: 1,
    cancelledCount: 1,
  });
  vi.mocked(discoverQueuedRemediationAttempts).mockResolvedValue(['sensitive-attempt-id']);
  ownerQueueSend.mockResolvedValue(undefined);
  remediationQueueSend.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('dispatchDueOwners remediation launch recovery', () => {
  it.each([undefined, '1000', '60000', '600000'])(
    'keeps the five-minute reclaim window independent of command timeout %s',
    async acceptedCommandTimeoutMs => {
      vi.useFakeTimers();
      const now = new Date('2026-10-26T22:00:00.000Z');
      vi.setSystemTime(now);
      const workerEnv = {
        ...env(),
        SECURITY_AGENT_COMMAND_ACCEPTED_TIMEOUT_MS: acceptedCommandTimeoutMs,
      } as unknown as CloudflareEnv;

      await dispatchDueOwners(workerEnv, 'dispatch-123');

      expect(recoverStaleRemediationLaunchAttempts).toHaveBeenCalledWith(expect.anything(), {
        env: workerEnv,
        claimedBefore: new Date(now.getTime() - 5 * 60 * 1000),
      });
      expect(reconcileStaleSecurityAgentCommands).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          acceptedBefore: new Date(
            now.getTime() - Number(acceptedCommandTimeoutMs ?? 5 * 60 * 1000)
          ),
        })
      );
    }
  );
});

describe('dispatchDueOwners telemetry', () => {
  it('emits structured success telemetry for every stage without sensitive identifiers', async () => {
    const result = await dispatchDueOwners(env(), 'dispatch-123');

    expect(result).toMatchObject({
      dispatchId: 'dispatch-123',
      discoveredOwners: 1,
      enqueuedMessages: 1,
      discoveredRemediationAttempts: 1,
      enqueuedRemediationMessages: 1,
    });
    const stageTags = loggerMock.withTags.mock.calls
      .map(([tags]) => tags)
      .filter(tags => tags.event_name === 'security_auto_analysis.dispatcher_stage_succeeded');
    expect(stageTags).toHaveLength(8);
    expect(new Set(stageTags.map(tags => tags.dispatcher_stage))).toEqual(
      new Set([
        'stale_analysis_queue_reconciliation',
        'stale_command_reconciliation',
        'stale_remediation_launch_reconciliation',
        'retained_command_deletion',
        'due_owner_discovery',
        'owner_queue_sends',
        'remediation_attempt_discovery',
        'remediation_queue_sends',
      ])
    );
    const stageTagsByName = new Map(stageTags.map(tags => [tags.dispatcher_stage, tags]));
    expect(stageTagsByName.get('stale_analysis_queue_reconciliation')).toMatchObject({
      dispatch_id: result.dispatchId,
      worker_environment: 'test',
      worker_version: 'version-123',
      requeued_pending_count: 1,
      failed_running_count: 2,
    });
    expect(stageTagsByName.get('stale_remediation_launch_reconciliation')).toMatchObject({
      requeued_stale_remediation_launch_count: 2,
      failed_stale_remediation_launch_count: 1,
      cancelled_stale_remediation_launch_count: 1,
    });
    const serializedStageLogs = JSON.stringify(
      loggerMock.withTags.mock.calls.filter(
        ([tags]) =>
          (tags as { event_name?: string }).event_name ===
          'security_auto_analysis.dispatcher_stage_succeeded'
      )
    );
    expect(serializedStageLogs).not.toContain('sensitive-owner-id');
    expect(serializedStageLogs).not.toContain('sensitive-command-id');
    expect(serializedStageLogs).not.toContain('sensitive-attempt-id');
    expect(serializedStageLogs).not.toContain('postgres://');
  });

  it('logs one command_stalled event per reconciled stale command', async () => {
    vi.mocked(reconcileStaleSecurityAgentCommands).mockResolvedValueOnce({
      staleAccepted: [
        {
          id: 'stale-accepted-id',
          command_type: 'sync',
          owned_by_organization_id: 'org-123',
          accepted_at: new Date(Date.now() - 5_000).toISOString(),
          result_code: 'COMMAND_STALLED',
          repo_full_name: 'acme/widgets',
        },
      ],
      staleRunning: [
        {
          id: 'stale-running-id',
          command_type: 'sync',
          owned_by_user_id: 'user-123',
          accepted_at: new Date(Date.now() - 9_000).toISOString(),
          started_at: new Date(Date.now() - 4_000).toISOString(),
          last_error_redacted: 'must-not-be-logged',
        },
      ],
    } as never);

    await dispatchDueOwners(env(), 'dispatch-123');

    const stallTags = loggerMock.withTags.mock.calls
      .map(([tags]) => tags as Record<string, unknown>)
      .filter(tags => tags.event_name === 'security_auto_analysis.command_stalled');
    expect(stallTags).toHaveLength(2);
    expect(stallTags[0]).toMatchObject({
      command_id: 'stale-accepted-id',
      command_type: 'sync',
      owner_type: 'org',
      owner_id: 'org-123',
      previous_status: 'accepted',
      result_code: 'COMMAND_STALLED',
      repo_full_name: 'acme/widgets',
    });
    expect(Number(stallTags[0]?.age_ms)).toBeGreaterThanOrEqual(4_000);
    expect(stallTags[1]).toMatchObject({
      command_id: 'stale-running-id',
      owner_type: 'user',
      owner_id: 'user-123',
      previous_status: 'running',
      result_code: null,
    });
    expect(Number(stallTags[1]?.age_ms)).toBeGreaterThanOrEqual(3_000);
    const serializedStallLogs = JSON.stringify(stallTags);
    expect(serializedStallLogs).not.toContain('must-not-be-logged');
    expect(serializedStallLogs).not.toContain('postgres://');
    expect(stallTags[1]?.age_ms).not.toBeNull();
  });

  it('logs command_stalled with a null age_ms when timestamps are absent', async () => {
    vi.mocked(reconcileStaleSecurityAgentCommands).mockResolvedValueOnce({
      staleAccepted: [{ id: 'no-timestamp-id', command_type: 'sync' }],
      staleRunning: [],
    } as never);

    await dispatchDueOwners(env(), 'dispatch-123');

    const stallTags = loggerMock.withTags.mock.calls
      .map(([tags]) => tags as Record<string, unknown>)
      .filter(tags => tags.event_name === 'security_auto_analysis.command_stalled');
    expect(stallTags).toHaveLength(1);
    expect(stallTags[0]).toMatchObject({
      command_id: 'no-timestamp-id',
      age_ms: null,
      started_at: null,
      accepted_at: null,
      result_code: null,
      repo_full_name: null,
    });
  });

  it.each([
    {
      stage: 'stale_analysis_queue_reconciliation',
      fail: () => vi.mocked(reconcileStaleAnalysisQueueRows).mockRejectedValueOnce(stageError()),
    },
    {
      stage: 'stale_command_reconciliation',
      fail: () =>
        vi.mocked(reconcileStaleSecurityAgentCommands).mockRejectedValueOnce(stageError()),
    },
    {
      stage: 'stale_remediation_launch_reconciliation',
      fail: () =>
        vi.mocked(recoverStaleRemediationLaunchAttempts).mockRejectedValueOnce(stageError()),
    },
    {
      stage: 'retained_command_deletion',
      fail: () =>
        vi.mocked(deleteRetainedSecurityAgentCommands).mockRejectedValueOnce(stageError()),
    },
    {
      stage: 'due_owner_discovery',
      fail: () => vi.mocked(discoverDueOwners).mockRejectedValueOnce(stageError()),
    },
    {
      stage: 'owner_queue_sends',
      fail: () => ownerQueueSend.mockRejectedValueOnce(stageError()),
    },
    {
      stage: 'remediation_attempt_discovery',
      fail: () => vi.mocked(discoverQueuedRemediationAttempts).mockRejectedValueOnce(stageError()),
    },
    {
      stage: 'remediation_queue_sends',
      fail: () => remediationQueueSend.mockRejectedValueOnce(stageError()),
    },
  ])('logs and rethrows failures from $stage', async ({ stage, fail }) => {
    const error = stageError();
    fail();

    await expect(dispatchDueOwners(env())).rejects.toThrow(error.message);

    const failureTags = loggerMock.withTags.mock.calls
      .map(([tags]) => tags)
      .find(tags => tags.event_name === 'security_auto_analysis.dispatcher_failed');
    expect(failureTags).toMatchObject({
      dispatcher_stage: stage,
      dispatch_id: expect.any(String),
      exception_name: 'SensitiveDatabaseError',
      error_message: 'Dispatcher stage failed',
      elapsed_ms: expect.any(Number),
      worker_environment: 'test',
      worker_version: 'version-123',
    });
    expect(loggerMock.error).toHaveBeenCalledWith('security_auto_analysis.dispatcher_failed');
    const serializedLogs = JSON.stringify([
      loggerMock.withTags.mock.calls,
      loggerMock.error.mock.calls,
    ]);
    expect(serializedLogs).not.toContain('secret-token');
    expect(serializedLogs).not.toContain('SELECT');
    expect(serializedLogs).not.toContain('sensitive-owner-id');
  });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

describe('dispatchDueOwners stage overlap', () => {
  it('runs unrelated reconciliation and discovery stages while owner queue sends are in flight', async () => {
    const ownerSend = deferred<void>();
    const remediationSend = deferred<void>();
    ownerQueueSend.mockReturnValueOnce(ownerSend.promise);
    remediationQueueSend.mockReturnValueOnce(remediationSend.promise);

    const dispatchPromise = dispatchDueOwners(env(), 'dispatch-123');

    await vi.waitFor(() => {
      expect(recoverStaleRemediationLaunchAttempts).toHaveBeenCalled();
      expect(discoverQueuedRemediationAttempts).toHaveBeenCalled();
      expect(remediationQueueSend).toHaveBeenCalled();
      expect(deleteRetainedSecurityAgentCommands).toHaveBeenCalled();
    });

    let settled = false;
    void dispatchPromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await flushMicrotasks();
    expect(settled).toBe(false);

    ownerSend.resolve();
    await flushMicrotasks();
    expect(settled).toBe(false);

    remediationSend.resolve();
    await expect(dispatchPromise).resolves.toMatchObject({
      dispatchId: 'dispatch-123',
      enqueuedMessages: 1,
      enqueuedRemediationMessages: 1,
    });
  });

  it('does not start due owner discovery before stale analysis reconciliation settles', async () => {
    const reconciliation = deferred<{ requeuedPendingCount: number; failedRunningCount: number }>();
    vi.mocked(reconcileStaleAnalysisQueueRows).mockReturnValueOnce(reconciliation.promise);

    const dispatchPromise = dispatchDueOwners(env(), 'dispatch-123');
    await flushMicrotasks();

    expect(discoverDueOwners).not.toHaveBeenCalled();
    expect(ownerQueueSend).not.toHaveBeenCalled();
    expect(recoverStaleRemediationLaunchAttempts).not.toHaveBeenCalled();

    reconciliation.resolve({ requeuedPendingCount: 1, failedRunningCount: 2 });
    await dispatchPromise;
    expect(discoverDueOwners).toHaveBeenCalled();
  });

  it('does not start remediation discovery or sends before stale remediation launch reconciliation settles', async () => {
    const recovery = deferred<{
      requeuedCount: number;
      failedCount: number;
      cancelledCount: number;
    }>();
    vi.mocked(recoverStaleRemediationLaunchAttempts).mockReturnValueOnce(recovery.promise);

    const dispatchPromise = dispatchDueOwners(env(), 'dispatch-123');
    await vi.waitFor(() => expect(recoverStaleRemediationLaunchAttempts).toHaveBeenCalled());
    await flushMicrotasks();

    expect(discoverQueuedRemediationAttempts).not.toHaveBeenCalled();
    expect(remediationQueueSend).not.toHaveBeenCalled();

    recovery.resolve({ requeuedCount: 2, failedCount: 1, cancelledCount: 1 });
    await dispatchPromise;
    const recoveryOrder = vi.mocked(recoverStaleRemediationLaunchAttempts).mock
      .invocationCallOrder[0]!;
    const discoveryOrder = vi.mocked(discoverQueuedRemediationAttempts).mock
      .invocationCallOrder[0]!;
    const sendOrder = remediationQueueSend.mock.invocationCallOrder[0]!;
    expect(recoveryOrder).toBeLessThan(discoveryOrder);
    expect(discoveryOrder).toBeLessThan(sendOrder);
  });

  it('preserves the stage dependency order', async () => {
    await dispatchDueOwners(env(), 'dispatch-123');

    const analysisOrder = vi.mocked(reconcileStaleAnalysisQueueRows).mock.invocationCallOrder[0]!;
    const ownerDiscoveryOrder = vi.mocked(discoverDueOwners).mock.invocationCallOrder[0]!;
    const ownerSendOrder = ownerQueueSend.mock.invocationCallOrder[0]!;
    const commandReconciliationOrder = vi.mocked(reconcileStaleSecurityAgentCommands).mock
      .invocationCallOrder[0]!;
    const deletionOrder = vi.mocked(deleteRetainedSecurityAgentCommands).mock
      .invocationCallOrder[0]!;

    expect(analysisOrder).toBeLessThan(ownerDiscoveryOrder);
    expect(ownerDiscoveryOrder).toBeLessThan(ownerSendOrder);
    expect(commandReconciliationOrder).toBeLessThan(deletionOrder);
  });
});

describe('dispatchDueOwners overlapped failure handling', () => {
  it('rethrows a database stage failure after in-flight queue sends settle', async () => {
    const ownerSend = deferred<void>();
    ownerQueueSend.mockReturnValueOnce(ownerSend.promise);
    const dbError = stageError();
    vi.mocked(deleteRetainedSecurityAgentCommands).mockRejectedValueOnce(dbError);

    const dispatchPromise = dispatchDueOwners(env(), 'dispatch-123');
    const rejectionAssertion = expect(dispatchPromise).rejects.toThrow(dbError.message);
    let settled = false;
    void dispatchPromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    await vi.waitFor(() => {
      const failureTags = loggerMock.withTags.mock.calls
        .map(([tags]) => tags as Record<string, unknown>)
        .find(
          tags =>
            tags.event_name === 'security_auto_analysis.dispatcher_failed' &&
            tags.dispatcher_stage === 'retained_command_deletion'
        );
      expect(failureTags).toBeDefined();
    });
    await flushMicrotasks();
    expect(settled).toBe(false);

    ownerSend.resolve();
    await rejectionAssertion;
  });

  it('rethrows a queue send failure after remaining work settles', async () => {
    const ownerError = stageError();
    ownerQueueSend.mockRejectedValueOnce(ownerError);
    const remediationSend = deferred<void>();
    remediationQueueSend.mockReturnValueOnce(remediationSend.promise);
    const deletion = deferred<number>();
    vi.mocked(deleteRetainedSecurityAgentCommands).mockReturnValueOnce(deletion.promise);

    const dispatchPromise = dispatchDueOwners(env(), 'dispatch-123');
    const rejectionAssertion = expect(dispatchPromise).rejects.toThrow(ownerError.message);
    let settled = false;
    void dispatchPromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    await vi.waitFor(() => expect(deleteRetainedSecurityAgentCommands).toHaveBeenCalled());
    await flushMicrotasks();
    expect(settled).toBe(false);

    deletion.resolve(3);
    await flushMicrotasks();
    expect(settled).toBe(false);

    remediationSend.resolve();
    await rejectionAssertion;
  });

  it('rethrows the database stage failure when a pending queue send also rejects', async () => {
    const ownerSend = deferred<void>();
    ownerQueueSend.mockReturnValueOnce(ownerSend.promise);
    const dbError = stageError('database failure');
    const ownerError = stageError('queue failure');
    vi.mocked(deleteRetainedSecurityAgentCommands).mockRejectedValueOnce(dbError);

    const dispatchPromise = dispatchDueOwners(env(), 'dispatch-123');
    const rejectionAssertion = expect(dispatchPromise).rejects.toThrow(dbError.message);
    let settled = false;
    void dispatchPromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    await vi.waitFor(() => {
      const failureTags = loggerMock.withTags.mock.calls
        .map(([tags]) => tags as Record<string, unknown>)
        .find(
          tags =>
            tags.event_name === 'security_auto_analysis.dispatcher_failed' &&
            tags.dispatcher_stage === 'retained_command_deletion'
        );
      expect(failureTags).toBeDefined();
    });
    await flushMicrotasks();
    expect(settled).toBe(false);

    ownerSend.reject(ownerError);
    await rejectionAssertion;
  });
});

function stageError(
  message = 'secret-token SELECT * FROM users WHERE owner_id=sensitive-owner-id'
): Error {
  const error = new Error(message);
  error.name = 'SensitiveDatabaseError';
  return error;
}
