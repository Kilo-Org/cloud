import {
  legacyBindingNotConfiguredMessage,
  SecretUnavailableError,
  WORKER_SECRETS_CONFIG_ERROR_MESSAGES,
  WorkerSecretsConfigError,
} from '@kilocode/secrets-client';
import {
  BROKER_PROOF_CONFIG_ERROR_MESSAGES,
  BrokerProofConfigError,
  type BrokerProofConfigErrorCode,
} from '@kilocode/sts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  persistSandboxAnalysisForAttempt,
  transitionAnalysisCallbackLifecycle,
} from './analysis-start-lifecycle.js';
import { hashToken } from './callback-attempt.js';
import {
  AnalysisCallbackFailureError,
  classifyAnalysisCallback,
  classifyAnalysisCallbackError,
  consumeAnalysisCallbackBatch,
  finalizeCompletedAnalysisCallback,
  finalizeFailedAnalysisCallback,
  mapAnalysisCallbackFailure,
  resolveAnalysisCallbackPrelude,
  resolveCompletedCallbackMarkdown,
  SecurityAnalysisCallbackPayloadSchema,
  type SecurityAnalysisCallbackPayload,
} from './callbacks.js';
import { classifyAnalysisFailureMessage } from './failure-classification.js';
import { logger } from './logger.js';
import { dispatchSecurityLifecycleEventForFinding } from './remediation.js';
import { SessionIngestHttpError, UpstreamResponseValidationError } from './session-result.js';
import { SECURITY_AUTO_ANALYSIS_SECRET_CONFIG_ERROR_MESSAGES } from './secrets.js';

const failedPayload = {
  sessionId: 'session-123',
  cloudAgentSessionId: 'agent-123',
  executionId: 'exec-123',
  status: 'failed',
  errorMessage: 'upstream 503',
} satisfies SecurityAnalysisCallbackPayload;
const ATTEMPT_TOKEN = 'attempt-token-123';

vi.mock('./analysis-start-lifecycle.js', () => ({
  persistSandboxAnalysisForAttempt: vi.fn(),
  transitionAnalysisCallbackLifecycle: vi.fn(),
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(() => ({})),
}));

