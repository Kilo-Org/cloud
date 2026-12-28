const mockGetAgentConfig = jest.fn();
const mockResolveIntegration = jest.fn();
const mockGetManualConfig = jest.fn();
const mockEnsureGitLabInstance = jest.fn();
const mockGetProjectToken = jest.fn();
const mockFetchGitLabUser = jest.fn();
const mockGetGitHubAppBotUserId = jest.fn(() => '4242');
const mockFetchGitHubInstallationDetails = jest.fn();
const mockReadGitHubChangedPaths = jest.fn();
const mockRecheckGitHub = jest.fn();
const mockResolveGitHub = jest.fn();
const mockCreateGitHubThreadResolutionClient = jest.fn();
const mockReadGitLabChangedPaths = jest.fn();
const mockRecheckGitLab = jest.fn();
const mockResolveGitLab = jest.fn();
const mockLog = jest.fn();

jest.mock('@/lib/agent-config/db/agent-configs', () => ({
  getAgentConfigForOwner: (...args: unknown[]) => mockGetAgentConfig(...args),
}));

jest.mock('@/lib/code-reviews/provider-integration', () => ({
  reviewOwnerScope: () => ({ type: 'user', id: 'user-1' }),
  resolveReviewProviderIntegration: (...args: unknown[]) => mockResolveIntegration(...args),
}));

jest.mock('@/lib/code-reviews/manual-config', () => ({
  getManualCodeReviewConfig: (...args: unknown[]) => mockGetManualConfig(...args),
}));

jest.mock('@/lib/code-reviews/platform/gitlab-access', () => ({
  ensureGitLabReviewInstance: (...args: unknown[]) => mockEnsureGitLabInstance(...args),
}));

jest.mock('@/lib/integrations/gitlab-service', () => ({
  getOrCreateProjectAccessToken: (...args: unknown[]) => mockGetProjectToken(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  fetchGitLabUser: (...args: unknown[]) => mockFetchGitLabUser(...args),
}));

jest.mock('@/lib/integrations/platforms/github/app-identity', () => {
  class GitHubAppIdentityError extends Error {
    readonly reason: string;

    constructor(reason: string) {
      super(reason);
      this.name = 'GitHubAppIdentityError';
      this.reason = reason;
    }
  }

  return {
    getGitHubAppBotUserId: () => mockGetGitHubAppBotUserId(),
    GitHubAppIdentityError,
  };
});

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  fetchGitHubInstallationDetails: (...args: unknown[]) =>
    mockFetchGitHubInstallationDetails(...args),
}));

jest.mock('@/lib/provider-review/github-thread-resolution', () => ({
  createGitHubThreadResolutionClient: (...args: unknown[]) =>
    mockCreateGitHubThreadResolutionClient(...args),
  readGitHubChangedPaths: (...args: unknown[]) => mockReadGitHubChangedPaths(...args),
  recheckGitHubCandidate: (...args: unknown[]) => mockRecheckGitHub(...args),
  resolveGitHubThread: (...args: unknown[]) => mockResolveGitHub(...args),
}));

jest.mock('@/lib/provider-review/gitlab-thread-resolution', () => ({
  readGitLabChangedPaths: (...args: unknown[]) => mockReadGitLabChangedPaths(...args),
  recheckGitLabCandidate: (...args: unknown[]) => mockRecheckGitLab(...args),
  resolveGitLabThread: (...args: unknown[]) => mockResolveGitLab(...args),
}));

jest.mock('@/lib/provider-review/gitlab-authorization', () => {
  class GitLabReviewError extends Error {
    constructor(readonly kind: string) {
      super(kind);
    }
  }
  return { GitLabReviewError };
});

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: (...args: unknown[]) => mockLog(...args),
}));

import type { CloudAgentCodeReview } from '@kilocode/db/schema';
import { GitHubAppIdentityError } from '@/lib/integrations/platforms/github/app-identity';
import { deriveThreadResolutionManifestNonce } from '@/lib/provider-review/thread-resolution-contract';
import { resolveConfirmedReviewThreads } from './completion';

const PREVIOUS = 'a'.repeat(40);
const PINNED = 'b'.repeat(40);
const INTEGRATION_ID = '00000000-0000-4000-8000-000000000001';
const THREAD_RES_SECRET = 'test-callback-token-secret';
const THREAD_RES_NONCE = deriveThreadResolutionManifestNonce('review-1', THREAD_RES_SECRET);

