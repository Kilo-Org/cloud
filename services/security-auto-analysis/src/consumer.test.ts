import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkerDb } from '@kilocode/db/client';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import { UNCONFIRMED_SESSION_REGISTRATION_MESSAGE } from '@kilocode/worker-utils/cloud-agent-next-client';
import { transitionAnalysisStartLifecycle } from './analysis-start-lifecycle.js';
import {
  claimRowsForOwner,
  clearOwnerActorResolutionFailure,
  clearOwnerTokenFailure,
  getSecurityFindingsByIds,
  markOwnerActorResolutionFailure,
  markOwnerCreditFailure,
  markOwnerTokenFailure,
  resolveAutoAnalysisActor,
  updateQueueFromPending,
} from './db/queries.js';
import { InsufficientCreditsError, startSecurityAnalysis } from './launch.js';
import { consumeOwnerBatch, settleScheduledLifecycleClaim } from './consumer.js';
import { generateControlToken } from './token.js';
import { readAnalysisCreditAdmission } from './credit-admission.js';
import { classifyAnalysisFailureMessage } from './failure-classification.js';
import { logger } from './logger.js';
import { AUTO_ANALYSIS_MAX_ATTEMPTS } from './types.js';

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(),
}));
vi.mock('./analysis-start-lifecycle.js', () => ({
  transitionAnalysisStartLifecycle: vi.fn(),
}));
vi.mock('./db/queries.js', () => ({
  claimRowsForOwner: vi.fn(),
  clearOwnerActorResolutionFailure: vi.fn(),
  clearOwnerTokenFailure: vi.fn(),
  getSecurityFindingsByIds: vi.fn(),
  markOwnerActorResolutionFailure: vi.fn(),
  markOwnerCreditFailure: vi.fn(),
  markOwnerTokenFailure: vi.fn(),
  resolveAutoAnalysisActor: vi.fn(),
  updateQueueFromPending: vi.fn(),
}));
vi.mock('./launch.js', () => ({
  InsufficientCreditsError: class InsufficientCreditsError extends Error {},
  startSecurityAnalysis: vi.fn(),
}));
vi.mock('./token.js', () => ({
  generateControlToken: vi.fn(),
}));
vi.mock('./credit-admission.js', () => ({
  readAnalysisCreditAdmission: vi.fn(),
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
  vi.mocked(getSecurityFindingsByIds).mockResolvedValue(
    new Map([
      [
        findingId,
        {
          id: findingId,
          created_at: '2026-05-19T08:01:00.000Z',
          status: 'open',
          severity: 'high',
          repo_full_name: 'kilo/repo',
          provider_repository_id: '4242',
          platform_integration_id: 'integration-a',
        } as never,
      ],
    ])
  );
  vi.mocked(resolveAutoAnalysisActor).mockResolvedValue({
    user: { id: userId, api_token_pepper: null },
    mode: 'owner',
  });
  vi.mocked(clearOwnerActorResolutionFailure).mockResolvedValue(undefined);
  vi.mocked(clearOwnerTokenFailure).mockResolvedValue(undefined);
  vi.mocked(markOwnerActorResolutionFailure).mockResolvedValue(undefined);
  vi.mocked(markOwnerCreditFailure).mockResolvedValue(undefined);
  vi.mocked(markOwnerTokenFailure).mockResolvedValue(undefined);
  vi.mocked(updateQueueFromPending).mockResolvedValue({ updated: true, attemptCount: 1 });
  vi.mocked(transitionAnalysisStartLifecycle).mockResolvedValue({ transitioned: true });
  vi.mocked(startSecurityAnalysis).mockResolvedValue({ started: true, triageOnly: false });
  vi.mocked(generateControlToken).mockResolvedValue('prefetched-control-token');
  vi.mocked(readAnalysisCreditAdmission).mockResolvedValue({ outcome: 'admitted' });
  vi.stubGlobal('fetch', githubStandIn({ '4242': 'kilo/repo' }));
});

// GitHub stand-in: resolves repositories only by immutable ID, for the installation token.
function githubStandIn(namesById: Record<string, string>) {
  return vi.fn(async (input: unknown, init?: RequestInit) => {
    const match = /^https:\/\/api\.github\.com\/repositories\/(\d+)$/.exec(String(input));
    const authorized = new Headers(init?.headers).get('authorization') === 'Bearer github-token';
    const fullName = match ? namesById[match[1]] : undefined;
    if (!match || !authorized || !fullName) return new Response('Not Found', { status: 404 });
    return Response.json({ id: Number(match[1]), full_name: fullName });
  });
}

function scheduledEnv(): CloudflareEnv {
  return {
    HYPERDRIVE: { connectionString: 'postgres://example' },
    ENVIRONMENT: 'development',
    NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
    INTERNAL_API_SECRET: { get: async () => 'internal-api-secret' },
    CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
    GIT_TOKEN_SERVICE: {
      getTokenForRepositoryId: async () => ({ success: true, token: 'github-token' }),
    },
  } as unknown as CloudflareEnv;
}

function scheduledMessage() {
  return {
    body: {
      ownerType: 'user',
      ownerId: userId,
      dispatchId: 'dispatch-repository-identity',
      enqueuedAt: '2026-05-19T08:00:00.000Z',
    },
    attempts: 1,
    ack: vi.fn(),
    retry: vi.fn(),
  };
}

describe('consumeOwnerBatch repository identity', () => {
  it.each([
    { attemptCount: 0, expectedStatus: 'queued' },
    { attemptCount: AUTO_ANALYSIS_MAX_ATTEMPTS - 1, expectedStatus: 'failed' },
  ])(
    'bounds route lookup failures after attempt $attemptCount',
    async ({ attemptCount, expectedStatus }) => {
      const organizationId = '11111111-1111-4111-8111-111111111111';
      vi.mocked(claimRowsForOwner).mockResolvedValue({
        rows: [
          {
            id: queueRowId,
            finding_id: findingId,
            claim_token: 'scheduled-claim-token',
            attempt_count: attemptCount,
            owned_by_organization_id: organizationId,
            owned_by_user_id: null,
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
      vi.mocked(getWorkerDb).mockReturnValue({
        select: () => {
          throw new Error('select organizations.settings failed');
        },
      } as never);
      const message = scheduledMessage();
      message.body = {
        ...message.body,
        ownerType: 'org',
        ownerId: organizationId,
      };

      await consumeOwnerBatch(
        { queue: 'security-auto-analysis-owner', messages: [message] } as never,
        scheduledEnv()
      );

      expect(startSecurityAnalysis).not.toHaveBeenCalled();
      expect(updateQueueFromPending).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          rowId: queueRowId,
          status: expectedStatus,
          failureCode: 'TEMP_TOKEN_FAILURE',
          errorMessage: 'GitHub egress route lookup failed',
          incrementAttempt: true,
          nextRetryAt: expectedStatus === 'failed' ? null : expect.any(String),
        })
      );
      expect(JSON.stringify(vi.mocked(updateQueueFromPending).mock.calls)).not.toContain(
        'select organizations.settings'
      );
    }
  );

  it('analyzes the repository named by the finding ID, not a stale queued name', async () => {
    vi.mocked(getSecurityFindingsByIds).mockResolvedValue(
      new Map([
        [
          findingId,
          {
            id: findingId,
            created_at: '2026-05-19T08:01:00.000Z',
            status: 'open',
            severity: 'high',
            repo_full_name: 'kilo/old-name',
            provider_repository_id: '4242',
            platform_integration_id: 'integration-a',
          } as never,
        ],
      ])
    );
    vi.stubGlobal('fetch', githubStandIn({ '4242': 'kilo/new-name', '7': 'kilo/old-name' }));
    const getTokenForRepositoryId = vi.fn(async () => ({ success: true, token: 'github-token' }));
    const getTokenForRepo = vi.fn(async () => ({ success: true, token: 'github-token' }));
    const message = scheduledMessage();

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      {
        ...scheduledEnv(),
        GIT_TOKEN_SERVICE: { getTokenForRepositoryId, getTokenForRepo },
      } as unknown as CloudflareEnv
    );

    expect(getTokenForRepositoryId).toHaveBeenCalledWith(
      expect.objectContaining({ repositoryId: 4242, expectedIntegrationId: 'integration-a' })
    );
    expect(getTokenForRepo).not.toHaveBeenCalled();
    expect(startSecurityAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({
        githubRepo: 'kilo/new-name',
        githubToken: 'github-token',
        finding: expect.objectContaining({ id: findingId }),
      })
    );
    expect(message.ack).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a primary rate limit', 'API rate limit exceeded', { 'x-ratelimit-remaining': '0' }],
    [
      'a secondary rate limit',
      '{"message":"You have exceeded a secondary rate limit. Please wait a few minutes."}',
      {},
    ],
  ])('requeues when GitHub reports %s on the repository lookup', async (_label, body, headers) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 403, headers }))
    );
    const message = scheduledMessage();

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      scheduledEnv()
    );

    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: queueRowId,
        status: 'queued',
        failureCode: 'TEMP_TOKEN_FAILURE',
        incrementAttempt: true,
        nextRetryAt: expect.any(String),
      })
    );
  });

  it('terminates repository lookup failures on the final attempt', async () => {
    vi.mocked(claimRowsForOwner).mockResolvedValue({
      rows: [
        {
          id: queueRowId,
          finding_id: findingId,
          claim_token: 'scheduled-claim-token',
          attempt_count: AUTO_ANALYSIS_MAX_ATTEMPTS - 1,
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
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('API rate limit exceeded', { status: 403 }))
    );
    const message = scheduledMessage();

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      scheduledEnv()
    );

    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: queueRowId,
        status: 'failed',
        failureCode: 'TEMP_TOKEN_FAILURE',
        incrementAttempt: true,
        nextRetryAt: null,
      })
    );
  });

  it.each([
    ['a finding without a repository ID', null],
    ['a repository ID the installation cannot see', '9999'],
  ])('refuses %s', async (_label, providerRepositoryId) => {
    vi.mocked(getSecurityFindingsByIds).mockResolvedValue(
      new Map([
        [
          findingId,
          {
            id: findingId,
            created_at: '2026-05-19T08:01:00.000Z',
            status: 'open',
            severity: 'high',
            repo_full_name: 'kilo/repo',
            provider_repository_id: providerRepositoryId,
            platform_integration_id: 'integration-a',
          } as never,
        ],
      ])
    );
    const message = scheduledMessage();

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      scheduledEnv()
    );

    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: queueRowId,
        status: 'completed',
        failureCode: 'SKIPPED_NO_LONGER_ELIGIBLE',
      })
    );
    expect(message.ack).toHaveBeenCalledTimes(1);
  });
});