vi.mock('./remediation.js', () => ({
  dispatchSecurityLifecycleEventForFinding: vi.fn(),
  maybeAdmitAutoRemediationForCompletedAnalysis: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(transitionAnalysisCallbackLifecycle).mockReset();
  vi.mocked(transitionAnalysisCallbackLifecycle).mockResolvedValue({ status: 'completed' });
  vi.mocked(persistSandboxAnalysisForAttempt).mockReset();
  vi.mocked(persistSandboxAnalysisForAttempt).mockResolvedValue({ status: 'persisted' });
  vi.mocked(dispatchSecurityLifecycleEventForFinding).mockReset();
  vi.mocked(dispatchSecurityLifecycleEventForFinding).mockResolvedValue(undefined);
});

describe('classifyAnalysisCallback', () => {
  it('rejects stale session callbacks before terminalization', () => {
    expect(
      classifyAnalysisCallback(
        {
          session_id: 'agent-current',
          cli_session_id: 'ses-current',
          ignored_reason: null,
          analysis_status: 'running',
        },
        failedPayload
      )
    ).toBe('stale-session');
  });

  it('treats duplicate terminal callbacks as idempotent no-ops', () => {
    expect(
      classifyAnalysisCallback(
        {
          session_id: 'agent-123',
          cli_session_id: null,
          ignored_reason: null,
          analysis_status: 'failed',
        },
        failedPayload
      )
    ).toBe('already-terminal');
  });

  it('marks superseded callbacks for queue release', () => {
    expect(
      classifyAnalysisCallback(
        {
          session_id: 'agent-123',
          cli_session_id: null,
          ignored_reason: 'superseded:new-finding',
          analysis_status: 'running',
        },
        failedPayload
      )
    ).toBe('superseded');
  });

  it('rejects callbacks from an older active attempt', () => {
    expect(
      classifyAnalysisCallback(
        {
          session_id: null,
          cli_session_id: null,
          ignored_reason: null,
          analysis_status: 'pending',
        },
        failedPayload,
        { expected: 'old-attempt', active: ATTEMPT_TOKEN }
      )
    ).toBe('stale-attempt');
  });

  it('rejects callbacks when the active attempt has already disappeared', () => {
    expect(
      classifyAnalysisCallback(
        {
          session_id: null,
          cli_session_id: null,
          ignored_reason: null,
          analysis_status: 'running',
        },
        failedPayload,
        { expected: ATTEMPT_TOKEN, active: null }
      )
    ).toBe('stale-attempt');
  });
});

describe('resolveCompletedCallbackMarkdown', () => {
  it('retries session-backed markdown resolution when callback text has not arrived', async () => {
    let attempts = 0;
    await expect(
      resolveCompletedCallbackMarkdown({
        payload: {
          sessionId: 'session-123',
          cloudAgentSessionId: 'agent-123',
          executionId: 'exec-123',
          kiloSessionId: 'ses-123',
          status: 'completed',
        },
        fetchLatestAssistantText: async () => {
          attempts += 1;
          return attempts === 2 ? '# Delayed snapshot text' : null;
        },
        sleep: async () => undefined,
      })
    ).resolves.toBe('# Delayed snapshot text');
    expect(attempts).toBe(2);
  });
});

describe('finalizeCompletedAnalysisCallback', () => {
  it('falls back to finding and attempt lookups when preloaded state is omitted', async () => {
    const selections: unknown[] = [];
    const db = {
      select: (fields: unknown) => {
        selections.push(fields);
        return {
          from: () => ({
            where: () => ({
              limit: async () => [
                {
                  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                  session_id: 'agent-123',
                  cli_session_id: 'ses-123',
                  ignored_reason: null,
                  analysis_status: 'running',
                  claimToken: ATTEMPT_TOKEN,
                  owned_by_organization_id: null,
                  owned_by_user_id: 'user-1',
                  analysis: { triggeredByUserId: 'user-1' },
                },
              ],
            }),
          }),
        };
      },
    };

    await expect(
      finalizeFailedAnalysisCallback({
        db: db as never,
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        attemptToken: ATTEMPT_TOKEN,
        payload: failedPayload,
      })
    ).resolves.toEqual({ status: 'failed-finalized' });
    expect(selections).toHaveLength(2);
  });
  it('persists extracted sandbox analysis and terminal queue status for completed callbacks', async () => {
    const updates: unknown[] = [];
    const executes: unknown[] = [];
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                session_id: 'agent-123',
                cli_session_id: 'ses-123',
                ignored_reason: null,
                analysis_status: 'running',
                claimToken: ATTEMPT_TOKEN,
                owned_by_organization_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                owned_by_user_id: null,
                analysis: {
                  analyzedAt: '2026-05-18T08:00:00.000Z',
                  analysisModel: 'analysis/model',
                  triageModel: 'triage/model',
                  triggeredByUserId: 'user-123',
                  correlationId: 'correlation-123',
                },
              },
            ],
          }),
        }),
      }),
      update: () => ({
        set: (values: unknown) => ({
          where: () => ({
            returning: async () => {
              updates.push(values);
              return [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }];
            },
          }),
        }),
      }),
      execute: async (statement: unknown) => {
        executes.push(statement);
        return { rows: [] };
      },
    };
    const autoDismissCalls: unknown[] = [];
    const analyticsCalls: unknown[] = [];

    await expect(
      finalizeCompletedAnalysisCallback({
        db: db as never,
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        attemptToken: ATTEMPT_TOKEN,
        payload: {
          sessionId: 'session-123',
          cloudAgentSessionId: 'agent-123',
          executionId: 'exec-123',
          kiloSessionId: 'ses-123',
          status: 'completed',
          lastAssistantMessageText: '# Completed analysis',
        },
        extractSandboxAnalysis: async ({ rawMarkdown }) => ({
          isExploitable: false,
          extractionStatus: 'succeeded',
          exploitabilityReasoning: 'No reachable usage',
          usageLocations: [],
          suggestedFix: 'Upgrade package',
          suggestedAction: 'dismiss',
          summary: 'Not exploitable.',
          rawMarkdown,
          analysisAt: '2026-05-18T08:05:00.000Z',
        }),
        maybeAutoDismissAnalysis: async params => {
          autoDismissCalls.push(params);
        },
        trackCompletedAnalysis: async params => {
          analyticsCalls.push(params);
        },
      })
    ).resolves.toEqual({ status: 'completed-finalized' });

    expect(updates).toHaveLength(0);
    expect(executes).toHaveLength(0);
    expect(transitionAnalysisCallbackLifecycle).toHaveBeenCalledWith(db, {
      findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      attemptToken: ATTEMPT_TOKEN,
      outcome: expect.objectContaining({
        type: 'completed',
        analysis: expect.objectContaining({
          rawMarkdown: '# Completed analysis',
          sandboxAnalysis: expect.objectContaining({ extractionStatus: 'succeeded' }),
        }),
      }),
    });
    expect(autoDismissCalls).toHaveLength(1);
    expect(analyticsCalls).toHaveLength(1);
  });

  it('treats already-terminal completed callback retries as read-only no-ops', async () => {
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                session_id: 'agent-123',
                cli_session_id: 'ses-123',
                ignored_reason: null,
                analysis_status: 'completed',
              },
            ],
          }),
        }),
      }),
    };
    const extractSandboxAnalysis = vi.fn();

    await expect(
      finalizeCompletedAnalysisCallback({
        db: db as never,
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        attemptToken: ATTEMPT_TOKEN,
        payload: {
          sessionId: 'session-123',
          cloudAgentSessionId: 'agent-123',
          executionId: 'exec-123',
          kiloSessionId: 'ses-123',
          status: 'completed',
          lastAssistantMessageText: '# Duplicate completion',
        },
        extractSandboxAnalysis,
      })
    ).resolves.toEqual({ status: 'already-terminal' });

    expect(extractSandboxAnalysis).not.toHaveBeenCalled();
    expect(transitionAnalysisCallbackLifecycle).not.toHaveBeenCalled();
  });

  it('delegates superseded completed callbacks to lifecycle settlement', async () => {
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                session_id: 'agent-123',
                cli_session_id: 'ses-123',
                ignored_reason: 'superseded:canonical-finding',
                analysis_status: 'running',
                claimToken: ATTEMPT_TOKEN,
              },
            ],
          }),
        }),
      }),
      update: () => ({ set: () => ({ where: async () => undefined }) }),
      execute: async () => ({ rows: [] }),
    };
    const extractSandboxAnalysis = vi.fn();

    await expect(
      finalizeCompletedAnalysisCallback({
        db: db as never,
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        attemptToken: ATTEMPT_TOKEN,
        payload: {
          sessionId: 'session-123',
          cloudAgentSessionId: 'agent-123',
          executionId: 'exec-123',
          kiloSessionId: 'ses-123',
          status: 'completed',
          lastAssistantMessageText: '# Superseded completion',
        },
        extractSandboxAnalysis,
      })
    ).resolves.toEqual({ status: 'superseded' });

    expect(extractSandboxAnalysis).not.toHaveBeenCalled();
    expect(transitionAnalysisCallbackLifecycle).toHaveBeenCalledWith(db, {
      findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      attemptToken: ATTEMPT_TOKEN,
      outcome: { type: 'superseded' },
    });
  });

  it.each([
    {
      read: null,
      calls: 3,
      status: 'result-missing',
      errorMessage: 'Analysis completed but callback result text was missing',
      failureCode: 'START_CALL_AMBIGUOUS',
    },
    {
      read: { kind: 'too_large' },
      calls: 1,
      status: 'result-too-large',
      errorMessage: 'Analysis completed but its result exceeded the read limit',
      failureCode: 'STATE_GUARD_REJECTED',
    },
    {
      read: { kind: 'refused' },
      calls: 1,
      status: 'result-refused',
      errorMessage: 'Analysis completed but its result was not authorized',
      failureCode: 'STATE_GUARD_REJECTED',
    },
  ] as const)(
    'settles and acknowledges a $status result using only the allowed reads',
    async fixture => {
      const findingUpdates: unknown[] = [];
      const queueTransitions: unknown[] = [];
      const db = {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => [
                {
                  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                  session_id: 'agent-123',
                  cli_session_id: 'ses-123',
                  ignored_reason: null,
                  analysis_status: 'running',
                  claimToken: ATTEMPT_TOKEN,
                },
              ],
            }),
          }),
        }),
        update: () => ({
          set: (values: unknown) => ({
            where: () => ({
              returning: async () => {
                findingUpdates.push(values);
                return [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }];
              },
            }),
          }),
        }),
        execute: async (statement: unknown) => {
          queueTransitions.push(statement);
          return { rows: [] };
        },
      };
      const read = vi.fn(async () => fixture.read);
      const ack = vi.fn();
      const retry = vi.fn();
      const payload = {
        sessionId: 'session-123',
        cloudAgentSessionId: 'agent-123',
        executionId: 'exec-123',
        kiloSessionId: 'ses-123',
        status: 'completed' as const,
      };
      const findingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const finalize = vi.fn(() =>
        finalizeCompletedAnalysisCallback({
          db: db as never,
          findingId,
          attemptToken: ATTEMPT_TOKEN,
          payload,
          fetchLatestAssistantText: read,
          extractSandboxAnalysis: async () => {
            throw new Error('A failed result must skip extraction');
          },
          sleep: async () => undefined,
        })
      );
      await consumeAnalysisCallbackBatch(
        {
          messages: [{ body: { findingId, attemptToken: ATTEMPT_TOKEN, payload }, ack, retry }],
        } as never,
        {} as CloudflareEnv,
        finalize
      );
      await expect(finalize.mock.results[0]?.value).resolves.toEqual({ status: fixture.status });
      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledTimes(fixture.calls);

      expect(findingUpdates).toHaveLength(0);
      expect(queueTransitions).toHaveLength(0);
      expect(transitionAnalysisCallbackLifecycle).toHaveBeenCalledWith(db, {
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        attemptToken: ATTEMPT_TOKEN,
        outcome: {
          type: 'failed',
          errorMessage: fixture.errorMessage,
          failureCode: fixture.failureCode,
        },
      });
    }
  );

  it('rejects completed callbacks before extraction when no active attempt exists', async () => {
    const extractSandboxAnalysis = vi.fn();
    const db = {
      select: vi
        .fn()
        .mockReturnValueOnce({
          from: () => ({
            where: () => ({
              limit: async () => [
                {
                  session_id: 'agent-123',
                  cli_session_id: 'ses-123',
                  ignored_reason: null,
                  analysis_status: 'running',
                },
              ],
            }),
          }),
        })
        .mockReturnValueOnce({
          from: () => ({
            where: () => ({
              limit: async () => [],
            }),
          }),
        }),
    };

    await expect(
      finalizeCompletedAnalysisCallback({
        db: db as never,
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        attemptToken: ATTEMPT_TOKEN,
        payload: {
          sessionId: 'session-123',
          cloudAgentSessionId: 'agent-123',
          executionId: 'exec-123',
          kiloSessionId: 'ses-123',
          status: 'completed',
          lastAssistantMessageText: '# Completed analysis',
        },
        extractSandboxAnalysis,
      })
    ).resolves.toEqual({ status: 'stale-attempt' });

    expect(extractSandboxAnalysis).not.toHaveBeenCalled();
    expect(transitionAnalysisCallbackLifecycle).not.toHaveBeenCalled();
  });
});