function review(overrides: Partial<CloudAgentCodeReview> = {}): CloudAgentCodeReview {
  return {
    id: 'review-1',
    platform: 'github',
    platform_integration_id: INTEGRATION_ID,
    repo_full_name: 'o/r',
    pr_number: 1,
    owned_by_user_id: 'user-1',
    owned_by_organization_id: null,
    provider_repository_id: '123',
    platform_project_id: null,
    gitlab_instance_url: null,
    head_sha: PINNED,
    manual_config: null,
    ...overrides,
  } as CloudAgentCodeReview;
}

function integration(overrides: Record<string, unknown> = {}) {
  return {
    id: INTEGRATION_ID,
    platform: 'github',
    integration_status: 'active',
    auth_invalid_at: null,
    suspended_at: null,
    github_disconnected_at: null,
    platform_installation_id: 'inst-1',
    github_app_type: 'standard',
    ...overrides,
  };
}

function binding(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    platform: 'github',
    ownerType: 'user',
    ownerId: 'user-1',
    integrationId: INTEGRATION_ID,
    providerRepositoryId: '123',
    repoFullName: 'o/r',
    prNumber: 1,
    previousHeadSha: PREVIOUS,
    pinnedHeadSha: PINNED,
    candidates: [
      {
        threadId: 'THREAD_1',
        rootCommentId: '900',
        path: 'src/a.ts',
        line: 10,
        issueExcerpt: 'Excerpt',
        rootUpdatedAt: '2026-01-01T00:00:00Z',
        reviewedHeadSha: PREVIOUS,
      },
    ],
    ...overrides,
  };
}

function evidence(commentId: number) {
  return { commentId, rootCause: 'Old cause', change: 'New change' };
}

function marker(entries: unknown[], nonce: string | null = THREAD_RES_NONCE): string {
  const header = nonce === null ? '' : ` nonce=${nonce}`;
  return `<!-- kilo-review-thread-resolution:v1${header}\n${JSON.stringify({ resolved: entries })}\n-->`;
}

const owner = { type: 'user' as const, id: 'user-1', userId: 'user-1' };

function params(overrides: Record<string, unknown> = {}) {
  return {
    review: review(),
    attemptId: 'attempt-1',
    threadResolution: binding(),
    lastAssistantMessageText: marker([evidence(900)]),
    owner,
    callbackTokenSecret: THREAD_RES_SECRET,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetManualConfig.mockReturnValue(null);
  mockGetAgentConfig.mockResolvedValue({
    config: { auto_resolve_fixed_threads: true },
  });
  mockResolveIntegration.mockResolvedValue(integration());
  mockFetchGitHubInstallationDetails.mockResolvedValue({
    permissions: { pull_requests: 'write' },
  });
  mockCreateGitHubThreadResolutionClient.mockResolvedValue({ shared: true });
  mockReadGitHubChangedPaths.mockResolvedValue(new Set(['src/a.ts']));
  mockRecheckGitHub.mockResolvedValue({
    ok: true,
    threadId: 'THREAD_1',
    rootCommentId: '900',
  });
  mockResolveGitHub.mockResolvedValue(undefined);
  mockEnsureGitLabInstance.mockResolvedValue('https://gitlab.example.com');
  mockGetProjectToken.mockResolvedValue('prat');
  mockFetchGitLabUser.mockResolvedValue({ id: 5, username: 'kilo-bot' });
  mockReadGitLabChangedPaths.mockResolvedValue(new Set(['src/a.ts']));
  mockRecheckGitLab.mockResolvedValue({
    ok: true,
    threadId: 'THREAD_1',
    rootCommentId: '900',
  });
  mockResolveGitLab.mockResolvedValue(undefined);
});

