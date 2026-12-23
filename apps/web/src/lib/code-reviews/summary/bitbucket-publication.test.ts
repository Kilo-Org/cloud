import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { PlatformIntegration } from '@kilocode/db/schema';
import { BITBUCKET_MAX_REPOSITORY_ITEMS } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import type { verifyBitbucketReviewSummaryForCompletion as VerifyBitbucketReviewSummaryForCompletion } from './bitbucket-publication';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetUnblockedBotUserForOrg = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockFetchSummary = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockLogExceptInTest = jest.fn<any>();

jest.mock('@/lib/bot-users/bot-user-service', () => ({
  getUnblockedBotUserForOrg: (...args: unknown[]) => mockGetUnblockedBotUserForOrg(...args),
}));
jest.mock('@/lib/integrations/platforms/bitbucket/token-service-client', () => ({
  fetchBitbucketCodeReviewSummaryFromTokenService: (...args: unknown[]) =>
    mockFetchSummary(...args),
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: (...args: unknown[]) => mockLogExceptInTest(...args),
}));

let verifyBitbucketReviewSummaryForCompletion: typeof VerifyBitbucketReviewSummaryForCompletion;

beforeAll(async () => {
  ({ verifyBitbucketReviewSummaryForCompletion } = await import('./bitbucket-publication'));
});

const organizationId = '11111111-1111-4111-8111-111111111111';
const reviewId = '22222222-2222-4222-8222-222222222222';
const workspaceUuid = '33333333-3333-4333-8333-333333333333';
const integrationId = '44444444-4444-4444-8444-444444444444';
const repositoryUuid = '55555555-5555-4555-8555-555555555555';
const botUserId = 'bot-code-review-fixture';
const attemptStartedAt = '2026-06-24T13:30:00.000Z';

function integration(overrides: Partial<PlatformIntegration> = {}): PlatformIntegration {
  return {
    id: integrationId,
    platform: 'bitbucket',
    integration_type: 'workspace_access_token',
    owned_by_organization_id: organizationId,
    owned_by_user_id: null,
    integration_status: 'active',
    suspended_at: null,
    auth_invalid_at: null,
    platform_installation_id: null,
    github_disconnected_at: null,
    platform_account_id: `{${workspaceUuid.toUpperCase()}}`,
    platform_account_login: 'acme',
    repositories: [
      { id: repositoryUuid, name: 'widgets', full_name: 'acme/widgets', private: true },
    ],
    ...overrides,
  } as PlatformIntegration;
}

const review = {
  id: reviewId,
  owned_by_organization_id: organizationId,
  repo_full_name: 'acme/widgets',
  pr_number: 42,
  provider_repository_id: repositoryUuid,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGetUnblockedBotUserForOrg.mockResolvedValue({ id: botUserId });
  mockFetchSummary.mockResolvedValue({ success: true, summary: null });
});