describe('sandbox extraction attempt checkpoints', () => {
  const findingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const completedPayload = {
    sessionId: 'session-123',
    cloudAgentSessionId: 'agent-123',
    executionId: 'exec-123',
    kiloSessionId: 'ses-123',
    status: 'completed' as const,
    lastAssistantMessageText: '# Completed analysis',
  };
  const succeededExtraction = (rawMarkdown: string) => ({
    isExploitable: false,
    extractionStatus: 'succeeded' as const,
    exploitabilityReasoning: 'No reachable usage',
    usageLocations: [],
    suggestedFix: 'Upgrade package',
    suggestedAction: 'dismiss' as const,
    summary: 'Not exploitable.',
    rawMarkdown,
    analysisAt: '2026-05-18T08:05:00.000Z',
  });
  const preloadedFinding = (analysis: unknown) =>
    ({
      finding: {
        id: findingId,
        session_id: 'agent-123',
        cli_session_id: 'ses-123',
        ignored_reason: null,
        analysis_status: 'running',
        analysis,
      },
      activeAttemptToken: ATTEMPT_TOKEN,
    }) as never;

  it('reuses a checkpointed extraction for the same attempt and raw markdown', async () => {
    const extraction = succeededExtraction('# Completed analysis');
    const extractSandboxAnalysis = vi.fn(async () => extraction);

    await expect(
      finalizeCompletedAnalysisCallback({
        db: {} as never,
        findingId,
        attemptToken: ATTEMPT_TOKEN,
        payload: completedPayload,
        preloaded: preloadedFinding({
          extractionAttempt: await hashToken(ATTEMPT_TOKEN),
          sandboxAnalysis: extraction,
          rawMarkdown: '# Completed analysis',
        }),
        extractSandboxAnalysis,
      })
    ).resolves.toEqual({ status: 'completed-finalized' });

    expect(extractSandboxAnalysis).not.toHaveBeenCalled();
    expect(persistSandboxAnalysisForAttempt).not.toHaveBeenCalled();
    const outcome = vi.mocked(transitionAnalysisCallbackLifecycle).mock.calls[0]?.[1].outcome;
    expect(outcome).toMatchObject({
      type: 'completed',
      analysis: { sandboxAnalysis: extraction, rawMarkdown: '# Completed analysis' },
    });
    expect(outcome?.type === 'completed' ? outcome.analysis : undefined).not.toHaveProperty(
      'extractionAttempt'
    );
  });

  it('checkpoints a successful extraction with the hashed attempt token', async () => {
    const extraction = succeededExtraction('# Completed analysis');

    await expect(
      finalizeCompletedAnalysisCallback({
        db: {} as never,
        findingId,
        attemptToken: ATTEMPT_TOKEN,
        payload: completedPayload,
        preloaded: preloadedFinding({}),
        extractSandboxAnalysis: vi.fn(async () => extraction),
      })
    ).resolves.toEqual({ status: 'completed-finalized' });

    expect(persistSandboxAnalysisForAttempt).toHaveBeenCalledWith(
      {},
      {
        findingId,
        attemptToken: ATTEMPT_TOKEN,
        extractionAttempt: await hashToken(ATTEMPT_TOKEN),
        sandboxAnalysis: extraction,
        rawMarkdown: '# Completed analysis',
      }
    );
  });

  it.each([
    ['attempt hash', { extractionAttempt: 'not-the-current-attempt' }],
    ['raw markdown', { extractionAttempt: 'current-attempt' }],
  ])('re-extracts when the cached %s does not match', async (caseName, override) => {
    const extraction = succeededExtraction('# Completed analysis');
    const extractSandboxAnalysis = vi.fn(async () => extraction);
    const cached = succeededExtraction(
      caseName === 'raw markdown' ? '# Previous analysis' : '# Completed analysis'
    );
    const extractionAttempt =
      override.extractionAttempt === 'current-attempt'
        ? await hashToken(ATTEMPT_TOKEN)
        : override.extractionAttempt;

    await expect(
      finalizeCompletedAnalysisCallback({
        db: {} as never,
        findingId,
        attemptToken: ATTEMPT_TOKEN,
        payload: completedPayload,
        preloaded: preloadedFinding({
          extractionAttempt,
          sandboxAnalysis: cached,
          rawMarkdown: '# Completed analysis',
        }),
        extractSandboxAnalysis,
      })
    ).resolves.toEqual({ status: 'completed-finalized' });

    expect(extractSandboxAnalysis).toHaveBeenCalledTimes(1);
    expect(persistSandboxAnalysisForAttempt).toHaveBeenCalledTimes(1);
  });

  it('does not persist or reuse failed extractions', async () => {
    const failedExtraction = {
      ...succeededExtraction('# Completed analysis'),
      extractionStatus: 'failed' as const,
    };

    await expect(
      finalizeCompletedAnalysisCallback({
        db: {} as never,
        findingId,
        attemptToken: ATTEMPT_TOKEN,
        payload: completedPayload,
        preloaded: preloadedFinding({}),
        extractSandboxAnalysis: vi.fn(async () => failedExtraction),
      })
    ).resolves.toEqual({ status: 'completed-finalized' });

    expect(persistSandboxAnalysisForAttempt).not.toHaveBeenCalled();
    expect(transitionAnalysisCallbackLifecycle).toHaveBeenCalledTimes(1);
  });

  it('finalizes immediately when checkpoint persistence fails and logs redacted diagnostics', async () => {
    const secretMarkdown = '# Private analysis with sensitive source details';
    const persistenceError = Object.assign(
      new Error(`Failed query: params: ${ATTEMPT_TOKEN}, ${secretMarkdown}`),
      { name: 'DrizzleQueryError', code: '23505' }
    );
    vi.mocked(persistSandboxAnalysisForAttempt).mockRejectedValueOnce(persistenceError);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let loggedCalls: unknown[][] = [];
    try {
      await expect(
        finalizeCompletedAnalysisCallback({
          db: {} as never,
          findingId,
          attemptToken: ATTEMPT_TOKEN,
          payload: completedPayload,
          preloaded: preloadedFinding({}),
          extractSandboxAnalysis: vi.fn(async () => succeededExtraction(secretMarkdown)),
        })
      ).resolves.toEqual({ status: 'completed-finalized' });
    } finally {
      loggedCalls = errorSpy.mock.calls.map(call => [...call]);
      errorSpy.mockRestore();
    }

    const logged = JSON.stringify(loggedCalls);
    expect(logged).not.toContain(ATTEMPT_TOKEN);
    expect(logged).not.toContain('Private analysis');
    expect(loggedCalls).toEqual([
      [
        'Security analysis callback sandbox extraction checkpoint failed',
        { findingId, exceptionName: 'DrizzleQueryError', errorCode: '23505' },
      ],
    ]);
    expect(persistSandboxAnalysisForAttempt).toHaveBeenCalledTimes(1);
    expect(transitionAnalysisCallbackLifecycle).toHaveBeenCalledTimes(1);
  });
});