describe('resolveConfirmedReviewThreads', () => {
  it('does nothing for a manual review that does not publish to the provider', async () => {
    mockGetManualConfig.mockReturnValue({ outputMode: 'kilo' });
    await resolveConfirmedReviewThreads(params());
    expect(mockGetAgentConfig).not.toHaveBeenCalled();
    expect(mockResolveGitHub).not.toHaveBeenCalled();
  });

  it('does nothing for a manual GitLab review that publishes', async () => {
    mockGetManualConfig.mockReturnValue({ outputMode: 'provider' });
    await resolveConfirmedReviewThreads(
      params({
        review: review({ platform: 'gitlab' }),
        threadResolution: binding({ platform: 'gitlab' }),
      })
    );
    expect(mockGetAgentConfig).not.toHaveBeenCalled();
    expect(mockResolveGitLab).not.toHaveBeenCalled();
  });

  it('resolves a confirmed fixed thread for a manual review that publishes', async () => {
    mockGetManualConfig.mockReturnValue({ outputMode: 'provider' });
    await resolveConfirmedReviewThreads(params());
    expect(mockResolveGitHub).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'THREAD_1' })
    );
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_resolved',
      expect.objectContaining({ reviewId: 'review-1' })
    );
  });

  it('stops when the owner turned the setting off after dispatch', async () => {
    mockGetAgentConfig.mockResolvedValue({
      config: { auto_resolve_fixed_threads: false },
    });
    await resolveConfirmedReviewThreads(params());
    expect(mockGetGitHubAppBotUserId).not.toHaveBeenCalled();
    expect(mockFetchGitHubInstallationDetails).not.toHaveBeenCalled();
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_opt_in_off',
      expect.objectContaining({ reviewId: 'review-1' })
    );
  });

  it('stops when the setting is missing after dispatch', async () => {
    mockGetAgentConfig.mockResolvedValue({ config: {} });
    await resolveConfirmedReviewThreads(params());
    expect(mockGetGitHubAppBotUserId).not.toHaveBeenCalled();
    expect(mockFetchGitHubInstallationDetails).not.toHaveBeenCalled();
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_opt_in_off',
      expect.objectContaining({ reviewId: 'review-1' })
    );
  });

  it('stops before a provider call when the app identity is not verified', async () => {
    mockGetGitHubAppBotUserId.mockImplementationOnce(() => {
      throw new GitHubAppIdentityError('app_id_unknown');
    });
    await resolveConfirmedReviewThreads(params());
    expect(mockFetchGitHubInstallationDetails).not.toHaveBeenCalled();
    expect(mockRecheckGitHub).not.toHaveBeenCalled();
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_integration_unavailable',
      expect.objectContaining({
        reason: 'app_identity_unverified',
        identityReason: 'app_id_unknown',
      })
    );
  });

  it('stops when the installation no longer grants pull-request write', async () => {
    mockFetchGitHubInstallationDetails.mockResolvedValue({
      permissions: { pull_requests: 'read' },
    });
    await resolveConfirmedReviewThreads(params());
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_integration_unavailable',
      expect.objectContaining({ reason: 'installation_permission_missing' })
    );
  });

  it('stops when the integration is no longer active', async () => {
    mockResolveIntegration.mockResolvedValue(integration({ integration_status: 'inactive' }));
    await resolveConfirmedReviewThreads(params());
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_integration_unavailable',
      expect.objectContaining({ reason: 'integration_inactive' })
    );
  });

  it.each([
    ['suspended', { suspended_at: '2026-01-01T00:00:00Z' }],
    ['disconnected', { github_disconnected_at: '2026-01-01T00:00:00Z' }],
  ])('stops a %s integration before any provider call', async (_label, fields) => {
    mockResolveIntegration.mockResolvedValue(integration(fields));
    await resolveConfirmedReviewThreads(params());
    expect(mockCreateGitHubThreadResolutionClient).not.toHaveBeenCalled();
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_integration_unavailable',
      expect.objectContaining({ reason: 'integration_inactive' })
    );
  });

  it('rejects an invalid or mismatched binding', async () => {
    await resolveConfirmedReviewThreads(params({ threadResolution: { version: 1 } }));
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_binding_invalid',
      expect.anything()
    );

    await resolveConfirmedReviewThreads(
      params({ threadResolution: binding({ repoFullName: 'other/repo' }) })
    );
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_binding_invalid',
      expect.objectContaining({ reason: 'identity_mismatch' })
    );
  });

  it('writes nothing when the marker is absent or invalid', async () => {
    await resolveConfirmedReviewThreads(params({ lastAssistantMessageText: 'Review complete.' }));
    expect(mockResolveGitHub).not.toHaveBeenCalled();

    await resolveConfirmedReviewThreads(
      params({
        lastAssistantMessageText: '<!-- kilo-review-thread-resolution:v1 {bad-json -->',
      })
    );
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_manifest_invalid',
      expect.anything()
    );
  });

  it('ignores a comment id outside the dispatch binding', async () => {
    await resolveConfirmedReviewThreads(
      params({ lastAssistantMessageText: marker([evidence(999)]) })
    );
    expect(mockRecheckGitHub).not.toHaveBeenCalled();
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockCreateGitHubThreadResolutionClient).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_candidate_rejected',
      expect.objectContaining({ reason: 'not_in_binding' })
    );
  });

  it('rejects evidence whose file did not change', async () => {
    mockReadGitHubChangedPaths.mockResolvedValue(new Set(['src/other.ts']));
    await resolveConfirmedReviewThreads(params());
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_candidate_rejected',
      expect.objectContaining({ reason: 'evidence_path_unchanged' })
    );
  });

  it('rejects a candidate whose live head moved', async () => {
    mockRecheckGitHub.mockResolvedValue({ ok: false, reason: 'head_moved' });
    await resolveConfirmedReviewThreads(params());
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_candidate_rejected',
      expect.objectContaining({ reason: 'head_moved' })
    );
  });

  it('resolves a confirmed candidate exactly once', async () => {
    await resolveConfirmedReviewThreads(params());
    expect(mockReadGitHubChangedPaths).toHaveBeenCalledWith(
      expect.objectContaining({ baseSha: PREVIOUS, headSha: PINNED })
    );
    expect(mockResolveGitHub).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'THREAD_1' })
    );
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_resolved',
      expect.objectContaining({ reviewId: 'review-1' })
    );
  });

  it('fails closed without any provider call when the callback secret is missing', async () => {
    await resolveConfirmedReviewThreads(
      params({ callbackTokenSecret: null, lastAssistantMessageText: marker([evidence(900)]) })
    );
    expect(mockGetGitHubAppBotUserId).not.toHaveBeenCalled();
    expect(mockFetchGitHubInstallationDetails).not.toHaveBeenCalled();
    expect(mockReadGitHubChangedPaths).not.toHaveBeenCalled();
    expect(mockRecheckGitHub).not.toHaveBeenCalled();
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_manifest_invalid',
      expect.objectContaining({ reviewId: 'review-1', reason: 'nonce_unavailable' })
    );
  });

  it('rejects a marker without a nonce header or with a mismatched nonce', async () => {
    await resolveConfirmedReviewThreads(
      params({ lastAssistantMessageText: marker([evidence(900)], null) })
    );
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockRecheckGitHub).not.toHaveBeenCalled();

    await resolveConfirmedReviewThreads(
      params({ lastAssistantMessageText: marker([evidence(900)], 'f'.repeat(64)) })
    );
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockReadGitHubChangedPaths).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_manifest_invalid',
      expect.objectContaining({ reviewId: 'review-1' })
    );
  });

  it('rejects duplicate top-level markers instead of resolving from the last one', async () => {
    await resolveConfirmedReviewThreads(
      params({
        lastAssistantMessageText: `${marker([evidence(900)])}\n${marker([])}`,
      })
    );
    expect(mockReadGitHubChangedPaths).not.toHaveBeenCalled();
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_manifest_invalid',
      expect.anything()
    );
  });

  it('ignores a marker inside a fenced code block and resolves from the real marker', async () => {
    const fencedExample = `Example:\n\`\`\`\n${marker([evidence(999)])}\n\`\`\`\n`;
    await resolveConfirmedReviewThreads(
      params({
        lastAssistantMessageText: `${fencedExample}\n${marker([evidence(900)])}`,
      })
    );
    expect(mockResolveGitHub).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'THREAD_1' })
    );
    expect(mockLog).not.toHaveBeenCalledWith(
      'code_review_thread_resolution_candidate_rejected',
      expect.objectContaining({ reason: 'not_in_binding' })
    );
  });

  it('compares evidence from each root review head', async () => {
    const twoHeads = binding({
      candidates: [
        binding().candidates[0],
        {
          threadId: 'THREAD_2',
          rootCommentId: '901',
          path: 'src/a.ts',
          line: 11,
          issueExcerpt: 'Second',
          rootUpdatedAt: '2026-01-01T00:00:00Z',
          reviewedHeadSha: 'c'.repeat(40),
        },
      ],
    });
    mockRecheckGitHub
      .mockResolvedValueOnce({ ok: true, threadId: 'THREAD_1', rootCommentId: '900' })
      .mockResolvedValueOnce({ ok: true, threadId: 'THREAD_2', rootCommentId: '901' });

    await resolveConfirmedReviewThreads(
      params({
        threadResolution: twoHeads,
        lastAssistantMessageText: marker([evidence(900), evidence(901)]),
      })
    );

    expect(mockReadGitHubChangedPaths).toHaveBeenCalledWith(
      expect.objectContaining({ baseSha: PREVIOUS })
    );
    expect(mockReadGitHubChangedPaths).toHaveBeenCalledWith(
      expect.objectContaining({ baseSha: 'c'.repeat(40) })
    );
    expect(mockResolveGitHub).toHaveBeenCalledTimes(2);
  });

  it('returns at the shared deadline without waiting for a slow provider', async () => {
    mockReadGitHubChangedPaths.mockImplementation(() => new Promise(() => undefined));

    const started = Date.now();
    await resolveConfirmedReviewThreads(params({ budgetMs: 20 }));
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(200);
    expect(mockResolveGitHub).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_result',
      expect.objectContaining({ stopped: 'time_budget' })
    );
  });

  it('deduplicates a repeated comment id', async () => {
    await resolveConfirmedReviewThreads(
      params({
        lastAssistantMessageText: marker([evidence(900), evidence(900)]),
      })
    );
    expect(mockResolveGitHub).toHaveBeenCalledTimes(1);
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_candidate_rejected',
      expect.objectContaining({ reason: 'duplicate_candidate' })
    );
  });

  it('reuses one GitHub client for the candidate write and ambiguous reread', async () => {
    const sharedClient = { shared: true };
    mockCreateGitHubThreadResolutionClient.mockResolvedValue(sharedClient);
    mockResolveGitHub.mockRejectedValueOnce(new Error('socket hang up'));

    await resolveConfirmedReviewThreads(params());

    expect(mockCreateGitHubThreadResolutionClient).toHaveBeenCalledTimes(1);
    expect(mockCreateGitHubThreadResolutionClient).toHaveBeenCalledWith({
      installationId: 'inst-1',
      appType: 'standard',
      repositoryId: 123,
      integrationId: INTEGRATION_ID,
      purpose: 'workflow',
    });
    expect(mockReadGitHubChangedPaths).toHaveBeenCalledWith(
      expect.objectContaining({ client: sharedClient })
    );
    expect(mockRecheckGitHub).toHaveBeenCalledTimes(2);
    expect(mockRecheckGitHub).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ client: sharedClient })
    );
    expect(mockRecheckGitHub).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ client: sharedClient })
    );
    expect(mockResolveGitHub).toHaveBeenCalledWith(
      expect.objectContaining({ client: sharedClient })
    );
  });

  it('stops after an ambiguous write and never retries', async () => {
    const twoCandidates = binding({
      candidates: [
        binding().candidates[0],
        {
          threadId: 'THREAD_2',
          rootCommentId: '901',
          path: 'src/a.ts',
          line: 11,
          issueExcerpt: 'Second',
          rootUpdatedAt: '2026-01-01T00:00:00Z',
          reviewedHeadSha: PREVIOUS,
        },
      ],
    });
    mockRecheckGitHub
      .mockResolvedValueOnce({
        ok: true,
        threadId: 'THREAD_1',
        rootCommentId: '900',
      })
      .mockResolvedValueOnce({
        ok: true,
        threadId: 'THREAD_2',
        rootCommentId: '901',
      });
    mockResolveGitHub.mockRejectedValueOnce(new Error('socket hang up'));

    await resolveConfirmedReviewThreads(
      params({
        threadResolution: twoCandidates,
        lastAssistantMessageText: marker([evidence(900), evidence(901)]),
      })
    );

    expect(mockResolveGitHub).toHaveBeenCalledTimes(1);
    // One recheck before the write and one bounded reread after it.
    expect(mockRecheckGitHub).toHaveBeenCalledTimes(2);
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_write_ambiguous',
      expect.objectContaining({ reason: 'ambiguous' })
    );
  });

  it('binds an agent_only integration to the code_review purpose', async () => {
    mockResolveIntegration.mockResolvedValue(integration({ github_connection_role: 'agent_only' }));

    await resolveConfirmedReviewThreads(params());

    expect(mockCreateGitHubThreadResolutionClient).toHaveBeenCalledWith({
      installationId: 'inst-1',
      appType: 'standard',
      repositoryId: 123,
      integrationId: INTEGRATION_ID,
      purpose: 'code_review',
    });
  });

  it('resolves a GitLab discussion through the project access token', async () => {
    mockResolveIntegration.mockResolvedValue(integration({ platform: 'gitlab' }));
    const gitlabReview = review({
      platform: 'gitlab',
      provider_repository_id: '1:o/r',
      platform_project_id: 77,
      gitlab_instance_url: 'https://gitlab.example.com',
    });
    await resolveConfirmedReviewThreads(
      params({
        review: gitlabReview,
        threadResolution: binding({
          platform: 'gitlab',
          providerRepositoryId: '1:o/r',
        }),
      })
    );

    expect(mockGetProjectToken).toHaveBeenCalledWith(integration({ platform: 'gitlab' }), 77, {
      userId: 'user-1',
    });
    expect(mockResolveGitLab).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'THREAD_1', accessToken: 'prat' })
    );
  });

  function twoGitLabCandidates() {
    return binding({
      platform: 'gitlab',
      providerRepositoryId: '1:o/r',
      candidates: [
        binding().candidates[0],
        {
          threadId: 'THREAD_2',
          rootCommentId: '901',
          path: 'src/a.ts',
          line: 11,
          issueExcerpt: 'Second',
          rootUpdatedAt: '2026-01-01T00:00:00Z',
          reviewedHeadSha: PREVIOUS,
        },
      ],
    });
  }

  function gitLabReview() {
    return review({
      platform: 'gitlab',
      provider_repository_id: '1:o/r',
      platform_project_id: 77,
      gitlab_instance_url: 'https://gitlab.example.com',
    });
  }

  function gitLabBatchParams() {
    return params({
      review: gitLabReview(),
      threadResolution: twoGitLabCandidates(),
      lastAssistantMessageText: marker([evidence(900), evidence(901)]),
    });
  }

  it('rechecks each GitLab candidate independently before resolving it', async () => {
    mockResolveIntegration.mockResolvedValue(integration({ platform: 'gitlab' }));
    mockRecheckGitLab
      .mockResolvedValueOnce({ ok: true, threadId: 'THREAD_1', rootCommentId: '900' })
      .mockResolvedValueOnce({ ok: true, threadId: 'THREAD_2', rootCommentId: '901' });

    await resolveConfirmedReviewThreads(gitLabBatchParams());

    expect(mockRecheckGitLab).toHaveBeenCalledTimes(2);
    expect(mockResolveGitLab).toHaveBeenCalledTimes(2);
  });

  it('does not let a failed GitLab recheck poison the remaining candidates', async () => {
    mockResolveIntegration.mockResolvedValue(integration({ platform: 'gitlab' }));
    mockRecheckGitLab
      .mockRejectedValueOnce(new Error('transient merge request read failed'))
      .mockResolvedValueOnce({ ok: true, threadId: 'THREAD_2', rootCommentId: '901' });

    await resolveConfirmedReviewThreads(gitLabBatchParams());

    expect(mockRecheckGitLab).toHaveBeenCalledTimes(2);
    expect(mockResolveGitLab).toHaveBeenCalledTimes(1);
    expect(mockResolveGitLab).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'THREAD_2' })
    );
  });

  it('rechecks the live GitLab merge request for an ambiguous-write reread', async () => {
    mockResolveIntegration.mockResolvedValue(integration({ platform: 'gitlab' }));
    mockResolveGitLab.mockRejectedValueOnce(new Error('socket hang up'));

    await resolveConfirmedReviewThreads(
      params({
        review: gitLabReview(),
        threadResolution: binding({
          platform: 'gitlab',
          providerRepositoryId: '1:o/r',
        }),
      })
    );

    expect(mockRecheckGitLab).toHaveBeenCalledTimes(2);
  });
});