describe('consumeOwnerBatch credit admission prefetch', () => {
  it('starts credit admission before repository resolution completes', async () => {
    const admissionStarted = Promise.withResolvers<void>();
    let githubResolved = false;
    let admissionStartedWhileGithubPending = false;
    vi.mocked(readAnalysisCreditAdmission).mockImplementation(async () => {
      admissionStartedWhileGithubPending = !githubResolved;
      admissionStarted.resolve();
      return { outcome: 'admitted' };
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        await Promise.race([
          admissionStarted.promise,
          new Promise<void>(resolve => setTimeout(resolve, 250)),
        ]);
        githubResolved = true;
        return Response.json({ id: 4242, full_name: 'kilo/repo' });
      })
    );

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [scheduledMessage()] } as never,
      scheduledEnv()
    );

    expect(admissionStartedWhileGithubPending).toBe(true);
    expect(generateControlToken).toHaveBeenCalledWith(
      expect.objectContaining({ id: userId }),
      'next-auth-secret',
      'development',
      undefined
    );
    expect(readAnalysisCreditAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        authToken: 'prefetched-control-token',
        organizationId: undefined,
      })
    );
    expect(startSecurityAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({ prefetchedCreditAdmission: expect.any(Promise) })
    );
  });

  it('prefetches with the finding organization id for both token and admission', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    vi.mocked(getSecurityFindingsByIds).mockResolvedValue(
      new Map([
        [
          findingId,
          {
            id: findingId,
            created_at: '2026-05-19T08:01:00.000Z',
            status: 'open',
            severity: 'high',
            repo_full_name: 'kilo/repo',
            provider_repository_id: '4242',
            platform_integration_id: 'integration-a',
            owned_by_organization_id: organizationId,
          } as never,
        ],
      ])
    );

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [scheduledMessage()] } as never,
      scheduledEnv()
    );

    expect(generateControlToken).toHaveBeenCalledWith(
      expect.objectContaining({ id: userId }),
      'next-auth-secret',
      'development',
      organizationId
    );
    expect(readAnalysisCreditAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        authToken: 'prefetched-control-token',
        organizationId,
      })
    );
  });

  it.each([
    [
      'token generation',
      () => vi.mocked(generateControlToken).mockRejectedValue(new Error('no token')),
    ],
    [
      'admission read',
      () => vi.mocked(readAnalysisCreditAdmission).mockRejectedValue(new Error('no admission')),
    ],
  ])('resolves the prefetched admission to undefined when %s fails', async (_label, fail) => {
    fail();

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [scheduledMessage()] } as never,
      scheduledEnv()
    );

    const params = vi.mocked(startSecurityAnalysis).mock.calls[0]?.[0];
    expect(params).toBeDefined();
    await expect(params?.prefetchedCreditAdmission).resolves.toBeUndefined();
  });

  it('keeps repository failure precedence over a prefetched credit denial', async () => {
    vi.mocked(readAnalysisCreditAdmission).mockResolvedValue({
      outcome: 'insufficient_credits',
      message: 'Insufficient credits',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Not Found', { status: 404 }))
    );
    const message = scheduledMessage();

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      scheduledEnv()
    );

    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: queueRowId,
        status: 'completed',
        failureCode: 'SKIPPED_NO_LONGER_ELIGIBLE',
      })
    );
    expect(markOwnerCreditFailure).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledTimes(1);
  });

  it('keeps token failure precedence over a prefetched credit denial', async () => {
    vi.mocked(readAnalysisCreditAdmission).mockResolvedValue({
      outcome: 'insufficient_credits',
      message: 'Insufficient credits',
    });
    const getTokenForRepositoryId = vi.fn(async () => ({
      success: false as const,
      reason: 'no_installation_found',
    }));

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [scheduledMessage()] } as never,
      {
        ...scheduledEnv(),
        GIT_TOKEN_SERVICE: { getTokenForRepositoryId },
      } as unknown as CloudflareEnv
    );

    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(markOwnerCreditFailure).not.toHaveBeenCalled();
    expect(markOwnerTokenFailure).toHaveBeenCalledTimes(1);
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: 'queued',
        failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
      })
    );
  });
});