describe('preloaded analysis callback state', () => {
  const findingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const finding = {
    id: findingId,
    session_id: 'agent-123',
    cli_session_id: 'ses-123',
    ignored_reason: null,
    analysis_status: 'running',
    owned_by_organization_id: null,
    owned_by_user_id: 'user-1',
    analysis: { triggeredByUserId: 'user-1' },
  } as never;
  const preloaded = { finding, activeAttemptToken: ATTEMPT_TOKEN };

  it('reuses preloaded finding and attempt state when finalizing a completed callback', async () => {
    const select = vi.fn();
    await expect(
      finalizeCompletedAnalysisCallback({
        db: { select } as never,
        findingId,
        attemptToken: ATTEMPT_TOKEN,
        payload: {
          sessionId: 'session-123',
          cloudAgentSessionId: 'agent-123',
          executionId: 'exec-123',
          kiloSessionId: 'ses-123',
          status: 'completed',
          lastAssistantMessageText: '# Completed analysis',
        },
        preloaded,
        extractSandboxAnalysis: async ({ rawMarkdown }) => ({
          isExploitable: false,
          extractionStatus: 'succeeded',
          exploitabilityReasoning: 'No reachable usage',
          usageLocations: [],
          suggestedFix: 'Upgrade package',
          suggestedAction: 'dismiss',
          summary: 'Not exploitable.',
          rawMarkdown,
          analysisAt: '2026-05-18T08:05:00.000Z',
        }),
      })
    ).resolves.toEqual({ status: 'completed-finalized' });
    expect(select).not.toHaveBeenCalled();
  });

  it('reuses preloaded finding and attempt state when finalizing a failed callback', async () => {
    const select = vi.fn();
    await expect(
      finalizeFailedAnalysisCallback({
        db: { select } as never,
        findingId,
        attemptToken: ATTEMPT_TOKEN,
        payload: failedPayload,
        preloaded,
      })
    ).resolves.toEqual({ status: 'failed-finalized' });
    expect(select).not.toHaveBeenCalled();
  });
});