describe('verifyBitbucketReviewSummaryForCompletion', () => {
  it('records published when the broker finds a summary updated during the attempt', async () => {
    mockFetchSummary.mockResolvedValue({
      success: true,
      summary: { commentId: 7, updatedAt: '2026-06-24T13:45:00.000Z' },
    });

    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review,
        integration: integration(),
        attemptStartedAt,
      })
    ).resolves.toEqual({ kind: 'published', commentId: 7 });

    expect(mockFetchSummary).toHaveBeenCalledWith({
      botUserId,
      organizationId,
      workspace: {
        integrationId,
        workspaceUuid,
        workspaceSlug: 'acme',
      },
      repository: {
        repositoryUuid,
        repositoryFullName: 'acme/widgets',
      },
      pullRequestId: 42,
    });
  });

  it('records missing when the complete read finds no summary', async () => {
    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review,
        integration: integration(),
        attemptStartedAt,
      })
    ).resolves.toEqual({ kind: 'missing' });
  });

  it('records missing for a stale summary from a previous attempt', async () => {
    mockFetchSummary.mockResolvedValue({
      success: true,
      summary: { commentId: 7, updatedAt: '2026-05-01T00:00:00.000Z' },
    });

    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review,
        integration: integration(),
        attemptStartedAt,
      })
    ).resolves.toEqual({ kind: 'missing' });
  });

  it('stays unknown when the broker read fails', async () => {
    mockFetchSummary.mockRejectedValue(new Error('broker unavailable'));

    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review,
        integration: integration(),
        attemptStartedAt,
      })
    ).resolves.toEqual({ kind: 'unknown', reason: 'summary_read_failed' });
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      '[code-review-status] code_review_bitbucket_summary_unverified',
      {
        event: 'code_review_bitbucket_summary_unverified',
        reason: 'summary_read_failed',
        reviewId,
      }
    );
  });

  it('stays unknown when the broker refuses the read', async () => {
    mockFetchSummary.mockResolvedValue({ success: false, reason: 'reconnect_required' });

    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review,
        integration: integration(),
        attemptStartedAt,
      })
    ).resolves.toEqual({ kind: 'unknown', reason: 'summary_read_failed' });
  });

  it('stays unknown when a present summary cannot be attributed to the attempt', async () => {
    mockFetchSummary.mockResolvedValue({
      success: true,
      summary: { commentId: 7, updatedAt: '2026-06-24T13:45:00.000Z' },
    });

    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review,
        integration: integration(),
        attemptStartedAt: null,
      })
    ).resolves.toEqual({ kind: 'unknown', reason: 'attempt_time_unavailable' });
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      '[code-review-status] code_review_bitbucket_summary_unverified',
      expect.objectContaining({ reason: 'attempt_time_unavailable', reviewId })
    );
  });

  it('stays unknown when the summary time is unreadable', async () => {
    mockFetchSummary.mockResolvedValue({
      success: true,
      summary: { commentId: 7, updatedAt: 'not-a-date' },
    });

    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review,
        integration: integration(),
        attemptStartedAt,
      })
    ).resolves.toEqual({ kind: 'unknown', reason: 'summary_time_unavailable' });
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      '[code-review-status] code_review_bitbucket_summary_unverified',
      expect.objectContaining({ reason: 'summary_time_unavailable', reviewId })
    );
  });

  it('bounds a stalled broker read and records a timeout reason', async () => {
    mockFetchSummary.mockReturnValue(new Promise(() => {}));

    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review,
        integration: integration(),
        attemptStartedAt,
        timeoutMs: 5,
      })
    ).resolves.toEqual({ kind: 'unknown', reason: 'verification_timeout' });
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      '[code-review-status] code_review_bitbucket_summary_unverified',
      expect.objectContaining({ reason: 'verification_timeout', reviewId })
    );
  });

  it('stays unknown without a Code Reviewer bot and never reads the provider', async () => {
    mockGetUnblockedBotUserForOrg.mockResolvedValue(null);

    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review,
        integration: integration(),
        attemptStartedAt,
      })
    ).resolves.toEqual({ kind: 'unknown', reason: 'bot_unavailable' });
    expect(mockFetchSummary).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'another platform',
      value: integration({ platform: 'github' }),
      reason: 'integration_unavailable',
    },
    {
      name: 'a connection that needs reconnecting',
      value: integration({ auth_invalid_at: '2026-06-24T00:00:00.000Z' }),
      reason: 'integration_unavailable',
    },
    {
      name: 'a suspended integration',
      value: integration({ suspended_at: '2026-06-24T00:00:00.000Z' }),
      reason: 'integration_unavailable',
    },
    {
      name: 'a disconnected GitHub integration row',
      value: integration({ github_disconnected_at: '2026-06-24T00:00:00.000Z' }),
      reason: 'integration_unavailable',
    },
    {
      name: 'a malformed workspace UUID',
      value: integration({ platform_account_id: 'not-a-uuid' }),
      reason: 'workspace_unavailable',
    },
    {
      name: 'a stored repository that is no longer in the cache',
      value: integration({
        repositories: [
          {
            id: '99999999-9999-4999-8999-999999999999',
            name: 'widgets',
            full_name: 'acme/widgets',
            private: true,
          },
        ],
      }),
      reason: 'repository_unavailable',
    },
  ])('stays unknown for $name and never reads the provider', async ({ value, reason }) => {
    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review,
        integration: value,
        attemptStartedAt,
      })
    ).resolves.toEqual({ kind: 'unknown', reason });
    expect(mockFetchSummary).not.toHaveBeenCalled();
  });

  it('stays unknown when the review has no provider repository id', async () => {
    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review: { ...review, provider_repository_id: null },
        integration: integration(),
        attemptStartedAt,
      })
    ).resolves.toEqual({ kind: 'unknown', reason: 'repository_unavailable' });
    expect(mockGetUnblockedBotUserForOrg).not.toHaveBeenCalled();
    expect(mockFetchSummary).not.toHaveBeenCalled();
  });

  it('rejects a repository cache that exceeds the configured ceiling', async () => {
    const repositories = Array.from({ length: BITBUCKET_MAX_REPOSITORY_ITEMS + 1 }, () => ({
      id: '99999999-9999-4999-8999-999999999999',
      name: 'cache',
      full_name: 'acme/cache',
      private: true,
    }));
    repositories[0] = {
      id: repositoryUuid,
      name: 'widgets',
      full_name: 'acme/widgets',
      private: true,
    };

    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review,
        integration: integration({ repositories }),
        attemptStartedAt,
      })
    ).resolves.toEqual({ kind: 'unknown', reason: 'repository_unavailable' });
    expect(mockGetUnblockedBotUserForOrg).not.toHaveBeenCalled();
    expect(mockFetchSummary).not.toHaveBeenCalled();
  });

  it('rejects a non-array repository cache', async () => {
    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review,
        integration: integration({
          repositories: {
            [repositoryUuid]: 'acme/widgets',
          } as unknown as PlatformIntegration['repositories'],
        }),
        attemptStartedAt,
      })
    ).resolves.toEqual({ kind: 'unknown', reason: 'repository_unavailable' });
    expect(mockGetUnblockedBotUserForOrg).not.toHaveBeenCalled();
    expect(mockFetchSummary).not.toHaveBeenCalled();
  });

  it('rejects a matched repository entry that fails schema validation', async () => {
    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review: { ...review, provider_repository_id: 'not-a-uuid' },
        integration: integration({
          repositories: [
            { id: 'not-a-uuid', name: 'widgets', full_name: 'acme/widgets', private: true },
          ],
        }),
        attemptStartedAt,
      })
    ).resolves.toEqual({ kind: 'unknown', reason: 'repository_unavailable' });
    expect(mockGetUnblockedBotUserForOrg).not.toHaveBeenCalled();
    expect(mockFetchSummary).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'a repository in another workspace', fullName: 'other/widgets' },
    { name: 'a repository name with an extra path segment', fullName: 'acme/widgets/extra' },
  ])('stays unknown for $name', async ({ fullName }) => {
    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review: { ...review, repo_full_name: fullName },
        integration: integration({
          repositories: [
            { id: repositoryUuid, name: 'widgets', full_name: fullName, private: true },
          ],
        }),
        attemptStartedAt,
      })
    ).resolves.toEqual({ kind: 'unknown', reason: 'repository_unavailable' });
    expect(mockGetUnblockedBotUserForOrg).not.toHaveBeenCalled();
    expect(mockFetchSummary).not.toHaveBeenCalled();
  });

  it('resolves the target repository alongside malformed unrelated cache entries', async () => {
    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review,
        integration: integration({
          repositories: [
            null,
            'not-a-repository',
            { id: 42, full_name: null },
            { id: '99999999-9999-4999-8999-999999999999', full_name: 'acme/other' },
            { id: repositoryUuid, name: 'widgets', full_name: 'acme/widgets', private: true },
            { broken: true },
          ] as unknown as PlatformIntegration['repositories'],
        }),
        attemptStartedAt,
      })
    ).resolves.toEqual({ kind: 'missing' });
    expect(mockFetchSummary).toHaveBeenCalled();
  });

  it('does not parse or copy unrelated entries and stops scanning after the match', async () => {
    let unrelatedFullNameReads = 0;
    let trailingReads = 0;
    const unrelated = {
      id: '99999999-9999-4999-8999-999999999999',
      name: 'other',
      private: false,
    };
    Object.defineProperty(unrelated, 'full_name', {
      enumerable: true,
      get() {
        unrelatedFullNameReads += 1;
        return 'acme/other';
      },
    });
    const trailing = { name: 'trailing', private: false };
    Object.defineProperty(trailing, 'id', {
      enumerable: true,
      get() {
        trailingReads += 1;
        return repositoryUuid;
      },
    });
    Object.defineProperty(trailing, 'full_name', {
      enumerable: true,
      get() {
        trailingReads += 1;
        return 'acme/widgets';
      },
    });

    await expect(
      verifyBitbucketReviewSummaryForCompletion({
        review,
        integration: integration({
          repositories: [
            unrelated,
            { id: repositoryUuid, name: 'widgets', full_name: 'acme/widgets', private: true },
            trailing,
          ] as unknown as PlatformIntegration['repositories'],
        }),
        attemptStartedAt,
      })
    ).resolves.toEqual({ kind: 'missing' });

    expect(unrelatedFullNameReads).toBe(0);
    expect(trailingReads).toBe(0);
    expect(mockFetchSummary).toHaveBeenCalled();
  });
});
