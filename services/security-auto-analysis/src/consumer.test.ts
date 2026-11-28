import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkerDb } from '@kilocode/db/client';
import { transitionAnalysisStartLifecycle } from './analysis-start-lifecycle.js';
import {
  claimRowsForOwner,
  clearOwnerActorResolutionFailure,
  getSecurityFindingById,
  resolveAutoAnalysisActor,
  updateQueueFromPending,
} from './db/queries.js';
import { InsufficientCreditsError, startSecurityAnalysis } from './launch.js';
import { consumeOwnerBatch } from './consumer.js';
import { logger } from './logger.js';

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(),
}));
vi.mock('./analysis-start-lifecycle.js', () => ({
  transitionAnalysisStartLifecycle: vi.fn(),
}));
vi.mock('./db/queries.js', () => ({
  claimRowsForOwner: vi.fn(),
  clearOwnerActorResolutionFailure: vi.fn(),
  getSecurityFindingById: vi.fn(),
  markOwnerActorResolutionFailure: vi.fn(),
  markOwnerCreditFailure: vi.fn(),
  resolveAutoAnalysisActor: vi.fn(),
  updateQueueFromPending: vi.fn(),
}));
vi.mock('./launch.js', () => ({
  InsufficientCreditsError: class InsufficientCreditsError extends Error {},
  startSecurityAnalysis: vi.fn(),
}));

const findingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const queueRowId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const userId = 'user-123';

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getWorkerDb).mockReturnValue({} as never);
  vi.mocked(claimRowsForOwner).mockResolvedValue({
    rows: [
      {
        id: queueRowId,
        finding_id: findingId,
        claim_token: 'scheduled-claim-token',
        attempt_count: 0,
        owned_by_organization_id: null,
        owned_by_user_id: userId,
      },
    ],
    config: {
      analysis_mode: 'auto',
      auto_analysis_enabled: true,
      auto_analysis_min_severity: 'high',
      auto_analysis_include_existing: true,
    },
    isAgentEnabled: true,
    autoAnalysisEnabledAt: '2026-05-19T08:00:00.000Z',
    blocked: false,
  } as never);
  vi.mocked(getSecurityFindingById).mockResolvedValue({
    id: findingId,
    created_at: '2026-05-19T08:01:00.000Z',
    status: 'open',
    severity: 'high',
    repo_full_name: 'kilo/repo',
    platform_integration_id: 'integration-a',
  } as never);
  vi.mocked(resolveAutoAnalysisActor).mockResolvedValue({
    user: { id: userId, api_token_pepper: null },
    mode: 'owner',
  });
  vi.mocked(clearOwnerActorResolutionFailure).mockResolvedValue(undefined);
  vi.mocked(updateQueueFromPending).mockResolvedValue({ updated: true, attemptCount: 1 });
  vi.mocked(transitionAnalysisStartLifecycle).mockResolvedValue({ transitioned: true });
  vi.mocked(startSecurityAnalysis).mockResolvedValue({ started: true, triageOnly: false });
});