describe('consumeAnalysisCallbackBatch', () => {
  const callbackBody = {
    findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    attemptToken: ATTEMPT_TOKEN,
    payload: {
      sessionId: 'session-123',
      cloudAgentSessionId: 'agent-123',
      executionId: 'exec-123',
      status: 'completed' as const,
      lastAssistantMessageText: '# Completed',
    },
  };
  const callbackEnv = {
    HYPERDRIVE: { connectionString: 'unused-database' },
  } as unknown as CloudflareEnv;

  function createCompletedCallbackDb() {
    return {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                id: callbackBody.findingId,
                session_id: 'agent-123',
                cli_session_id: 'ses-123',
                ignored_reason: null,
                analysis_status: 'running',
                claimToken: ATTEMPT_TOKEN,
                owned_by_organization_id: null,
                owned_by_user_id: 'user-1',
                analysis: { triggeredByUserId: 'user-1' },
              },
            ],
          }),
        }),
      }),
    };
  }

  function completedCallbackFinalizer(
    db: unknown,
    overrides: Partial<Parameters<typeof finalizeCompletedAnalysisCallback>[0]> = {}
  ) {
    return (params: {
      findingId: string;
      attemptToken?: string;
      payload: SecurityAnalysisCallbackPayload;
      ctx?: ExecutionContext;
    }) =>
      finalizeCompletedAnalysisCallback({
        db: db as never,
        findingId: params.findingId,
        attemptToken: params.attemptToken,
        payload: params.payload,
        ctx: params.ctx,
        extractSandboxAnalysis: async ({ rawMarkdown }) => ({
          isExploitable: false,
          extractionStatus: 'succeeded',
          exploitabilityReasoning: 'No reachable usage',
          usageLocations: [],
          suggestedFix: 'Upgrade package',
          suggestedAction: 'dismiss',
          summary: 'Not exploitable.',
          rawMarkdown,
          analysisAt: '2026-05-18T08:05:00.000Z',
        }),
        ...overrides,
      });
  }

  const completedPayload = {
    sessionId: 'session-123',
    cloudAgentSessionId: 'agent-123',
    executionId: 'exec-123',
    kiloSessionId: 'ses-123',
    status: 'completed' as const,
    lastAssistantMessageText: '# Completed analysis',
  };

  it('acknowledges callback messages after durable finalization succeeds', async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    const finalizeCallback = vi.fn().mockResolvedValue({ status: 'completed-finalized' });

    await consumeAnalysisCallbackBatch(
      { messages: [{ body: callbackBody, ack, retry }] } as never,
      {} as CloudflareEnv,
      finalizeCallback
    );

    expect(finalizeCallback).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('acknowledges callback messages while deferred follow-ups are still pending', async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    const waitUntil = vi.fn();
    const ctx = { waitUntil } as unknown as ExecutionContext;
    let released = false;
    let ackObservedPendingFollowUp = false;
    let releaseFollowUp!: () => void;
    const pendingFollowUp = new Promise<void>(resolve => {
      releaseFollowUp = resolve;
    });
    ack.mockImplementation(() => {
      ackObservedPendingFollowUp = !released;
    });
    const release = () => {
      released = true;
      releaseFollowUp();
    };
    const maybeAutoRemediate = vi.fn(async () => {});
    const finalizeCallback = completedCallbackFinalizer(createCompletedCallbackDb(), {
      maybeAutoDismissAnalysis: async () => {
        await pendingFollowUp;
      },
      maybeAutoRemediateAnalysis: maybeAutoRemediate,
      trackCompletedAnalysis: async () => {},
    });

    await consumeAnalysisCallbackBatch(
      {
        messages: [
          {
            body: callbackBody,
            ack,
            retry,
          },
        ],
      } as never,
      {} as CloudflareEnv,
      finalizeCallback,
      ctx
    );

    expect(ack).toHaveBeenCalledTimes(1);
    expect(ackObservedPendingFollowUp).toBe(true);
    expect(retry).not.toHaveBeenCalled();
    expect(waitUntil).toHaveBeenCalled();
    expect(maybeAutoRemediate).not.toHaveBeenCalled();

    release();
    await pendingFollowUp;
    await Promise.all(waitUntil.mock.calls.map(([task]) => task));
    expect(maybeAutoRemediate).toHaveBeenCalledTimes(1);
  });

  it('runs auto-dismiss before auto-remediate while tracking completion concurrently', async () => {
    const waitUntil = vi.fn();
    const ctx = { waitUntil } as unknown as ExecutionContext;
    const order: string[] = [];
    let releaseAutoDismiss!: () => void;
    const autoDismissGate = new Promise<void>(resolve => {
      releaseAutoDismiss = resolve;
    });
    const finalizePromise = finalizeCompletedAnalysisCallback({
      db: createCompletedCallbackDb() as never,
      findingId: callbackBody.findingId,
      attemptToken: ATTEMPT_TOKEN,
      payload: completedPayload,
      ctx,
      extractSandboxAnalysis: async ({ rawMarkdown }) => ({
        isExploitable: false,
        extractionStatus: 'succeeded',
        exploitabilityReasoning: 'No reachable usage',
        usageLocations: [],
        suggestedFix: 'Upgrade package',
        suggestedAction: 'dismiss',
        summary: 'Not exploitable.',
        rawMarkdown,
        analysisAt: '2026-05-18T08:05:00.000Z',
      }),
      maybeAutoDismissAnalysis: async () => {
        order.push('dismiss:start');
        await autoDismissGate;
        order.push('dismiss:end');
      },
      maybeAutoRemediateAnalysis: async () => {
        order.push('remediate');
      },
      trackCompletedAnalysis: async () => {
        order.push('track');
      },
    });
    await expect(finalizePromise).resolves.toEqual({ status: 'completed-finalized' });

    expect(order).toContain('track');
    expect(order).not.toContain('remediate');
    expect(waitUntil).toHaveBeenCalledTimes(3);

    releaseAutoDismiss();
    await Promise.all(waitUntil.mock.calls.map(([task]) => task));
    expect(order.indexOf('dismiss:end')).toBeLessThan(order.indexOf('remediate'));
  });

  it('catches deferred follow-up failures inside waitUntil tasks', async () => {
    const waitUntil = vi.fn();
    const ctx = { waitUntil } as unknown as ExecutionContext;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let tasks: Promise<void>[] = [];
    let errorCount = 0;

    try {
      await expect(
        finalizeCompletedAnalysisCallback({
          db: createCompletedCallbackDb() as never,
          findingId: callbackBody.findingId,
          attemptToken: ATTEMPT_TOKEN,
          payload: completedPayload,
          ctx,
          extractSandboxAnalysis: async ({ rawMarkdown }) => ({
            isExploitable: false,
            extractionStatus: 'succeeded',
            exploitabilityReasoning: 'No reachable usage',
            usageLocations: [],
            suggestedFix: 'Upgrade package',
            suggestedAction: 'dismiss',
            summary: 'Not exploitable.',
            rawMarkdown,
            analysisAt: '2026-05-18T08:05:00.000Z',
          }),
          maybeAutoDismissAnalysis: async () => {
            throw new Error('auto-dismiss failed');
          },
          maybeAutoRemediateAnalysis: async () => {
            throw new Error('auto-remediate failed');
          },
          trackCompletedAnalysis: async () => {
            throw new Error('tracking failed');
          },
        })
      ).resolves.toEqual({ status: 'completed-finalized' });
      tasks = waitUntil.mock.calls.map(([task]) => task);
      await expect(Promise.all(tasks)).resolves.toEqual([undefined, undefined, undefined]);
      errorCount = errorSpy.mock.calls.length;
    } finally {
      errorSpy.mockRestore();
    }

    expect(tasks).toHaveLength(3);
    expect(errorCount).toBe(3);
  });

  it('accepts legacy callback messages without an attempt token', async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    const finalizeCallback = vi.fn().mockResolvedValue({ status: 'completed-finalized' });
    const legacyBody = {
      findingId: callbackBody.findingId,
      payload: callbackBody.payload,
    };

    await consumeAnalysisCallbackBatch(
      { messages: [{ body: legacyBody, ack, retry }] } as never,
      {} as CloudflareEnv,
      finalizeCallback
    );

    expect(finalizeCallback).toHaveBeenCalledWith({
      env: {},
      findingId: callbackBody.findingId,
      attemptToken: undefined,
      payload: callbackBody.payload,
    });
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('retries callback messages when durable finalization throws', async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    const finalizeCallback = vi.fn().mockRejectedValue(new Error('retry callback'));

    await consumeAnalysisCallbackBatch(
      { messages: [{ body: callbackBody, ack, retry }] } as never,
      {} as CloudflareEnv,
      finalizeCallback
    );

    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('retries transient failures with safe structured diagnostics and no raw error text', async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const rawMessage = `temporary upstream failure ${ATTEMPT_TOKEN}`;
    const finalizeCallback = vi.fn().mockRejectedValue(new Error(rawMessage));
    let logged: unknown[][] = [];

    try {
      await consumeAnalysisCallbackBatch(
        { messages: [{ body: callbackBody, ack, retry }] } as never,
        {} as CloudflareEnv,
        finalizeCallback
      );
    } finally {
      logged = errorSpy.mock.calls.map(call => [...call]);
      errorSpy.mockRestore();
    }

    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(logged).toHaveLength(1);
    expect(logged[0]?.[0]).toBe('Security analysis callback failed');
    expect(logged[0]?.[1]).toEqual(
      expect.objectContaining({
        findingId: callbackBody.findingId,
        stage: 'callback_finalization',
        reason: 'unknown',
        retryable: true,
        action: 'retry',
        exceptionName: 'Error',
      })
    );
    expect(JSON.stringify(logged)).not.toContain(ATTEMPT_TOKEN);
    expect(JSON.stringify(logged)).not.toContain(rawMessage);
  });

  it('settles and acknowledges deterministic finalization failures instead of retrying them', async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const rawMessage = `analysis actor unavailable ${ATTEMPT_TOKEN}`;
    const waitUntil = vi.fn();
    const ctx = { waitUntil } as unknown as ExecutionContext;
    vi.mocked(transitionAnalysisCallbackLifecycle).mockResolvedValueOnce({ status: 'failed' });
    const finalizeCallback = vi
      .fn()
      .mockRejectedValue(
        new AnalysisCallbackFailureError('analysis_actor_unavailable', rawMessage)
      );
    let logged: unknown[][] = [];

    try {
      await consumeAnalysisCallbackBatch(
        { messages: [{ body: callbackBody, ack, retry }] } as never,
        callbackEnv,
        finalizeCallback,
        ctx
      );
    } finally {
      logged = errorSpy.mock.calls.map(call => [...call]);
      errorSpy.mockRestore();
    }

    expect(transitionAnalysisCallbackLifecycle).toHaveBeenCalledWith(expect.anything(), {
      findingId: callbackBody.findingId,
      attemptToken: ATTEMPT_TOKEN,
      outcome: {
        type: 'failed',
        errorMessage: 'Security analysis callback failed: analysis_actor_unavailable',
        failureCode: 'ACTOR_RESOLUTION_FAILED',
      },
    });
    expect(dispatchSecurityLifecycleEventForFinding).toHaveBeenCalledWith({
      env: callbackEnv,
      db: expect.anything(),
      findingId: callbackBody.findingId,
      event: 'analysis_failed',
      ctx,
    });
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(logged).toHaveLength(1);
    expect(logged[0]?.[0]).toBe('Security analysis callback failed');
    expect(logged[0]?.[1]).toEqual(
      expect.objectContaining({
        findingId: callbackBody.findingId,
        stage: 'callback_finalization',
        reason: 'analysis_actor_unavailable',
        retryable: false,
        action: 'ack',
        settlement: 'settled',
        exceptionName: 'AnalysisCallbackFailureError',
      })
    );
    expect(JSON.stringify(logged)).not.toContain(ATTEMPT_TOKEN);
    expect(JSON.stringify(logged)).not.toContain(rawMessage);
  });

  it('does not emit analysis_failed when deterministic settlement is superseded', async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    vi.mocked(transitionAnalysisCallbackLifecycle).mockResolvedValueOnce({ status: 'superseded' });
    const finalizeCallback = vi
      .fn()
      .mockRejectedValue(
        new AnalysisCallbackFailureError('analysis_actor_unavailable', 'actor missing')
      );
    let logged: unknown[][] = [];

    try {
      await consumeAnalysisCallbackBatch(
        { messages: [{ body: callbackBody, ack, retry }] } as never,
        callbackEnv,
        finalizeCallback
      );
    } finally {
      logged = errorSpy.mock.calls.map(call => [...call]);
      errorSpy.mockRestore();
    }

    expect(dispatchSecurityLifecycleEventForFinding).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(logged[0]?.[1]).toEqual(
      expect.objectContaining({
        reason: 'analysis_actor_unavailable',
        action: 'ack',
        settlement: 'settled',
      })
    );
  });

  it('settles configuration failures with an invalid config code before acking', async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const finalizeCallback = vi
      .fn()
      .mockRejectedValue(new Error('NEXTAUTH_SECRET is not configured'));
    let logged: unknown[][] = [];

    try {
      await consumeAnalysisCallbackBatch(
        { messages: [{ body: callbackBody, ack, retry }] } as never,
        callbackEnv,
        finalizeCallback
      );
    } finally {
      logged = errorSpy.mock.calls.map(call => [...call]);
      errorSpy.mockRestore();
    }

    expect(transitionAnalysisCallbackLifecycle).toHaveBeenCalledWith(expect.anything(), {
      findingId: callbackBody.findingId,
      attemptToken: ATTEMPT_TOKEN,
      outcome: {
        type: 'failed',
        errorMessage: 'Security analysis callback failed: configuration_error',
        failureCode: 'INVALID_CONFIG',
      },
    });
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(logged[0]?.[1]).toEqual(
      expect.objectContaining({
        reason: 'configuration_error',
        retryable: false,
        action: 'ack',
        settlement: 'settled',
      })
    );
  });

  it('retries deterministic failures when terminal settlement fails', async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    vi.mocked(transitionAnalysisCallbackLifecycle).mockRejectedValueOnce(
      new Error('settlement read failed')
    );
    const finalizeCallback = vi
      .fn()
      .mockRejectedValue(
        new AnalysisCallbackFailureError('analysis_actor_unavailable', 'actor missing')
      );
    let logged: unknown[][] = [];

    try {
      await consumeAnalysisCallbackBatch(
        { messages: [{ body: callbackBody, ack, retry }] } as never,
        callbackEnv,
        finalizeCallback
      );
    } finally {
      logged = errorSpy.mock.calls.map(call => [...call]);
      errorSpy.mockRestore();
    }

    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
    expect(logged.map(call => call[0])).toContain(
      'Security analysis callback failure settlement failed'
    );
    expect(logged[0]?.[1]).toEqual(
      expect.objectContaining({
        findingId: callbackBody.findingId,
        retryable: true,
        action: 'retry',
      })
    );
  });

  it('acknowledges deterministic failures when settlement fails deterministically', async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    vi.mocked(transitionAnalysisCallbackLifecycle).mockRejectedValueOnce(
      new Error('Security analysis finding has no audit owner')
    );
    const finalizeCallback = vi
      .fn()
      .mockRejectedValue(
        new AnalysisCallbackFailureError('analysis_actor_unavailable', 'actor missing')
      );
    let logged: unknown[][] = [];

    try {
      await consumeAnalysisCallbackBatch(
        { messages: [{ body: callbackBody, ack, retry }] } as never,
        callbackEnv,
        finalizeCallback
      );
    } finally {
      logged = errorSpy.mock.calls.map(call => [...call]);
      errorSpy.mockRestore();
    }

    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(logged[0]?.[0]).toBe('Security analysis callback failure settlement failed');
    expect(logged[0]?.[1]).toEqual(
      expect.objectContaining({
        findingId: callbackBody.findingId,
        reason: 'audit_invariant_violation',
        retryable: false,
        action: 'ack',
      })
    );
    expect(logged[1]?.[1]).toEqual(
      expect.objectContaining({
        findingId: callbackBody.findingId,
        reason: 'analysis_actor_unavailable',
        retryable: false,
        action: 'ack',
      })
    );
  });

  it('acknowledges deterministic failures when the database binding is missing', async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const finalizeCallback = vi
      .fn()
      .mockRejectedValue(
        new AnalysisCallbackFailureError('analysis_actor_unavailable', 'actor missing')
      );
    let logged: unknown[][] = [];

    try {
      await consumeAnalysisCallbackBatch(
        { messages: [{ body: callbackBody, ack, retry }] } as never,
        {} as CloudflareEnv,
        finalizeCallback
      );
    } finally {
      logged = errorSpy.mock.calls.map(call => [...call]);
      errorSpy.mockRestore();
    }

    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(logged[0]?.[0]).toBe('Security analysis callback failure settlement failed');
    expect(logged[0]?.[1]).toEqual(
      expect.objectContaining({
        findingId: callbackBody.findingId,
        reason: 'configuration_error',
        retryable: false,
        action: 'ack',
      })
    );
    expect(JSON.stringify(logged)).not.toContain('unused-database');
  });
});

