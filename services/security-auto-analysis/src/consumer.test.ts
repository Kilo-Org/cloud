import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkerDb } from '@kilocode/db/client';
import type { BundleBinding } from '@kilocode/secrets-client';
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
import { SECRETS_COMPARE_EVENT } from './secrets-compare.js';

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
  it.each([false, true])('keeps the launch handoff unchanged (compare=%s)', async compare => {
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
    const getBundle = vi.fn<BundleBinding['getBundle']>(async () => ({
      status: 'ok',
      workload: 'security-auto-analysis',
      environment: 'production',
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-11-28T00:00:00.000Z',
      secrets: {
        NEXTAUTH_SECRET: { value: 'next-auth-secret', version: 1 },
        INTERNAL_API_SECRET: { value: 'internal-api-secret', version: 1 },
        CALLBACK_TOKEN_SECRET: { value: 'callback-token-secret', version: 1 },
      },
      missing: [],
    }));
    const waitUntil = vi.fn<(work: Promise<unknown>) => void>();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://example' },
        ENVIRONMENT: 'production',
        SECRETS_SOURCE: 'secrets-store',
        SECRETS_COMPARE_ENABLED: String(compare),
        STS: { getBundle },
        NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
        INTERNAL_API_SECRET: { get: async () => 'internal-api-secret' },
        CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        GIT_TOKEN_SERVICE: {
          getTokenForRepo,
        },
      } as unknown as CloudflareEnv,
      { waitUntil, passThroughOnException: vi.fn() }
    );

    expect(startSecurityAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({
        nextAuthSecret: 'next-auth-secret',
        internalApiSecret: 'internal-api-secret',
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
    if (compare) {
      expect(waitUntil).toHaveBeenCalledOnce();
      await waitUntil.mock.calls[0]?.[0];
      expect(getBundle).toHaveBeenCalledOnce();
      expect(log.mock.calls.filter(([event]) => event === SECRETS_COMPARE_EVENT)).toEqual([
        [
          SECRETS_COMPARE_EVENT,
          {
            route: 'scheduled_analysis_launch',
            source: 'secrets-store',
            INTERNAL_API_SECRET: 'match',
            CALLBACK_TOKEN_SECRET: 'match',
            NEXTAUTH_SECRET: 'match',
          },
        ],
      ]);
    } else {
      expect(waitUntil).not.toHaveBeenCalled();
      expect(getBundle).not.toHaveBeenCalled();
      expect(log.mock.calls.some(([event]) => event === SECRETS_COMPARE_EVENT)).toBe(false);
    }
    log.mockRestore();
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

const scheduledClaim = {
  id: queueRowId,
  finding_id: findingId,
  claim_token: 'scheduled-claim-token',
  attempt_count: 0,
  owned_by_organization_id: null,
  owned_by_user_id: userId,
};

const secondClaim = {
  ...scheduledClaim,
  id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  finding_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  claim_token: 'second-claim-token',
};

function claimedRows(rows: readonly unknown[]) {
  return {
    rows,
    config: {
      analysis_mode: 'auto',
      auto_analysis_enabled: true,
      auto_analysis_min_severity: 'high',
      auto_analysis_include_existing: true,
    },
    isAgentEnabled: true,
    autoAnalysisEnabledAt: '2026-05-19T08:00:00.000Z',
    blocked: false,
  } as never;
}

function ownerMessage(dispatchId: string) {
  return {
    body: {
      ownerType: 'user',
      ownerId: userId,
      dispatchId,
      enqueuedAt: '2026-05-19T08:00:00.000Z',
    },
    attempts: 1,
    ack: vi.fn(),
    retry: vi.fn(),
  };
}

function healthyBundle() {
  return {
    status: 'ok' as const,
    workload: 'security-auto-analysis',
    environment: 'production' as const,
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: '2026-11-28T00:00:00.000Z',
    secrets: {
      NEXTAUTH_SECRET: { value: 'next-auth-secret', version: 1 },
      INTERNAL_API_SECRET: { value: 'internal-api-secret', version: 1 },
      CALLBACK_TOKEN_SECRET: { value: 'callback-token-secret', version: 1 },
    },
    missing: [],
  };
}

function stsEnv(getBundle: () => Promise<unknown>): CloudflareEnv {
  return {
    HYPERDRIVE: { connectionString: 'postgres://example' },
    ENVIRONMENT: 'production',
    SECRETS_SOURCE: 'sts',
    STS: { getBundle },
    GIT_TOKEN_SERVICE: {
      getTokenForRepo: async () => ({ success: true, token: 'github-token' }),
    },
  } as unknown as CloudflareEnv;
}

describe('consumeOwnerBatch claim release', () => {
  it('releases a claim whose secret read failed and launches on redelivery without reconciliation', async () => {
    // The queue row itself: the claim marks it pending, the release marks it queued again.
    let queueStatus: 'queued' | 'pending' = 'queued';
    vi.mocked(claimRowsForOwner).mockImplementation(async () => {
      if (queueStatus !== 'queued') return claimedRows([]);
      queueStatus = 'pending';
      return claimedRows([scheduledClaim]);
    });
    vi.mocked(updateQueueFromPending).mockImplementation(async (_db, params) => {
      if (
        queueStatus !== 'pending' ||
        params.rowId !== queueRowId ||
        params.claimToken !== 'scheduled-claim-token' ||
        params.status !== 'queued'
      ) {
        return { updated: false, attemptCount: null };
      }
      queueStatus = 'queued';
      return { updated: true, attemptCount: 0 };
    });
    const failingBundle = {
      status: 'denied' as const,
      reason: 'unknown_workload' as const,
    };

    const first = ownerMessage('dispatch-claim-release');
    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [first] } as never,
      stsEnv(async () => failingBundle)
    );

    expect(queueStatus).toBe('queued');
    expect(updateQueueFromPending).toHaveBeenCalledTimes(1);
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: queueRowId,
        claimToken: 'scheduled-claim-token',
        status: 'queued',
        failureCode: null,
        incrementAttempt: false,
        nextRetryAt: null,
      })
    );
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(first.ack).not.toHaveBeenCalled();
    expect(first.retry).toHaveBeenCalledTimes(1);

    // The retry is a new delivery of the same owner message: the released row is claimable again.
    const redelivery = ownerMessage('dispatch-claim-release');
    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [redelivery] } as never,
      stsEnv(async () => healthyBundle())
    );

    expect(claimRowsForOwner).toHaveBeenCalledTimes(2);
    expect(startSecurityAnalysis).toHaveBeenCalledTimes(1);
    expect(startSecurityAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({
        lifecycleClaim: {
          source: 'scheduled',
          findingId,
          queueRowId,
          claimToken: 'scheduled-claim-token',
        },
      })
    );
    // The launch path settles through its own lifecycle, not this batch's claim release.
    expect(updateQueueFromPending).toHaveBeenCalledTimes(1);
    expect(redelivery.ack).toHaveBeenCalledTimes(1);
    expect(redelivery.retry).not.toHaveBeenCalled();
  });

  it('releases every row the failed batch still holds, not only the first', async () => {
    vi.mocked(claimRowsForOwner).mockResolvedValue(claimedRows([scheduledClaim, secondClaim]));
    const message = ownerMessage('dispatch-release-all');

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      stsEnv(async () => ({ status: 'denied' as const, reason: 'unknown_workload' as const }))
    );

    expect(updateQueueFromPending).toHaveBeenCalledTimes(2);
    expect(updateQueueFromPending).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.objectContaining({
        rowId: queueRowId,
        claimToken: 'scheduled-claim-token',
        status: 'queued',
        incrementAttempt: false,
      })
    );
    expect(updateQueueFromPending).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({
        rowId: secondClaim.id,
        claimToken: 'second-claim-token',
        status: 'queued',
        incrementAttempt: false,
      })
    );
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledTimes(1);
  });

  it('acks a message with no due rows without reading any secret', async () => {
    vi.mocked(claimRowsForOwner).mockResolvedValue(claimedRows([]));
    const message = ownerMessage('dispatch-no-work');

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      { HYPERDRIVE: { connectionString: 'postgres://example' } } as unknown as CloudflareEnv
    );

    expect(updateQueueFromPending).not.toHaveBeenCalled();
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });
});