describe('consumeOwnerBatch scheduled lifecycle handoff', () => {
  it('passes the claimed queue row into launch and leaves running settlement to the lifecycle module', async () => {
    const getTokenForRepo = vi.fn(async () => ({ success: true, token: 'github-token' }));
    const message = {
      body: {
        ownerType: 'user',
        ownerId: userId,
        dispatchId: 'dispatch-123',
        enqueuedAt: '2026-05-19T08:00:00.000Z',
      },
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    };

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://example' },
        NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
        INTERNAL_API_SECRET: { get: async () => 'internal-api-secret' },
        CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        GIT_TOKEN_SERVICE: {
          getTokenForRepo,
        },
      } as unknown as CloudflareEnv
    );

    expect(startSecurityAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({
        callbackTokenSecret: 'callback-token-secret',
        lifecycleClaim: {
          source: 'scheduled',
          findingId,
          queueRowId,
          claimToken: 'scheduled-claim-token',
        },
      })
    );
    expect(getTokenForRepo).toHaveBeenCalledWith(
      expect.objectContaining({ expectedIntegrationId: 'integration-a' })
    );
    expect(updateQueueFromPending).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('settles retryable scheduled start failures through lifecycle instead of queue-only updates', async () => {
    vi.mocked(startSecurityAnalysis).mockResolvedValue({
      started: false,
      error: 'prepareSession timed out',
      failureNeedsLifecycleTransition: true,
    });
    const message = {
      body: {
        ownerType: 'user',
        ownerId: userId,
        dispatchId: 'dispatch-456',
        enqueuedAt: '2026-05-19T08:00:00.000Z',
      },
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    };

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://example' },
        NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
        INTERNAL_API_SECRET: { get: async () => 'internal-api-secret' },
        CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        GIT_TOKEN_SERVICE: {
          getTokenForRepo: async () => ({ success: true, token: 'github-token' }),
        },
      } as unknown as CloudflareEnv
    );

    expect(transitionAnalysisStartLifecycle).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        claim: {
          source: 'scheduled',
          findingId,
          queueRowId,
          claimToken: 'scheduled-claim-token',
        },
        outcome: expect.objectContaining({
          type: 'start-failed',
          errorMessage: 'prepareSession timed out',
          queueStatus: 'queued',
          failureCode: 'NETWORK_TIMEOUT',
          incrementAttempt: true,
          nextRetryAt: expect.any(String),
        }),
      })
    );
    expect(updateQueueFromPending).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('retries a failed recovery write without logging the database diagnostic', async () => {
    const diagnostic = new Error('database write failed; fixture parameter: scheduled-claim-token');
    vi.mocked(startSecurityAnalysis).mockResolvedValue({
      started: false,
      error: 'prepareSession timed out',
      failureNeedsLifecycleTransition: true,
    });
    vi.mocked(transitionAnalysisStartLifecycle).mockRejectedValue(diagnostic);
    vi.mocked(updateQueueFromPending).mockRejectedValue(diagnostic);
    const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const message = {
      body: {
        ownerType: 'user',
        ownerId: userId,
        dispatchId: 'dispatch-failed-recovery',
        enqueuedAt: '2026-05-19T08:00:00.000Z',
      },
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    };

    try {
      await consumeOwnerBatch(
        { queue: 'security-auto-analysis-owner', messages: [message] } as never,
        {
          HYPERDRIVE: { connectionString: 'postgres://example' },
          NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
          INTERNAL_API_SECRET: { get: async () => 'internal-api-secret' },
          CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
          GIT_TOKEN_SERVICE: {
            getTokenForRepo: async () => ({ success: true, token: 'github-token' }),
          },
        } as unknown as CloudflareEnv
      );
      expect(updateQueueFromPending).toHaveBeenCalledOnce();
      expect(message.ack).not.toHaveBeenCalled();
      expect(message.retry).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledWith(
        'Failed processing owner queue message',
        expect.objectContaining({ error: 'owner_processing_failed' })
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain('scheduled-claim-token');
    } finally {
      log.mockRestore();
    }
  });

  it('requeues a declared temporary precondition start failure', async () => {
    vi.mocked(startSecurityAnalysis).mockResolvedValue({
      started: false,
      error: 'Cloud Agent credit admission returned HTTP 503',
      failureNeedsLifecycleTransition: true,
      failureCode: 'REQUEUE_TEMPORARY_PRECONDITION',
    });
    const message = {
      body: {
        ownerType: 'user',
        ownerId: userId,
        dispatchId: 'dispatch-requeue',
        enqueuedAt: '2026-05-19T08:00:00.000Z',
      },
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    };

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://example' },
        NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
        INTERNAL_API_SECRET: { get: async () => 'internal-api-secret' },
        CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        GIT_TOKEN_SERVICE: {
          getTokenForRepo: async () => ({ success: true, token: 'github-token' }),
        },
      } as unknown as CloudflareEnv
    );

    expect(transitionAnalysisStartLifecycle).toHaveBeenCalledTimes(1);
    expect(transitionAnalysisStartLifecycle).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        claim: {
          source: 'scheduled',
          findingId,
          queueRowId,
          claimToken: 'scheduled-claim-token',
        },
        outcome: expect.objectContaining({
          type: 'start-failed',
          errorMessage: 'Cloud Agent credit admission returned HTTP 503',
          queueStatus: 'queued',
          failureCode: 'REQUEUE_TEMPORARY_PRECONDITION',
          incrementAttempt: true,
          nextRetryAt: expect.any(String),
        }),
      })
    );
    expect(updateQueueFromPending).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('settles a declared permanent start failure once without requeueing it', async () => {
    vi.mocked(startSecurityAnalysis).mockResolvedValue({
      started: false,
      error: 'Cloud Agent credit admission was refused',
      failureNeedsLifecycleTransition: true,
      failureCode: 'PERMISSION_DENIED_PERMANENT',
    });
    const message = {
      body: {
        ownerType: 'user',
        ownerId: userId,
        dispatchId: 'dispatch-refused',
        enqueuedAt: '2026-05-19T08:00:00.000Z',
      },
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    };

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://example' },
        NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
        INTERNAL_API_SECRET: { get: async () => 'internal-api-secret' },
        CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        GIT_TOKEN_SERVICE: {
          getTokenForRepo: async () => ({ success: true, token: 'github-token' }),
        },
      } as unknown as CloudflareEnv
    );

    expect(transitionAnalysisStartLifecycle).toHaveBeenCalledTimes(1);
    expect(transitionAnalysisStartLifecycle).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        claim: {
          source: 'scheduled',
          findingId,
          queueRowId,
          claimToken: 'scheduled-claim-token',
        },
        outcome: {
          type: 'start-failed',
          errorMessage: 'Cloud Agent credit admission was refused',
          queueStatus: 'failed',
          failureCode: 'PERMISSION_DENIED_PERMANENT',
          incrementAttempt: true,
          nextRetryAt: null,
        },
      })
    );
    expect(updateQueueFromPending).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('requeues credit-gated scheduled starts through lifecycle after running promotion', async () => {
    vi.mocked(startSecurityAnalysis).mockRejectedValue(
      new InsufficientCreditsError('Insufficient credits')
    );
    const message = {
      body: {
        ownerType: 'user',
        ownerId: userId,
        dispatchId: 'dispatch-credit',
        enqueuedAt: '2026-05-19T08:00:00.000Z',
      },
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    };

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://example' },
        NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
        INTERNAL_API_SECRET: { get: async () => 'internal-api-secret' },
        CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        GIT_TOKEN_SERVICE: {
          getTokenForRepo: async () => ({ success: true, token: 'github-token' }),
        },
      } as unknown as CloudflareEnv
    );

    expect(transitionAnalysisStartLifecycle).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        claim: {
          source: 'scheduled',
          findingId,
          queueRowId,
          claimToken: 'scheduled-claim-token',
        },
        outcome: expect.objectContaining({
          type: 'start-failed',
          errorMessage: 'Insufficient credits',
          queueStatus: 'queued',
          failureCode: 'INSUFFICIENT_CREDITS',
          incrementAttempt: false,
        }),
      })
    );
    expect(updateQueueFromPending).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('launches unknown severity at the all threshold to match sync-side queue eligibility', async () => {
    vi.mocked(claimRowsForOwner).mockResolvedValue({
      rows: [
        {
          id: queueRowId,
          finding_id: findingId,
          claim_token: 'scheduled-claim-token',
          attempt_count: 0,
          owned_by_organization_id: null,
          owned_by_user_id: userId,
        },
      ],
      config: {
        analysis_mode: 'auto',
        auto_analysis_enabled: true,
        auto_analysis_min_severity: 'all',
        auto_analysis_include_existing: true,
      },
      isAgentEnabled: true,
      autoAnalysisEnabledAt: '2026-05-19T08:00:00.000Z',
      blocked: false,
    } as never);
    vi.mocked(getSecurityFindingById).mockResolvedValue({
      id: findingId,
      created_at: '2026-05-19T08:01:00.000Z',
      status: 'open',
      severity: 'unexpected',
      repo_full_name: 'kilo/repo',
      platform_integration_id: 'integration-a',
    } as never);
    const message = {
      body: {
        ownerType: 'user',
        ownerId: userId,
        dispatchId: 'dispatch-unknown-severity',
        enqueuedAt: '2026-05-19T08:00:00.000Z',
      },
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    };

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://example' },
        NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
        INTERNAL_API_SECRET: { get: async () => 'internal-api-secret' },
        CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        GIT_TOKEN_SERVICE: {
          getTokenForRepo: async () => ({ success: true, token: 'github-token' }),
        },
      } as unknown as CloudflareEnv
    );

    expect(startSecurityAnalysis).toHaveBeenCalledTimes(1);
    expect(updateQueueFromPending).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });
});