describe('classifyAnalysisCallbackError', () => {
  it('classifies wrapped SQLSTATE classes into deterministic and transient diagnostics', () => {
    const uniqueViolation = Object.assign(new Error('duplicate key'), {
      name: 'PostgresError',
      code: '23505',
    });
    const wrapped = new Error('query failed', { cause: uniqueViolation });

    expect(classifyAnalysisCallbackError(wrapped, 'callback_finalization')).toEqual({
      stage: 'callback_finalization',
      reason: 'database_rejected',
      retryable: false,
      exceptionName: 'Error',
      errorCode: '23505',
    });

    const connectionFailure = Object.assign(new Error('connection lost'), {
      name: 'PostgresError',
      code: '08006',
    });
    expect(classifyAnalysisCallbackError(connectionFailure, 'attempt_verification')).toEqual({
      stage: 'attempt_verification',
      reason: 'database_transient',
      retryable: true,
      exceptionName: 'PostgresError',
      errorCode: '08006',
    });

    const statementTimeout = Object.assign(new Error('canceling statement'), {
      name: 'PostgresError',
      code: '57014',
    });
    expect(classifyAnalysisCallbackError(statementTimeout, 'callback_finalization')).toEqual({
      stage: 'callback_finalization',
      reason: 'timeout',
      retryable: true,
      exceptionName: 'PostgresError',
      errorCode: '57014',
    });
  });

  it('uses SecretUnavailableError retryability and reason as a bounded code', () => {
    expect(
      classifyAnalysisCallbackError(new SecretUnavailableError('denied'), 'callback_finalization')
    ).toEqual({
      stage: 'callback_finalization',
      reason: 'secret_unavailable',
      retryable: false,
      exceptionName: 'SecretUnavailableError',
      errorCode: 'denied',
    });

    expect(
      classifyAnalysisCallbackError(
        new SecretUnavailableError('unavailable'),
        'callback_finalization'
      )
    ).toEqual({
      stage: 'callback_finalization',
      reason: 'secret_unavailable',
      retryable: true,
      exceptionName: 'SecretUnavailableError',
      errorCode: 'unavailable',
    });
  });

  it('classifies validation, upstream HTTP, timeout, and unknown errors', () => {
    let zodError: unknown;
    try {
      SecurityAnalysisCallbackPayloadSchema.parse({});
    } catch (error) {
      zodError = error;
    }
    expect(classifyAnalysisCallbackError(zodError, 'attempt_verification')).toMatchObject({
      reason: 'validation_failed',
      retryable: false,
      exceptionName: 'ZodError',
    });
    expect(classifyAnalysisCallbackError(zodError, 'callback_finalization')).toMatchObject({
      reason: 'validation_failed',
      retryable: false,
      exceptionName: 'ZodError',
    });

    expect(
      classifyAnalysisCallbackError(
        new SessionIngestHttpError('Session ingest export failed with 403', 403),
        'callback_finalization'
      )
    ).toMatchObject({
      reason: 'upstream_permanent',
      retryable: false,
      httpStatus: 403,
    });

    expect(
      classifyAnalysisCallbackError(
        new SessionIngestHttpError('Session ingest result read failed with 503', 503),
        'callback_finalization'
      )
    ).toMatchObject({
      reason: 'upstream_transient',
      retryable: true,
      httpStatus: 503,
    });

    const upstreamValidation = new UpstreamResponseValidationError(
      'Session ingest response failed validation',
      { cause: zodError }
    );
    expect(
      classifyAnalysisCallbackError(upstreamValidation, 'callback_finalization')
    ).toMatchObject({
      reason: 'upstream_transient',
      retryable: true,
      exceptionName: 'UpstreamResponseValidationError',
    });

    const wrapper = new Error(
      'Failed query: update security_findings set analysis = $1 params: ["HTTP 403 status 404 failed with 403"]',
      {
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      }
    );
    expect(classifyAnalysisCallbackError(wrapper, 'callback_finalization')).toMatchObject({
      reason: 'network_error',
      retryable: true,
      exceptionName: 'Error',
      errorCode: 'ECONNRESET',
    });
    expect(classifyAnalysisCallbackError(wrapper, 'callback_finalization')).not.toHaveProperty(
      'httpStatus'
    );

    const timeout = Object.assign(new Error('socket timed out'), { name: 'TimeoutError' });
    expect(classifyAnalysisCallbackError(timeout, 'attempt_verification')).toMatchObject({
      stage: 'attempt_verification',
      reason: 'timeout',
      retryable: true,
      exceptionName: 'TimeoutError',
    });

    expect(
      classifyAnalysisCallbackError(new Error('unclassified'), 'callback_finalization')
    ).toMatchObject({ reason: 'unknown', retryable: true, exceptionName: 'Error' });
  });

  it.each([
    'NEXTAUTH_SECRET is not configured',
    'CALLBACK_TOKEN_SECRET is not configured',
    'INTERNAL_API_SECRET is not configured',
    'STS_BROKER_CALLER_HMAC_KEY is missing',
    'STS_BROKER_CALLER_HMAC_KEY is malformed',
  ])('classifies deterministic configuration failure %s', message => {
    expect(
      classifyAnalysisCallbackError(new Error(message), 'callback_finalization')
    ).toMatchObject({
      reason: 'configuration_error',
      retryable: false,
    });
  });

  it('classifies every owner-provided configuration message as non-retryable', () => {
    const messages = [
      ...Object.values(BROKER_PROOF_CONFIG_ERROR_MESSAGES),
      ...Object.values(WORKER_SECRETS_CONFIG_ERROR_MESSAGES),
      ...Object.values(SECURITY_AUTO_ANALYSIS_SECRET_CONFIG_ERROR_MESSAGES),
      legacyBindingNotConfiguredMessage('NEXTAUTH_SECRET'),
      legacyBindingNotConfiguredMessage('CALLBACK_TOKEN_SECRET'),
      legacyBindingNotConfiguredMessage('INTERNAL_API_SECRET'),
      'database_not_configured',
    ];
    for (const message of messages) {
      expect(classifyAnalysisCallbackError(new Error(message), 'callback_finalization')).toEqual({
        stage: 'callback_finalization',
        reason: 'configuration_error',
        retryable: false,
        exceptionName: 'Error',
      });
    }
  });

  it('classifies structured broker proof errors with their bounded codes', () => {
    const codes: BrokerProofConfigErrorCode[] = [
      'BROKER_PROOF_KEY_MISSING',
      'BROKER_PROOF_KEY_MALFORMED',
      'BROKER_PROOF_CALLER_INVALID',
      'BROKER_PROOF_ENVIRONMENT_INVALID',
    ];
    for (const code of codes) {
      expect(
        classifyAnalysisCallbackError(new BrokerProofConfigError(code), 'callback_finalization')
      ).toEqual({
        stage: 'callback_finalization',
        reason: 'configuration_error',
        retryable: false,
        exceptionName: 'BrokerProofConfigError',
        errorCode: code,
      });
    }
  });

  it('classifies structured worker secrets config errors with their bounded codes', () => {
    const codes = ['STS_BINDING_MISSING', 'BROKER_PROOF_MISMATCH'] as const;
    for (const code of codes) {
      expect(
        classifyAnalysisCallbackError(new WorkerSecretsConfigError(code), 'callback_finalization')
      ).toEqual({
        stage: 'callback_finalization',
        reason: 'configuration_error',
        retryable: false,
        exceptionName: 'WorkerSecretsConfigError',
        errorCode: code,
      });
    }
  });
});