describe('consumeOwnerBatch scheduled lifecycle handoff', () => {
  it('hands off the production launch without reading a callback HMAC secret', async () => {
    const getTokenForRepositoryId = vi.fn(async () => ({ success: true, token: 'github-token' }));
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
      },
      missing: [],
    }));
    const waitUntil = vi.fn<(work: Promise<unknown>) => void>();

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        HYPERDRIVE: { connectionString: 'postgres://example' },
        ENVIRONMENT: 'production',
        STS: { getBundle },
        NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
        CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        GIT_TOKEN_SERVICE: {
          getTokenForRepositoryId,
        },
      } as unknown as CloudflareEnv,
      { waitUntil, passThroughOnException: vi.fn() } as unknown as ExecutionContext
    );

    expect(startSecurityAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({
        nextAuthSecret: 'next-auth-secret',
        callbackTokenSecret: undefined,
        lifecycleClaim: {
          source: 'scheduled',
          findingId,
          queueRowId,
          claimToken: 'scheduled-claim-token',
        },
      })
    );
    expect(getTokenForRepositoryId).toHaveBeenCalledWith(
      expect.objectContaining({ expectedIntegrationId: 'integration-a' })
    );
    expect(updateQueueFromPending).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
    expect(getBundle).toHaveBeenCalledOnce();
    expect(waitUntil).not.toHaveBeenCalled();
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
        ENVIRONMENT: 'development',
        NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
        INTERNAL_API_SECRET: { get: async () => 'internal-api-secret' },
        CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        GIT_TOKEN_SERVICE: {
          getTokenForRepositoryId: async () => ({ success: true, token: 'github-token' }),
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

  it.each([
    ['upstream 503 timed out', 'NETWORK_TIMEOUT'],
    ['request timeout', 'NETWORK_TIMEOUT'],
    ['request timed out', 'NETWORK_TIMEOUT'],
    ['request failed with 502', 'UPSTREAM_5XX'],
    ['request failed with 503', 'UPSTREAM_5XX'],
    ['request failed with 504', 'UPSTREAM_5XX'],
    ['request failed with 5xx', 'UPSTREAM_5XX'],
    ['upstream failure', 'UPSTREAM_5XX'],
  ] as const)('classifies launch message %s as %s', async (error, failureCode) => {
    vi.mocked(startSecurityAnalysis).mockResolvedValue({
      started: false,
      error,
      failureNeedsLifecycleTransition: true,
    });
    const message = scheduledMessage();

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      scheduledEnv()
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
          errorMessage: error,
          queueStatus: 'queued',
          failureCode,
          incrementAttempt: true,
          nextRetryAt: expect.any(String),
        }),
      })
    );
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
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
          ENVIRONMENT: 'development',
          NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
          INTERNAL_API_SECRET: { get: async () => 'internal-api-secret' },
          CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
          GIT_TOKEN_SERVICE: {
            getTokenForRepositoryId: async () => ({ success: true, token: 'github-token' }),
          },
        } as unknown as CloudflareEnv
      );
      expect(transitionAnalysisStartLifecycle).toHaveBeenCalled();
      expect(updateQueueFromPending).toHaveBeenCalledTimes(2);
      expect(updateQueueFromPending).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          rowId: queueRowId,
          claimToken: 'scheduled-claim-token',
          status: 'queued',
          failureCode: null,
          incrementAttempt: false,
        })
      );
      expect(message.ack).not.toHaveBeenCalled();
      expect(message.retry).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledWith(
        'Failed processing owner queue message',
        expect.objectContaining({
          error: 'owner_processing_failed',
          exception_name: 'Error',
        })
      );
      expect(log.mock.calls[0]?.[1]).not.toHaveProperty('error_code');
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
        ENVIRONMENT: 'development',
        NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
        INTERNAL_API_SECRET: { get: async () => 'internal-api-secret' },
        CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        GIT_TOKEN_SERVICE: {
          getTokenForRepositoryId: async () => ({ success: true, token: 'github-token' }),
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

  it.each([
    {
      error: 'Cloud Agent credit admission was refused',
      classification: { failureCode: 'PERMISSION_DENIED_PERMANENT' } as const,
      expectedCode: 'PERMISSION_DENIED_PERMANENT',
      settlementFailures: 0,
    },
    {
      error: 'Session registration could not be confirmed.',
      classification: { registrationUnconfirmed: true } as const,
      expectedCode: 'START_CALL_AMBIGUOUS',
      settlementFailures: 0,
    },
    {
      error: 'Session registration could not be confirmed.',
      classification: { registrationUnconfirmed: true } as const,
      expectedCode: 'START_CALL_AMBIGUOUS',
      settlementFailures: 1,
    },
    {
      error: 'Session registration could not be confirmed.',
      classification: { registrationUnconfirmed: true } as const,
      expectedCode: 'START_CALL_AMBIGUOUS',
      settlementFailures: 2,
    },
  ])('settles $expectedCode (write failures: $settlementFailures)', async testCase => {
    const { error, classification, expectedCode, settlementFailures } = testCase;
    for (let failure = 0; failure < settlementFailures; failure += 1) {
      vi.mocked(transitionAnalysisStartLifecycle).mockRejectedValueOnce(
        new Error('database timeout')
      );
    }
    vi.mocked(startSecurityAnalysis).mockResolvedValue({
      started: false,
      error,
      failureNeedsLifecycleTransition: true,
      ...classification,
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
        ENVIRONMENT: 'development',
        NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
        INTERNAL_API_SECRET: { get: async () => 'internal-api-secret' },
        CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        GIT_TOKEN_SERVICE: {
          getTokenForRepositoryId: async () => ({ success: true, token: 'github-token' }),
        },
      } as unknown as CloudflareEnv
    );

    expect(transitionAnalysisStartLifecycle).toHaveBeenCalledTimes(settlementFailures ? 2 : 1);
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
          errorMessage: error,
          queueStatus: 'failed',
          failureCode: expectedCode,
          incrementAttempt: true,
          nextRetryAt: null,
        },
      })
    );
    if (settlementFailures) {
      expect(vi.mocked(transitionAnalysisStartLifecycle).mock.calls[1]).toEqual(
        vi.mocked(transitionAnalysisStartLifecycle).mock.calls[0]
      );
    }
    expect(updateQueueFromPending).not.toHaveBeenCalled();
    expect(startSecurityAnalysis).toHaveBeenCalledOnce();
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('fails credit-gated scheduled starts through lifecycle after running promotion', async () => {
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
        ENVIRONMENT: 'development',
        NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
        INTERNAL_API_SECRET: { get: async () => 'internal-api-secret' },
        CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        GIT_TOKEN_SERVICE: {
          getTokenForRepositoryId: async () => ({ success: true, token: 'github-token' }),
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
          queueStatus: 'failed',
          failureCode: 'INSUFFICIENT_CREDITS',
          incrementAttempt: false,
          nextRetryAt: null,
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
    vi.mocked(getSecurityFindingsByIds).mockResolvedValue(
      new Map([
        [
          findingId,
          {
            id: findingId,
            created_at: '2026-05-19T08:01:00.000Z',
            status: 'open',
            severity: 'unexpected',
            repo_full_name: 'kilo/repo',
            provider_repository_id: '4242',
            platform_integration_id: 'integration-a',
          } as never,
        ],
      ])
    );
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
        ENVIRONMENT: 'development',
        NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
        INTERNAL_API_SECRET: { get: async () => 'internal-api-secret' },
        CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        GIT_TOKEN_SERVICE: {
          getTokenForRepositoryId: async () => ({ success: true, token: 'github-token' }),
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
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    HYPERDRIVE: { connectionString: 'postgres://example' },
    ENVIRONMENT: 'production',
    STS: { getBundle },
    GIT_TOKEN_SERVICE: {
      getTokenForRepositoryId: async () => ({ success: true, token: 'github-token' }),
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
        preserveUnconfirmedRegistrationMarker: true,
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

  it('preserves a pending unconfirmed registration marker when releasing a failed batch', async () => {
    const secondFindingId = secondClaim.finding_id;
    vi.mocked(claimRowsForOwner).mockResolvedValue(claimedRows([scheduledClaim, secondClaim]));
    vi.mocked(getSecurityFindingsByIds).mockResolvedValue(
      new Map([
        [
          findingId,
          {
            id: findingId,
            created_at: '2026-05-19T08:01:00.000Z',
            status: 'open',
            severity: 'high',
            repo_full_name: 'kilo/repo',
            provider_repository_id: '4242',
            platform_integration_id: 'integration-a',
          } as never,
        ],
        [
          secondFindingId,
          {
            id: secondFindingId,
            created_at: '2026-05-19T08:01:00.000Z',
            status: 'open',
            severity: 'high',
            repo_full_name: 'kilo/repo',
            provider_repository_id: '4242',
            platform_integration_id: 'integration-a',
          } as never,
        ],
      ])
    );
    const rowState = new Map([
      [
        queueRowId,
        {
          status: 'pending' as 'pending' | 'queued',
          failureCode: null as string | null,
          errorMessage: null as string | null,
        },
      ],
      [
        secondClaim.id,
        {
          status: 'pending' as 'pending' | 'queued',
          failureCode: null as string | null,
          errorMessage: null as string | null,
        },
      ],
    ]);
    vi.mocked(startSecurityAnalysis).mockImplementation(async params => {
      if (params.lifecycleClaim.source !== 'scheduled') {
        throw new Error('expected a scheduled lifecycle claim');
      }
      if (params.lifecycleClaim.queueRowId === queueRowId) {
        const state = rowState.get(queueRowId)!;
        state.failureCode = 'START_CALL_AMBIGUOUS';
        state.errorMessage = UNCONFIRMED_SESSION_REGISTRATION_MESSAGE;
        return {
          started: false,
          error: UNCONFIRMED_SESSION_REGISTRATION_MESSAGE,
          registrationUnconfirmed: true,
          failureNeedsLifecycleTransition: true,
        };
      }
      return {
        started: false,
        error: 'prepareSession timed out',
        failureNeedsLifecycleTransition: true,
      };
    });
    vi.mocked(transitionAnalysisStartLifecycle).mockRejectedValue(
      new Error('lifecycle write failed')
    );
    vi.mocked(updateQueueFromPending).mockImplementation(async (_db, params) => {
      if (
        params.rowId === secondClaim.id &&
        params.failureCode === 'START_CALL_AMBIGUOUS' &&
        params.errorMessage === 'lifecycle write failed'
      ) {
        throw new Error('queue write failed');
      }
      const state = rowState.get(params.rowId)!;
      if (
        params.preserveUnconfirmedRegistrationMarker &&
        state.failureCode === 'START_CALL_AMBIGUOUS' &&
        state.errorMessage === UNCONFIRMED_SESSION_REGISTRATION_MESSAGE
      ) {
        return { updated: false, attemptCount: null };
      }
      state.status = 'queued';
      state.failureCode = params.failureCode;
      state.errorMessage = params.errorMessage;
      return { updated: true, attemptCount: 0 };
    });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const message = ownerMessage('dispatch-preserve-marker');

    try {
      await consumeOwnerBatch(
        { queue: 'security-auto-analysis-owner', messages: [message] } as never,
        scheduledEnv()
      );
    } finally {
      warn.mockRestore();
    }

    expect(rowState.get(queueRowId)).toEqual({
      status: 'pending',
      failureCode: 'START_CALL_AMBIGUOUS',
      errorMessage: UNCONFIRMED_SESSION_REGISTRATION_MESSAGE,
    });
    expect(rowState.get(secondClaim.id)).toEqual({
      status: 'queued',
      failureCode: null,
      errorMessage: null,
    });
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

describe('consumeOwnerBatch failure telemetry', () => {
  const queue = 'security-auto-analysis-owner';

  async function captureFailure(error: unknown) {
    vi.mocked(claimRowsForOwner).mockRejectedValue(error);
    const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const message = ownerMessage('dispatch-failure-telemetry');

    try {
      await consumeOwnerBatch({ queue, messages: [message] } as never, scheduledEnv());
      const call = log.mock.calls.find(
        ([text]) => text === 'Failed processing owner queue message'
      );
      expect(call).toBeDefined();
      return {
        payload: call?.[1] as Record<string, unknown>,
        message,
        calls: log.mock.calls.map(logCall => [...logCall]),
      };
    } finally {
      log.mockRestore();
    }
  }

  it('logs a direct SQLSTATE failure with exception_name and bounded error_code', async () => {
    const error = Object.assign(
      new Error('Failed query: bound parameter super-secret-query-parameter'),
      { name: 'PostgresError', code: '57014' }
    );

    const { payload, message, calls } = await captureFailure(error);

    expect(payload).toEqual({
      queue,
      owner_type: 'user',
      owner_id: userId,
      attempts: 1,
      error: 'owner_processing_failed',
      exception_name: 'PostgresError',
      error_code: '57014',
    });
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(calls)).not.toContain('super-secret-query-parameter');
  });

  it('extracts a bounded code from a nested cause without logging either message', async () => {
    const inner = Object.assign(
      new Error('inner query failed; bound parameter nested-secret-param'),
      { name: 'PostgresError', code: '08006' }
    );
    const outer = new Error('outer failure; token outer-secret-token', { cause: inner });

    const { payload, calls } = await captureFailure(outer);

    expect(payload).toEqual({
      queue,
      owner_type: 'user',
      owner_id: userId,
      attempts: 1,
      error: 'owner_processing_failed',
      exception_name: 'Error',
      error_code: '08006',
    });
    expect(JSON.stringify(calls)).not.toContain('nested-secret-param');
    expect(JSON.stringify(calls)).not.toContain('outer-secret-token');
  });

  it('prefers a bounded SecretUnavailableError reason over its code', async () => {
    const error = new SecretUnavailableError('missing', {
      secretName: 'NEXTAUTH_SECRET',
      code: 'denied',
    });

    const { payload, calls } = await captureFailure(error);

    expect(payload).toEqual({
      queue,
      owner_type: 'user',
      owner_id: userId,
      attempts: 1,
      error: 'owner_processing_failed',
      exception_name: 'SecretUnavailableError',
      error_code: 'missing',
    });
    expect(JSON.stringify(calls)).not.toContain('NEXTAUTH_SECRET');
  });

  it('drops unbounded error codes and sanitizes unsafe exception names', async () => {
    const unsafeCode = 'secret-code-that-must-not-be-logged';
    const error = Object.assign(new Error('sensitive failure message'), {
      name: 'Unsafe Name\nwith newline',
      code: unsafeCode,
    });

    const { payload, calls } = await captureFailure(error);

    expect(payload).toEqual({
      queue,
      owner_type: 'user',
      owner_id: userId,
      attempts: 1,
      error: 'owner_processing_failed',
      exception_name: 'Error',
    });
    expect(payload).not.toHaveProperty('error_code');
    expect(JSON.stringify(calls)).not.toContain(unsafeCode);
    expect(JSON.stringify(calls)).not.toContain('sensitive failure message');
  });

  it('maps non-Error throws to UnknownError without raw values or error_code', async () => {
    const thrown = 'raw thrown value that must not be logged';

    const { payload, calls } = await captureFailure(thrown);

    expect(payload).toEqual({
      queue,
      owner_type: 'user',
      owner_id: userId,
      attempts: 1,
      error: 'owner_processing_failed',
      exception_name: 'UnknownError',
    });
    expect(payload).not.toHaveProperty('error_code');
    expect(JSON.stringify(calls)).not.toContain('raw thrown value');
  });
});

describe('consumeOwnerBatch queue transition telemetry', () => {
  it('logs a guard-rejected transition as not applied instead of as a transition', async () => {
    vi.mocked(getSecurityFindingsByIds).mockResolvedValue(
      new Map([
        [
          findingId,
          {
            id: findingId,
            created_at: '2026-05-19T08:01:00.000Z',
            status: 'open',
            severity: 'high',
            repo_full_name: 'kilo/repo',
            provider_repository_id: null,
            platform_integration_id: 'integration-a',
          } as never,
        ],
      ])
    );
    vi.mocked(updateQueueFromPending).mockResolvedValue({ updated: false, attemptCount: 1 });
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [scheduledMessage()] } as never,
      scheduledEnv()
    );

    const applied = info.mock.calls.filter(
      ([message]) => message === 'Auto-analysis queue transition'
    );
    expect(applied).toHaveLength(1);
    expect(applied[0]?.[1]).toMatchObject({
      from_state: 'queued',
      to_state: 'pending',
      transition_outcome: 'applied',
      disposition: 'claimed',
    });

    const rejected = warn.mock.calls.filter(
      ([message]) => message === 'Auto-analysis queue transition was not applied'
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.[1]).toMatchObject({
      queue_id: queueRowId,
      to_state: 'completed',
      failure_code: 'SKIPPED_NO_LONGER_ELIGIBLE',
      transition_outcome: 'guard_rejected',
      disposition: 'skipped',
    });
    expect(
      info.mock.calls.some(
        ([message, payload]) =>
          message === 'Auto-analysis queue transition' &&
          (payload as { to_state?: string } | undefined)?.to_state === 'completed'
      )
    ).toBe(false);

    const summary = info.mock.calls.find(
      ([message]) => message === 'Processed owner auto-analysis message'
    );
    expect(summary?.[1]).toMatchObject({
      processed: 1,
      completed: 0,
      skipped: 0,
      failed: 0,
      requeued: 0,
    });
  });

  it('logs a sandbox start as running rather than a requeue', async () => {
    vi.mocked(startSecurityAnalysis).mockImplementation(async params => {
      params.onAnalysisTransition?.({
        transitioned: true,
        fromState: 'running',
        attemptCount: 4,
        toState: 'running',
      });
      return {
        started: true,
        triageOnly: false,
        transition: {
          transitioned: true,
          fromState: 'running',
          attemptCount: 4,
          toState: 'running',
        },
      };
    });
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [scheduledMessage()] } as never,
      scheduledEnv()
    );

    const transition = info.mock.calls.find(
      ([message, payload]) =>
        message === 'Auto-analysis queue transition' &&
        (payload as { to_state?: string } | undefined)?.to_state === 'running'
    );
    expect(transition?.[1]).toMatchObject({
      from_state: 'running',
      attempt_count: 4,
      transition_outcome: 'applied',
      disposition: 'running',
    });
    const summary = info.mock.calls.find(
      ([message]) => message === 'Processed owner auto-analysis message'
    );
    expect(summary?.[1]).toMatchObject({ launched: 1, requeued: 0 });
  });

  it('emits the applied running transition before a downstream initiation failure', async () => {
    vi.mocked(startSecurityAnalysis).mockImplementation(async params => {
      params.onAnalysisTransition?.({
        transitioned: true,
        fromState: 'pending',
        attemptCount: 0,
        toState: 'running',
      });
      return {
        started: false,
        error: 'Cloud Agent start returned HTTP 503',
        failureNeedsLifecycleTransition: true,
        failureCode: 'UPSTREAM_5XX',
      };
    });
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [scheduledMessage()] } as never,
      scheduledEnv()
    );

    const running = info.mock.calls.find(
      ([message, payload]) =>
        message === 'Auto-analysis queue transition' &&
        (payload as { to_state?: string } | undefined)?.to_state === 'running'
    );
    expect(running?.[1]).toMatchObject({
      from_state: 'pending',
      attempt_count: 0,
      transition_outcome: 'applied',
      disposition: 'running',
    });
  });

  it('emits guard_rejected for a rejected launch transition', async () => {
    vi.mocked(startSecurityAnalysis).mockImplementation(async params => {
      params.onAnalysisTransition?.({
        transitioned: false,
        fromState: 'pending',
        attemptCount: 1,
        toState: 'completed',
      });
      return { started: false, error: 'Finding was superseded during analysis' };
    });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [scheduledMessage()] } as never,
      scheduledEnv()
    );

    const rejected = warn.mock.calls.find(
      ([message]) => message === 'Auto-analysis queue transition was not applied'
    );
    expect(rejected?.[1]).toMatchObject({
      to_state: 'completed',
      transition_outcome: 'guard_rejected',
      disposition: 'analyzed',
    });
  });

  it('settles a status-race skip through the completed transition, not a failure', async () => {
    vi.mocked(startSecurityAnalysis).mockResolvedValue({
      started: false,
      error: "Analysis rejected: analysis requires 'open' status",
      failureNeedsLifecycleTransition: true,
    });
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [scheduledMessage()] } as never,
      scheduledEnv()
    );

    expect(transitionAnalysisStartLifecycle).not.toHaveBeenCalled();
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: queueRowId,
        status: 'completed',
        failureCode: 'SKIPPED_NO_LONGER_ELIGIBLE',
      })
    );
    const transition = info.mock.calls.find(
      ([message, payload]) =>
        message === 'Auto-analysis queue transition' &&
        (payload as { to_state?: string } | undefined)?.to_state === 'completed'
    );
    expect(transition?.[1]).toMatchObject({
      failure_code: 'SKIPPED_NO_LONGER_ELIGIBLE',
      transition_outcome: 'applied',
      disposition: 'skipped',
    });
    const summary = info.mock.calls.find(
      ([message]) => message === 'Processed owner auto-analysis message'
    );
    expect(summary?.[1]).toMatchObject({ skipped: 1, failed: 0, completed: 0 });
  });

  it('records an ineligible completion as a skipped disposition instead of a completed count', async () => {
    vi.mocked(getSecurityFindingsByIds).mockResolvedValue(
      new Map([
        [
          findingId,
          {
            id: findingId,
            created_at: '2026-05-19T08:01:00.000Z',
            status: 'open',
            severity: 'high',
            repo_full_name: 'kilo/repo',
            provider_repository_id: null,
            platform_integration_id: 'integration-a',
          } as never,
        ],
      ])
    );
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [scheduledMessage()] } as never,
      scheduledEnv()
    );

    const transition = info.mock.calls.find(
      ([message, payload]) =>
        message === 'Auto-analysis queue transition' &&
        (payload as { to_state?: string } | undefined)?.to_state === 'completed'
    );
    expect(transition?.[1]).toMatchObject({
      to_state: 'completed',
      failure_code: 'SKIPPED_NO_LONGER_ELIGIBLE',
      transition_outcome: 'applied',
      disposition: 'skipped',
    });

    const counters = info.mock.calls.find(
      ([message]) => message === 'Processed owner auto-analysis message'
    );
    expect(counters?.[1]).toMatchObject({ completed: 0, skipped: 1 });
  });
});