describe('finalizeFailedAnalysisCallback', () => {
  it('treats already-terminal failed callback retries as read-only no-ops', async () => {
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                session_id: 'agent-123',
                cli_session_id: null,
                ignored_reason: null,
                analysis_status: 'failed',
                analysis_error: 'upstream 503',
              },
            ],
          }),
        }),
      }),
    };

    await expect(
      finalizeFailedAnalysisCallback({
        db: db as never,
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        attemptToken: ATTEMPT_TOKEN,
        payload: failedPayload,
      })
    ).resolves.toEqual({ status: 'already-terminal' });

    expect(transitionAnalysisCallbackLifecycle).not.toHaveBeenCalled();
  });

  it('delegates superseded failed callbacks to lifecycle settlement', async () => {
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                session_id: 'agent-123',
                cli_session_id: null,
                ignored_reason: 'superseded:canonical-finding',
                analysis_status: 'running',
                claimToken: ATTEMPT_TOKEN,
              },
            ],
          }),
        }),
      }),
      update: () => ({ set: () => ({ where: async () => undefined }) }),
      execute: async () => ({ rows: [] }),
    };

    await expect(
      finalizeFailedAnalysisCallback({
        db: db as never,
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        attemptToken: ATTEMPT_TOKEN,
        payload: failedPayload,
      })
    ).resolves.toEqual({ status: 'superseded' });

    expect(transitionAnalysisCallbackLifecycle).toHaveBeenCalledWith(db, {
      findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      attemptToken: ATTEMPT_TOKEN,
      outcome: { type: 'superseded' },
    });
  });

  it('writes terminal failed finding and queue state for retry-classified callbacks', async () => {
    const findingUpdates: unknown[] = [];
    const queueTransitions: unknown[] = [];
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                session_id: 'agent-123',
                cli_session_id: null,
                ignored_reason: null,
                analysis_status: 'running',
                claimToken: ATTEMPT_TOKEN,
              },
            ],
          }),
        }),
      }),
      update: () => ({
        set: (values: unknown) => ({
          where: () => ({
            returning: async () => {
              findingUpdates.push(values);
              return [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }];
            },
          }),
        }),
      }),
      execute: async (statement: unknown) => {
        queueTransitions.push(statement);
        return { rows: [] };
      },
    };

    await expect(
      finalizeFailedAnalysisCallback({
        db: db as never,
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        attemptToken: ATTEMPT_TOKEN,
        payload: failedPayload,
      })
    ).resolves.toEqual({ status: 'failed-finalized' });
    expect(findingUpdates).toHaveLength(0);
    expect(queueTransitions).toHaveLength(0);
    expect(transitionAnalysisCallbackLifecycle).toHaveBeenCalledWith(db, {
      findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      attemptToken: ATTEMPT_TOKEN,
      outcome: {
        type: 'failed',
        errorMessage: 'upstream 503',
        failureCode: 'UPSTREAM_5XX',
      },
    });
  });

  it('persists a valid structured safe message instead of the raw legacy error', async () => {
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                session_id: 'agent-123',
                cli_session_id: null,
                ignored_reason: null,
                analysis_status: 'running',
                claimToken: ATTEMPT_TOKEN,
              },
            ],
          }),
        }),
      }),
    };

    await expect(
      finalizeFailedAnalysisCallback({
        db: db as never,
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        attemptToken: ATTEMPT_TOKEN,
        payload: {
          ...failedPayload,
          errorMessage: 'legacy raw token=secret',
          failure: {
            stage: 'pre_dispatch',
            code: 'workspace_setup_failed',
            subtype: 'git_clone_timeout',
            message: 'Repository clone timed out',
          },
        },
      })
    ).resolves.toEqual({ status: 'failed-finalized' });

    expect(transitionAnalysisCallbackLifecycle).toHaveBeenCalledWith(db, {
      findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      attemptToken: ATTEMPT_TOKEN,
      outcome: {
        type: 'failed',
        errorMessage: 'Repository clone timed out',
        failureCode: 'NETWORK_TIMEOUT',
      },
    });
    expect(
      JSON.stringify(vi.mocked(transitionAnalysisCallbackLifecycle).mock.calls.at(-1))
    ).not.toContain('token=secret');
  });

  it('resolves the active claim token for legacy failed callback messages', async () => {
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                session_id: 'agent-123',
                cli_session_id: null,
                ignored_reason: null,
                analysis_status: 'running',
                claimToken: ATTEMPT_TOKEN,
              },
            ],
          }),
        }),
      }),
    };

    await expect(
      finalizeFailedAnalysisCallback({
        db: db as never,
        findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        payload: failedPayload,
      })
    ).resolves.toEqual({ status: 'failed-finalized' });

    expect(transitionAnalysisCallbackLifecycle).toHaveBeenCalledWith(db, {
      findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      attemptToken: ATTEMPT_TOKEN,
      outcome: {
        type: 'failed',
        errorMessage: 'upstream 503',
        failureCode: 'UPSTREAM_5XX',
      },
    });
  });
});

describe('SecurityAnalysisCallbackPayloadSchema', () => {
  it('accepts structured failure payloads and completed callbacks without failure', () => {
    expect(
      SecurityAnalysisCallbackPayloadSchema.safeParse({
        ...failedPayload,
        failure: {
          stage: 'pre_dispatch',
          code: 'workspace_setup_failed',
          subtype: 'git_clone_timeout',
          attempts: 2,
          message: 'Repository clone timed out',
        },
      }).success
    ).toBe(true);
    expect(
      SecurityAnalysisCallbackPayloadSchema.safeParse({
        ...failedPayload,
        status: 'completed',
        errorMessage: undefined,
      }).success
    ).toBe(true);
  });

  it.each([
    { failure: { code: 'future_failure_code' } },
    { failure: { subtype: 'unknown_workspace_failure' } },
    { failure: { extra: true } },
    { failure: { attempts: -1 } },
    { failure: { message: 'x'.repeat(4_097) } },
  ])('discards incompatible failure while retaining the legacy payload: %o', extension => {
    expect(SecurityAnalysisCallbackPayloadSchema.parse({ ...failedPayload, ...extension })).toEqual(
      {
        ...failedPayload,
        failure: undefined,
      }
    );
  });
});

describe('mapAnalysisCallbackFailure', () => {
  it('maps interrupted callbacks to state guard rejection', () => {
    expect(
      mapAnalysisCallbackFailure({ status: 'interrupted', errorMessage: 'cancelled' })
    ).toEqual({
      errorMessage: 'Analysis interrupted: cancelled',
      failureCode: 'STATE_GUARD_REJECTED',
    });
  });

  it('prefers structured timeout classification and message', () => {
    expect(
      mapAnalysisCallbackFailure({
        ...failedPayload,
        errorMessage: 'legacy upstream 503',
        failure: {
          stage: 'pre_dispatch',
          code: 'workspace_setup_failed',
          subtype: 'git_clone_timeout',
          message: 'Repository clone timed out',
        },
      })
    ).toEqual({
      errorMessage: 'Repository clone timed out',
      failureCode: 'NETWORK_TIMEOUT',
    });
  });

  it('preserves legacy text classification when failure is absent', () => {
    expect(mapAnalysisCallbackFailure(failedPayload)).toEqual({
      errorMessage: 'upstream 503',
      failureCode: 'UPSTREAM_5XX',
    });
  });

  it.each([
    ['upstream 503 timed out', 'NETWORK_TIMEOUT'],
    ['Upstream 5XX TIMEOUT', 'NETWORK_TIMEOUT'],
    ['request timeout', 'NETWORK_TIMEOUT'],
    ['request timed out', 'NETWORK_TIMEOUT'],
    ['request failed with 502', 'UPSTREAM_5XX'],
    ['request failed with 503', 'UPSTREAM_5XX'],
    ['request failed with 504', 'UPSTREAM_5XX'],
    ['request failed with 5xx', 'UPSTREAM_5XX'],
    ['upstream failure', 'UPSTREAM_5XX'],
  ] as const)('classifies callback message %s as %s', (errorMessage, failureCode) => {
    expect(mapAnalysisCallbackFailure({ status: 'failed', errorMessage }).failureCode).toBe(
      failureCode
    );
  });

  it.each([
    [undefined, undefined],
    ['', undefined],
    ['operation timeout', 'NETWORK_TIMEOUT'],
    ['request timed out', 'NETWORK_TIMEOUT'],
    ['upstream 503 timed out', 'NETWORK_TIMEOUT'],
    ['HTTP 502', 'UPSTREAM_5XX'],
    ['HTTP 503', 'UPSTREAM_5XX'],
    ['HTTP 504', 'UPSTREAM_5XX'],
    ['Upstream 5XX error', 'UPSTREAM_5XX'],
    ['upstream failure', 'UPSTREAM_5XX'],
    ['permission denied', undefined],
  ] as const)('shared classifier maps %s to %s', (message, failureCode) => {
    expect(classifyAnalysisFailureMessage(message)).toBe(failureCode);
  });
});

describe('resolveAnalysisCallbackPrelude', () => {
  const findingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const baseFinding = {
    id: findingId,
    session_id: 'agent-123',
    cli_session_id: 'ses-123',
    ignored_reason: null,
    analysis_status: 'running',
    owned_by_organization_id: null,
    owned_by_user_id: 'user-1',
    analysis: { triggeredByUserId: 'user-1' },
  };
  it('returns missing when the finding cannot be loaded', async () => {
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [],
          }),
        }),
      }),
    };

    await expect(
      resolveAnalysisCallbackPrelude({
        db: db as never,
        findingId,
        payload: failedPayload,
      })
    ).resolves.toEqual({ status: 'missing' });
    expect(transitionAnalysisCallbackLifecycle).not.toHaveBeenCalled();
  });

  it('reuses preloaded finding and attempt state without querying the database', async () => {
    const select = vi.fn();
    const result = await resolveAnalysisCallbackPrelude({
      db: { select } as never,
      findingId,
      attemptToken: ATTEMPT_TOKEN,
      payload: failedPayload,
      preloaded: {
        finding: baseFinding as never,
        activeAttemptToken: ATTEMPT_TOKEN,
      },
    });

    expect(select).not.toHaveBeenCalled();
    expect(result).toEqual({
      status: 'process',
      finding: baseFinding,
      attemptToken: ATTEMPT_TOKEN,
    });
  });

  it('returns stale-attempt when an active finding has no attempt token', async () => {
    await expect(
      resolveAnalysisCallbackPrelude({
        db: { select: vi.fn() } as never,
        findingId,
        payload: failedPayload,
        preloaded: {
          finding: baseFinding as never,
          activeAttemptToken: null,
        },
      })
    ).resolves.toEqual({ status: 'stale-attempt' });
    expect(transitionAnalysisCallbackLifecycle).not.toHaveBeenCalled();
  });

  it('treats already-terminal callbacks as read-only and settles superseded dispositions only with an attempt token', async () => {
    await expect(
      resolveAnalysisCallbackPrelude({
        db: { select: vi.fn() } as never,
        findingId,
        attemptToken: ATTEMPT_TOKEN,
        payload: failedPayload,
        preloaded: {
          finding: { ...baseFinding, analysis_status: 'failed' } as never,
          activeAttemptToken: ATTEMPT_TOKEN,
        },
      })
    ).resolves.toEqual({ status: 'already-terminal' });
    expect(transitionAnalysisCallbackLifecycle).not.toHaveBeenCalled();

    await expect(
      resolveAnalysisCallbackPrelude({
        db: { select: vi.fn() } as never,
        findingId,
        payload: failedPayload,
        preloaded: {
          finding: { ...baseFinding, analysis_status: 'completed' } as never,
          activeAttemptToken: null,
        },
      })
    ).resolves.toEqual({ status: 'already-terminal' });
    expect(transitionAnalysisCallbackLifecycle).not.toHaveBeenCalled();

    await expect(
      resolveAnalysisCallbackPrelude({
        db: { select: vi.fn() } as never,
        findingId,
        attemptToken: ATTEMPT_TOKEN,
        payload: failedPayload,
        preloaded: {
          finding: { ...baseFinding, ignored_reason: 'superseded:commit' } as never,
          activeAttemptToken: ATTEMPT_TOKEN,
        },
      })
    ).resolves.toEqual({ status: 'superseded' });
    expect(transitionAnalysisCallbackLifecycle).toHaveBeenCalledWith(expect.anything(), {
      findingId,
      attemptToken: ATTEMPT_TOKEN,
      outcome: { type: 'superseded' },
    });

    vi.mocked(transitionAnalysisCallbackLifecycle).mockClear();
    await expect(
      resolveAnalysisCallbackPrelude({
        db: { select: vi.fn() } as never,
        findingId,
        payload: failedPayload,
        preloaded: {
          finding: {
            ...baseFinding,
            analysis_status: 'completed',
            ignored_reason: 'superseded:commit',
          } as never,
          activeAttemptToken: null,
        },
      })
    ).resolves.toEqual({ status: 'superseded' });
    expect(transitionAnalysisCallbackLifecycle).not.toHaveBeenCalled();
  });
});