describe('consumeOwnerBatch batched processing', () => {
  function findingRecord(id: string, providerRepositoryId: string) {
    return {
      id,
      created_at: '2026-05-19T08:01:00.000Z',
      status: 'open',
      severity: 'high',
      repo_full_name: 'kilo/repo',
      provider_repository_id: providerRepositoryId,
      platform_integration_id: 'integration-a',
    } as never;
  }

  it('batches finding reads, resolves the actor once, and launches rows concurrently', async () => {
    const secondFindingId = secondClaim.finding_id;
    vi.mocked(claimRowsForOwner).mockResolvedValue(claimedRows([scheduledClaim, secondClaim]));
    vi.mocked(getSecurityFindingsByIds).mockResolvedValue(
      new Map([
        [findingId, findingRecord(findingId, '4242')],
        [secondFindingId, findingRecord(secondFindingId, '4242')],
      ])
    );
    let active = 0;
    let maxActive = 0;
    vi.mocked(startSecurityAnalysis).mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setImmediate(resolve));
      active -= 1;
      return { started: true, triageOnly: false };
    });
    const message = ownerMessage('dispatch-batched');

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      scheduledEnv()
    );

    expect(getSecurityFindingsByIds).toHaveBeenCalledTimes(1);
    expect(getSecurityFindingsByIds).toHaveBeenCalledWith(expect.anything(), [
      findingId,
      secondFindingId,
    ]);
    expect(resolveAutoAnalysisActor).toHaveBeenCalledTimes(1);
    expect(clearOwnerActorResolutionFailure).toHaveBeenCalledTimes(1);
    expect(maxActive).toBe(2);
    expect(startSecurityAnalysis).toHaveBeenCalledTimes(2);
    expect(message.ack).toHaveBeenCalledTimes(1);
  });

  it('marks owner actor resolution failure once and requeues every launchable row', async () => {
    const secondFindingId = secondClaim.finding_id;
    vi.mocked(claimRowsForOwner).mockResolvedValue(claimedRows([scheduledClaim, secondClaim]));
    vi.mocked(getSecurityFindingsByIds).mockResolvedValue(
      new Map([
        [findingId, findingRecord(findingId, '4242')],
        [secondFindingId, findingRecord(secondFindingId, '4242')],
      ])
    );
    vi.mocked(resolveAutoAnalysisActor).mockResolvedValue(null);
    const message = ownerMessage('dispatch-actor-failure');

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      scheduledEnv()
    );

    expect(resolveAutoAnalysisActor).toHaveBeenCalledTimes(1);
    expect(markOwnerActorResolutionFailure).toHaveBeenCalledTimes(1);
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(updateQueueFromPending).toHaveBeenCalledTimes(2);
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: queueRowId,
        status: 'queued',
        failureCode: 'ACTOR_RESOLUTION_FAILED',
      })
    );
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: secondClaim.id,
        status: 'queued',
        failureCode: 'ACTOR_RESOLUTION_FAILED',
      })
    );
    expect(message.ack).toHaveBeenCalledTimes(1);
  });

  it('does not resolve the actor when no claimed row can launch', async () => {
    vi.mocked(claimRowsForOwner).mockResolvedValue(claimedRows([scheduledClaim, secondClaim]));
    vi.mocked(getSecurityFindingsByIds).mockResolvedValue(
      new Map([
        [
          findingId,
          {
            id: findingId,
            created_at: '2026-05-19T08:01:00.000Z',
            status: 'open',
            severity: 'high',
            repo_full_name: 'kilo/repo',
            provider_repository_id: null,
            platform_integration_id: 'integration-a',
          } as never,
        ],
        // secondClaim's finding is missing, so that row fails before launch as well.
      ])
    );
    const message = ownerMessage('dispatch-actor-eligible');

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      scheduledEnv()
    );

    expect(resolveAutoAnalysisActor).not.toHaveBeenCalled();
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: queueRowId,
        status: 'completed',
        failureCode: 'SKIPPED_NO_LONGER_ELIGIBLE',
      })
    );
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: secondClaim.id,
        status: 'failed',
        failureCode: 'STATE_GUARD_REJECTED',
      })
    );
    expect(message.ack).toHaveBeenCalledTimes(1);
  });

  it('isolates transient actor lookup failures to rows that can launch', async () => {
    const secondFindingId = secondClaim.finding_id;
    vi.mocked(claimRowsForOwner).mockResolvedValue(claimedRows([scheduledClaim, secondClaim]));
    vi.mocked(getSecurityFindingsByIds).mockResolvedValue(
      new Map([
        [findingId, findingRecord(findingId, '4242')],
        [
          secondFindingId,
          {
            id: secondFindingId,
            created_at: '2026-05-19T08:01:00.000Z',
            status: 'open',
            severity: 'high',
            repo_full_name: 'kilo/repo',
            provider_repository_id: null,
            platform_integration_id: 'integration-a',
          } as never,
        ],
      ])
    );
    vi.mocked(resolveAutoAnalysisActor).mockRejectedValue(new Error('actor lookup failed'));
    const message = ownerMessage('dispatch-actor-rejected');

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      scheduledEnv()
    );

    expect(resolveAutoAnalysisActor).toHaveBeenCalledTimes(1);
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: secondClaim.id,
        status: 'completed',
        failureCode: 'SKIPPED_NO_LONGER_ELIGIBLE',
      })
    );
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: queueRowId,
        status: 'queued',
        failureCode: 'REQUEUE_TEMPORARY_PRECONDITION',
        incrementAttempt: false,
        nextRetryAt: expect.any(String),
      })
    );
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('requeues actor lookup failures without consuming the last launch attempt', async () => {
    vi.mocked(claimRowsForOwner).mockResolvedValue(
      claimedRows([
        {
          ...scheduledClaim,
          attempt_count: AUTO_ANALYSIS_MAX_ATTEMPTS - 1,
        },
      ])
    );
    vi.mocked(resolveAutoAnalysisActor).mockRejectedValue(new Error('actor lookup timed out'));
    const message = ownerMessage('dispatch-actor-lookup-retry');

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      scheduledEnv()
    );

    expect(resolveAutoAnalysisActor).toHaveBeenCalledTimes(1);
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(updateQueueFromPending).toHaveBeenCalledOnce();
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: queueRowId,
        status: 'queued',
        failureCode: 'REQUEUE_TEMPORARY_PRECONDITION',
        incrementAttempt: false,
        nextRetryAt: expect.any(String),
      })
    );
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('requeues the row when marking the owner actor resolution failure rejects', async () => {
    vi.mocked(resolveAutoAnalysisActor).mockResolvedValue(null);
    vi.mocked(markOwnerActorResolutionFailure).mockRejectedValue(
      new Error('owner state write failed')
    );
    const message = ownerMessage('dispatch-actor-failure-write');

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      scheduledEnv()
    );

    expect(markOwnerActorResolutionFailure).toHaveBeenCalledTimes(1);
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: queueRowId,
        status: 'queued',
        failureCode: 'ACTOR_RESOLUTION_FAILED',
        incrementAttempt: false,
      })
    );
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('fails rows that have not started when another row is credit-gated', async () => {
    const secondFindingId = secondClaim.finding_id;
    vi.mocked(claimRowsForOwner).mockResolvedValue(claimedRows([scheduledClaim, secondClaim]));
    vi.mocked(getSecurityFindingsByIds).mockResolvedValue(
      new Map([
        [findingId, findingRecord(findingId, '4242')],
        [secondFindingId, findingRecord(secondFindingId, '4243')],
      ])
    );
    let releaseSecondLookup!: () => void;
    const secondLookupBlocked = new Promise<void>(resolve => {
      releaseSecondLookup = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const match = /^https:\/\/api\.github\.com\/repositories\/(\d+)$/.exec(String(input));
        const repositoryId = Number(match?.[1]);
        if (repositoryId === 4243) await secondLookupBlocked;
        return Response.json({ id: repositoryId, full_name: 'kilo/repo' });
      })
    );
    vi.mocked(startSecurityAnalysis).mockImplementation(async params => {
      if (params.findingId === findingId) {
        throw new InsufficientCreditsError('Insufficient credits');
      }
      return { started: true, triageOnly: false };
    });
    vi.mocked(markOwnerCreditFailure).mockImplementation(async () => {
      releaseSecondLookup();
    });
    const message = ownerMessage('dispatch-credit-gate');

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      scheduledEnv()
    );

    expect(startSecurityAnalysis).toHaveBeenCalledTimes(1);
    expect(markOwnerCreditFailure).toHaveBeenCalledTimes(1);
    expect(transitionAnalysisStartLifecycle).toHaveBeenCalledTimes(1);
    expect(transitionAnalysisStartLifecycle).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        claim: expect.objectContaining({ queueRowId, claimToken: 'scheduled-claim-token' }),
        outcome: expect.objectContaining({ failureCode: 'INSUFFICIENT_CREDITS' }),
      })
    );
    expect(updateQueueFromPending).toHaveBeenCalledTimes(1);
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: secondClaim.id,
        status: 'failed',
        failureCode: 'INSUFFICIENT_CREDITS',
        incrementAttempt: false,
        nextRetryAt: null,
      })
    );
    expect(message.ack).toHaveBeenCalledTimes(1);
  });

  it('pauses the owner and requeues at cooldown for a permanent token failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('unexpected repository lookup', { status: 500 }))
    );
    const message = ownerMessage('dispatch-token-permanent');
    const before = Date.now();

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      {
        ...scheduledEnv(),
        GIT_TOKEN_SERVICE: {
          getTokenForRepositoryId: async () => ({
            success: false,
            reason: 'no_installation_found',
          }),
        },
      } as unknown as CloudflareEnv
    );

    expect(markOwnerTokenFailure).toHaveBeenCalledTimes(1);
    expect(markOwnerTokenFailure).toHaveBeenCalledWith(expect.anything(), {
      type: 'user',
      id: userId,
    });
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: queueRowId,
        status: 'queued',
        failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
        errorMessage: 'GitHub token unavailable: no_installation_found',
        incrementAttempt: false,
        nextRetryAt: expect.any(String),
      })
    );
    const update = vi.mocked(updateQueueFromPending).mock.calls[0]?.[1];
    expect(Date.parse(update?.nextRetryAt ?? '')).toBeGreaterThan(before + 5 * 60 * 60 * 1000);
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledTimes(1);
  });

  it('requeues the row at cooldown when marking the owner token failure rejects', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('unexpected repository lookup', { status: 500 }))
    );
    vi.mocked(markOwnerTokenFailure).mockRejectedValue(new Error('owner state write failed'));
    const message = ownerMessage('dispatch-token-failure-write');
    const before = Date.now();

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      {
        ...scheduledEnv(),
        GIT_TOKEN_SERVICE: {
          getTokenForRepositoryId: async () => ({
            success: false,
            reason: 'no_installation_found',
          }),
        },
      } as unknown as CloudflareEnv
    );

    expect(markOwnerTokenFailure).toHaveBeenCalledTimes(1);
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: queueRowId,
        status: 'queued',
        failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
        errorMessage: 'GitHub token unavailable: no_installation_found',
        incrementAttempt: false,
        nextRetryAt: expect.any(String),
      })
    );
    const update = vi.mocked(updateQueueFromPending).mock.calls[0]?.[1];
    expect(Date.parse(update?.nextRetryAt ?? '')).toBeGreaterThan(before + 5 * 60 * 60 * 1000);
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('short-circuits remaining rows in the batch once the owner is token-blocked', async () => {
    const secondFindingId = secondClaim.finding_id;
    vi.mocked(claimRowsForOwner).mockResolvedValue(claimedRows([scheduledClaim, secondClaim]));
    vi.mocked(getSecurityFindingsByIds).mockResolvedValue(
      new Map([
        [findingId, findingRecord(findingId, '4242')],
        [secondFindingId, findingRecord(secondFindingId, '4243')],
      ])
    );
    const secondLookup = Promise.withResolvers<void>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const match = /^https:\/\/api\.github\.com\/repositories\/(\d+)$/.exec(String(input));
        const repositoryId = Number(match?.[1]);
        if (repositoryId === 4243) await secondLookup.promise;
        return Response.json({ id: repositoryId, full_name: 'kilo/repo' });
      })
    );
    const getTokenForRepositoryId = vi.fn(async (params: { repositoryId: number }) =>
      params.repositoryId === 4242
        ? { success: false, reason: 'no_installation_found' }
        : { success: true, token: 'github-token' }
    );
    vi.mocked(markOwnerTokenFailure).mockImplementation(async () => {
      secondLookup.resolve();
    });
    const message = ownerMessage('dispatch-token-batch');

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      {
        ...scheduledEnv(),
        GIT_TOKEN_SERVICE: { getTokenForRepositoryId },
      } as unknown as CloudflareEnv
    );

    expect(markOwnerTokenFailure).toHaveBeenCalledTimes(1);
    expect(clearOwnerTokenFailure).not.toHaveBeenCalled();
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(updateQueueFromPending).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(updateQueueFromPending).mock.calls) {
      expect(call[1]).toEqual(
        expect.objectContaining({
          status: 'queued',
          failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
          incrementAttempt: false,
          nextRetryAt: expect.any(String),
        })
      );
    }
    expect(message.ack).toHaveBeenCalledTimes(1);
  });

  it('keeps bounded retry for a transient token failure', async () => {
    const message = ownerMessage('dispatch-token-transient');

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      {
        ...scheduledEnv(),
        GIT_TOKEN_SERVICE: {
          getTokenForRepositoryId: async () => ({ success: false, reason: 'refresh_failed' }),
        },
      } as unknown as CloudflareEnv
    );

    expect(markOwnerTokenFailure).not.toHaveBeenCalled();
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: queueRowId,
        status: 'queued',
        failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
        errorMessage: 'GitHub token unavailable: refresh_failed',
        incrementAttempt: true,
        nextRetryAt: expect.any(String),
      })
    );
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
  });

  it('keeps integration_mismatch row-scoped so an unlisted repo does not block a healthy sibling', async () => {
    const secondFindingId = secondClaim.finding_id;
    vi.mocked(claimRowsForOwner).mockResolvedValue(claimedRows([scheduledClaim, secondClaim]));
    vi.mocked(getSecurityFindingsByIds).mockResolvedValue(
      new Map([
        [findingId, findingRecord(findingId, '4242')],
        [secondFindingId, findingRecord(secondFindingId, '4243')],
      ])
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 4243, full_name: 'kilo/healthy-repo' }))
    );
    const getTokenForRepositoryId = vi.fn(async (params: { repositoryId: number }) =>
      params.repositoryId === 4242
        ? { success: false, reason: 'integration_mismatch' }
        : { success: true, token: 'github-token' }
    );
    vi.mocked(startSecurityAnalysis).mockResolvedValue({
      started: true,
      triageOnly: false,
      transition: { transitioned: true, fromState: 'pending', toState: 'running', attemptCount: 1 },
    } as never);
    const message = ownerMessage('dispatch-unlisted-repo');

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      {
        ...scheduledEnv(),
        GIT_TOKEN_SERVICE: { getTokenForRepositoryId },
      } as unknown as CloudflareEnv
    );

    expect(markOwnerTokenFailure).not.toHaveBeenCalled();
    expect(startSecurityAnalysis).toHaveBeenCalledTimes(1);
    expect(startSecurityAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({ findingId: secondFindingId })
    );
  });

  it('fails a transient token failure after the last attempt', async () => {
    vi.mocked(claimRowsForOwner).mockResolvedValue(
      claimedRows([
        {
          ...scheduledClaim,
          attempt_count: AUTO_ANALYSIS_MAX_ATTEMPTS - 1,
        },
      ])
    );
    const message = ownerMessage('dispatch-token-terminal');

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [message] } as never,
      {
        ...scheduledEnv(),
        GIT_TOKEN_SERVICE: {
          getTokenForRepositoryId: async () => ({ success: false, reason: 'refresh_failed' }),
        },
      } as unknown as CloudflareEnv
    );

    expect(markOwnerTokenFailure).not.toHaveBeenCalled();
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: queueRowId,
        status: 'failed',
        failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
        incrementAttempt: true,
        nextRetryAt: null,
      })
    );
  });

  it('fails only the orphaned finding when it has no platform integration id', async () => {
    const secondFindingId = secondClaim.finding_id;
    vi.mocked(claimRowsForOwner).mockResolvedValue(claimedRows([scheduledClaim, secondClaim]));
    vi.mocked(getSecurityFindingsByIds).mockResolvedValue(
      new Map([
        [
          findingId,
          {
            id: findingId,
            created_at: '2026-05-19T08:01:00.000Z',
            status: 'open',
            severity: 'high',
            repo_full_name: 'kilo/repo',
            provider_repository_id: '4242',
            platform_integration_id: null,
          } as never,
        ],
        [secondFindingId, findingRecord(secondFindingId, '4243')],
      ])
    );
    vi.stubGlobal('fetch', githubStandIn({ '4243': 'kilo/repo' }));

    await consumeOwnerBatch(
      {
        queue: 'security-auto-analysis-owner',
        messages: [ownerMessage('dispatch-no-integration')],
      } as never,
      scheduledEnv()
    );

    expect(markOwnerTokenFailure).not.toHaveBeenCalled();
    expect(updateQueueFromPending).toHaveBeenCalledTimes(1);
    expect(updateQueueFromPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: scheduledClaim.id,
        status: 'failed',
        failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
        errorMessage: 'GitHub token unavailable: missing_platform_integration_id',
        incrementAttempt: false,
        nextRetryAt: null,
      })
    );
    expect(startSecurityAnalysis).toHaveBeenCalledTimes(1);
    expect(startSecurityAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({
        findingId: secondFindingId,
        githubRepo: 'kilo/repo',
        githubToken: 'github-token',
      })
    );
  });

  it('clears the owner token pause after resolving a repository token', async () => {
    await consumeOwnerBatch(
      {
        queue: 'security-auto-analysis-owner',
        messages: [ownerMessage('dispatch-token-ok')],
      } as never,
      scheduledEnv()
    );

    expect(clearOwnerTokenFailure).toHaveBeenCalledTimes(1);
    expect(clearOwnerTokenFailure).toHaveBeenCalledWith(expect.anything(), {
      type: 'user',
      id: userId,
    });
    expect(startSecurityAnalysis).toHaveBeenCalledTimes(1);
  });

  it('does not count a guard-rejected lifecycle start-failure settlement', async () => {
    vi.mocked(startSecurityAnalysis).mockResolvedValue({
      started: false,
      error: 'Cloud Agent start returned HTTP 503',
      failureNeedsLifecycleTransition: true,
      failureCode: 'UPSTREAM_5XX',
    });
    vi.mocked(transitionAnalysisStartLifecycle).mockResolvedValue({
      transitioned: false,
      fromState: 'pending',
      attemptCount: 1,
    });
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await consumeOwnerBatch(
      { queue: 'security-auto-analysis-owner', messages: [scheduledMessage()] } as never,
      scheduledEnv()
    );

    const rejected = warn.mock.calls.find(
      ([message]) => message === 'Auto-analysis queue transition was not applied'
    );
    expect(rejected?.[1]).toMatchObject({
      to_state: 'queued',
      failure_code: 'UPSTREAM_5XX',
      transition_outcome: 'guard_rejected',
      disposition: 'requeued',
    });
    const summary = info.mock.calls.find(
      ([message]) => message === 'Processed owner auto-analysis message'
    );
    expect(summary?.[1]).toMatchObject({
      failed: 0,
      requeued: 0,
      skipped: 0,
      completed: 0,
    });
  });

  it.each([
    { attemptCount: 0, expectedStatus: 'queued', counts: { failed: 0, requeued: 1 } },
    {
      attemptCount: AUTO_ANALYSIS_MAX_ATTEMPTS - 1,
      expectedStatus: 'failed',
      counts: { failed: 1, requeued: 0 },
    },
  ])(
    'counts a lifecycle start failure at attempt $attemptCount as $expectedStatus',
    async ({ attemptCount, expectedStatus, counts }) => {
      vi.mocked(claimRowsForOwner).mockResolvedValue({
        rows: [
          {
            id: queueRowId,
            finding_id: findingId,
            claim_token: 'scheduled-claim-token',
            attempt_count: attemptCount,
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
      vi.mocked(startSecurityAnalysis).mockResolvedValue({
        started: false,
        error: 'Cloud Agent start returned HTTP 503',
        failureNeedsLifecycleTransition: true,
        failureCode: 'UPSTREAM_5XX',
      });
      vi.mocked(transitionAnalysisStartLifecycle).mockResolvedValue({
        transitioned: true,
        fromState: 'pending',
        attemptCount: attemptCount + 1,
      });
      const info = vi.spyOn(logger, 'info').mockImplementation(() => {});

      await consumeOwnerBatch(
        { queue: 'security-auto-analysis-owner', messages: [scheduledMessage()] } as never,
        scheduledEnv()
      );

      const transition = info.mock.calls.find(
        ([message, payload]) =>
          message === 'Auto-analysis queue transition' &&
          (payload as { to_state?: string } | undefined)?.to_state === expectedStatus
      );
      expect(transition?.[1]).toMatchObject({
        to_state: expectedStatus,
        failure_code: 'UPSTREAM_5XX',
        transition_outcome: 'applied',
      });
      const summary = info.mock.calls.find(
        ([message]) => message === 'Processed owner auto-analysis message'
      );
      expect(summary?.[1]).toMatchObject(counts);
    }
  );

  it.each([
    { transitioned: true, counts: { failed: 1, requeued: 0 } },
    { transitioned: false, counts: { failed: 0, requeued: 0 } },
  ])(
    'settles an unconfirmed registration through the lifecycle (transitioned: $transitioned)',
    async ({ transitioned, counts }) => {
      vi.mocked(startSecurityAnalysis).mockResolvedValue({
        started: false,
        error: UNCONFIRMED_SESSION_REGISTRATION_MESSAGE,
        registrationUnconfirmed: true,
      });
      vi.mocked(transitionAnalysisStartLifecycle).mockResolvedValue({
        transitioned,
        fromState: 'pending',
        attemptCount: 1,
      });
      const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

      await consumeOwnerBatch(
        { queue: 'security-auto-analysis-owner', messages: [scheduledMessage()] } as never,
        scheduledEnv()
      );

      if (transitioned) {
        const applied = info.mock.calls.find(
          ([message, payload]) =>
            message === 'Auto-analysis queue transition' &&
            (payload as { to_state?: string } | undefined)?.to_state === 'failed'
        );
        expect(applied?.[1]).toMatchObject({
          to_state: 'failed',
          failure_code: 'START_CALL_AMBIGUOUS',
          transition_outcome: 'applied',
        });
      } else {
        const rejected = warn.mock.calls.find(
          ([message]) => message === 'Auto-analysis queue transition was not applied'
        );
        expect(rejected?.[1]).toMatchObject({
          to_state: 'failed',
          failure_code: 'START_CALL_AMBIGUOUS',
          transition_outcome: 'guard_rejected',
        });
      }
      const summary = info.mock.calls.find(
        ([message]) => message === 'Processed owner auto-analysis message'
      );
      expect(summary?.[1]).toMatchObject(counts);
    }
  );

  it.each([
    { transitioned: true, counts: { failed: 1, requeued: 0 } },
    { transitioned: false, counts: { failed: 0, requeued: 0 } },
  ])(
    'settles a credit-gated start through the lifecycle (transitioned: $transitioned)',
    async ({ transitioned, counts }) => {
      vi.mocked(startSecurityAnalysis).mockRejectedValue(
        new InsufficientCreditsError('Insufficient credits')
      );
      vi.mocked(transitionAnalysisStartLifecycle).mockResolvedValue({
        transitioned,
        fromState: 'running',
        attemptCount: 0,
      });
      const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

      await consumeOwnerBatch(
        { queue: 'security-auto-analysis-owner', messages: [scheduledMessage()] } as never,
        scheduledEnv()
      );

      if (transitioned) {
        const applied = info.mock.calls.find(
          ([message, payload]) =>
            message === 'Auto-analysis queue transition' &&
            (payload as { to_state?: string } | undefined)?.to_state === 'failed'
        );
        expect(applied?.[1]).toMatchObject({
          to_state: 'failed',
          failure_code: 'INSUFFICIENT_CREDITS',
          transition_outcome: 'applied',
        });
      } else {
        const rejected = warn.mock.calls.find(
          ([message]) => message === 'Auto-analysis queue transition was not applied'
        );
        expect(rejected?.[1]).toMatchObject({
          to_state: 'failed',
          failure_code: 'INSUFFICIENT_CREDITS',
          transition_outcome: 'guard_rejected',
        });
      }
      const summary = info.mock.calls.find(
        ([message]) => message === 'Processed owner auto-analysis message'
      );
      expect(summary?.[1]).toMatchObject(counts);
    }
  );
});

describe('settleScheduledLifecycleClaim', () => {
  const row = {
    id: queueRowId,
    finding_id: findingId,
    claim_token: 'scheduled-claim-token',
    attempt_count: 1,
    owned_by_organization_id: null,
    owned_by_user_id: userId,
  };
  const owner = { type: 'user', id: userId } as const;

  it('increments failed or requeued counters only on applied transitions and logs context', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    vi.mocked(transitionAnalysisStartLifecycle).mockResolvedValueOnce({
      transitioned: true,
      fromState: 'running',
      attemptCount: 2,
    });
    const failedCounters = { failed: 0, requeued: 0 };
    await expect(
      settleScheduledLifecycleClaim({
        db: {} as never,
        jobId: 'job-1',
        counters: failedCounters,
        row,
        owner,
        outcome: {
          errorMessage: 'upstream failure',
          queueStatus: 'failed',
          failureCode: 'UPSTREAM_5XX',
          incrementAttempt: true,
          nextRetryAt: null,
        },
        attemptCount: 2,
        actor: { userId, mode: 'owner' },
      })
    ).resolves.toBe('applied');
    expect(failedCounters).toEqual({ failed: 1, requeued: 0 });
    expect(info).toHaveBeenCalledWith(
      'Auto-analysis queue transition',
      expect.objectContaining({
        job_id: 'job-1',
        queue_id: queueRowId,
        finding_id: findingId,
        from_state: 'running',
        to_state: 'failed',
        disposition: 'failed',
        failure_code: 'UPSTREAM_5XX',
        attempt_count: 2,
        actor_user_id: userId,
        actor_resolution_mode: 'owner',
        transition_outcome: 'applied',
      })
    );

    vi.mocked(transitionAnalysisStartLifecycle).mockResolvedValueOnce({
      transitioned: true,
      fromState: 'pending',
      attemptCount: 1,
    });
    const requeuedCounters = { failed: 0, requeued: 0 };
    await expect(
      settleScheduledLifecycleClaim({
        db: {} as never,
        jobId: 'job-2',
        counters: requeuedCounters,
        row,
        owner,
        outcome: {
          errorMessage: 'insufficient credits',
          queueStatus: 'queued',
          failureCode: 'INSUFFICIENT_CREDITS',
          incrementAttempt: false,
          nextRetryAt: '2026-05-19T09:00:00.000Z',
        },
        attemptCount: 1,
      })
    ).resolves.toBe('applied');
    expect(requeuedCounters).toEqual({ failed: 0, requeued: 1 });
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves counters untouched and logs a warning on guard-rejected settlements', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.mocked(transitionAnalysisStartLifecycle).mockResolvedValueOnce({
      transitioned: false,
      fromState: null,
      attemptCount: null,
    });

    const counters = { failed: 0, requeued: 0 };
    await expect(
      settleScheduledLifecycleClaim({
        db: {} as never,
        jobId: 'job-3',
        counters,
        row,
        owner,
        outcome: {
          errorMessage: 'upstream failure',
          queueStatus: 'failed',
          failureCode: 'UPSTREAM_5XX',
          incrementAttempt: true,
          nextRetryAt: null,
        },
        attemptCount: 3,
      })
    ).resolves.toBe('guard_rejected');

    expect(counters).toEqual({ failed: 0, requeued: 0 });
    expect(info).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'Auto-analysis queue transition was not applied',
      expect.objectContaining({
        job_id: 'job-3',
        from_state: 'pending',
        to_state: 'failed',
        attempt_count: 3,
        failure_code: 'UPSTREAM_5XX',
        transition_outcome: 'guard_rejected',
      })
    );
  });

  it('retries only the lifecycle transition once when retryOnce is enabled', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    vi.mocked(transitionAnalysisStartLifecycle)
      .mockRejectedValueOnce(new Error('transient db write failure'))
      .mockResolvedValueOnce({
        transitioned: true,
        fromState: 'pending',
        attemptCount: 2,
      });

    const counters = { failed: 0, requeued: 0 };
    await expect(
      settleScheduledLifecycleClaim({
        db: {} as never,
        jobId: 'job-4',
        counters,
        row,
        owner,
        outcome: {
          errorMessage: UNCONFIRMED_SESSION_REGISTRATION_MESSAGE,
          queueStatus: 'failed',
          failureCode: 'START_CALL_AMBIGUOUS',
          incrementAttempt: true,
          nextRetryAt: null,
        },
        attemptCount: 1,
        retryOnce: true,
      })
    ).resolves.toBe('applied');

    expect(transitionAnalysisStartLifecycle).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenCalledTimes(1);
    expect(counters).toEqual({ failed: 1, requeued: 0 });

    vi.mocked(transitionAnalysisStartLifecycle)
      .mockRejectedValueOnce(new Error('first failure'))
      .mockRejectedValueOnce(new Error('second failure'));
    await expect(
      settleScheduledLifecycleClaim({
        db: {} as never,
        jobId: 'job-5',
        counters,
        row,
        owner,
        outcome: {
          errorMessage: UNCONFIRMED_SESSION_REGISTRATION_MESSAGE,
          queueStatus: 'failed',
          failureCode: 'START_CALL_AMBIGUOUS',
          incrementAttempt: true,
          nextRetryAt: null,
        },
        attemptCount: 1,
        retryOnce: true,
      })
    ).rejects.toThrow('second failure');
    expect(counters).toEqual({ failed: 1, requeued: 0 });
  });
});
