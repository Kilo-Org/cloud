const mockReadGitHubState = jest.fn();
const mockSelectGitHub = jest.fn();
const mockReadGitLabState = jest.fn();
const mockSelectGitLab = jest.fn();
const mockLog = jest.fn();

jest.mock('@/lib/provider-review/github-thread-resolution', () => ({
  readGitHubThreadResolutionState: (...args: unknown[]) => mockReadGitHubState(...args),
  selectGitHubCandidates: (...args: unknown[]) => mockSelectGitHub(...args),
}));

jest.mock('@/lib/provider-review/gitlab-thread-resolution', () => ({
  readGitLabThreadResolutionState: (...args: unknown[]) => mockReadGitLabState(...args),
  selectGitLabCandidates: (...args: unknown[]) => mockSelectGitLab(...args),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: (...args: unknown[]) => mockLog(...args),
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

  return { GitHubAppIdentityError, getGitHubAppBotUserId: jest.fn() };
});

import type { CloudAgentCodeReview, PlatformIntegration } from '@kilocode/db/schema';
import type { CodeReviewAgentConfig } from '@kilocode/db/schema-types';
import { GitHubAppIdentityError } from '@/lib/integrations/platforms/github/app-identity';
import { buildThreadResolutionBinding } from './binding';

const PINNED = 'b'.repeat(40);
const PREVIOUS = 'a'.repeat(40);

function review(overrides: Partial<CloudAgentCodeReview> = {}): CloudAgentCodeReview {
  return {
    id: 'review-1',
    platform: 'github',
    platform_integration_id: '00000000-0000-4000-8000-000000000001',
    repo_full_name: 'o/r',
    pr_number: 1,
    head_ref: 'feature',
    head_sha: PINNED,
    provider_repository_id: '123',
    platform_project_id: null,
    gitlab_instance_url: null,
    ...overrides,
    owned_by_user_id: 'user-1',
    owned_by_organization_id: null,
  } as CloudAgentCodeReview;
}

function integration(overrides: Partial<PlatformIntegration> = {}): PlatformIntegration {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    platform: 'github',
    integration_status: 'active',
    auth_invalid_at: null,
    suspended_at: null,
    github_disconnected_at: null,
    platform_installation_id: 'inst-1',
    github_app_type: 'standard',
    ...overrides,
  } as PlatformIntegration;
}

function config(overrides: Partial<CodeReviewAgentConfig> = {}): CodeReviewAgentConfig {
  return {
    review_style: 'balanced',
    focus_areas: [],
    model_slug: 'model',
    auto_resolve_fixed_threads: true,
    ...overrides,
  } as CodeReviewAgentConfig;
}

function input(overrides: Partial<Parameters<typeof buildThreadResolutionBinding>[0]> = {}) {
  return {
    review: review(),
    config: config(),
    isManualReview: false,
    previousHeadSha: PREVIOUS,
    integration: integration(),
    ...overrides,
  };
}

const candidate = {
  threadId: 'thread-1',
  rootCommentId: '900',
  path: 'src/a.ts',
  line: 10,
  issueExcerpt: 'Excerpt',
  rootUpdatedAt: '2026-01-01T00:00:00Z',
  reviewedHeadSha: PREVIOUS,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockReadGitHubState.mockResolvedValue({ truncated: false, canResolveThreads: true });
  mockSelectGitHub.mockReturnValue([candidate]);
  mockReadGitLabState.mockResolvedValue({
    state: 'opened',
    headSha: PINNED,
    tokenUserId: 5,
    truncated: false,
  });
  mockSelectGitLab.mockReturnValue([candidate]);
});

describe('buildThreadResolutionBinding', () => {
  it('binds the pinned head and candidate shortlist', async () => {
    await expect(buildThreadResolutionBinding(input())).resolves.toEqual({
      version: 1,
      platform: 'github',
      ownerType: 'user',
      ownerId: 'user-1',
      integrationId: integration().id,
      providerRepositoryId: '123',
      repoFullName: 'o/r',
      prNumber: 1,
      previousHeadSha: PREVIOUS,
      pinnedHeadSha: PINNED,
      candidates: [candidate],
    });
  });

  it('skips when the setting is off or missing', async () => {
    await expect(
      buildThreadResolutionBinding(input({ config: config({ auto_resolve_fixed_threads: false }) }))
    ).resolves.toBeNull();
    await expect(
      buildThreadResolutionBinding(
        input({ config: config({ auto_resolve_fixed_threads: undefined }) })
      )
    ).resolves.toBeNull();
    expect(mockReadGitHubState).not.toHaveBeenCalled();
  });

  it('skips a manual review that does not publish to the provider', async () => {
    await expect(
      buildThreadResolutionBinding(
        input({
          isManualReview: true,
          review: review({
            manual_config: { agentConfig: config(), instructions: null, outputMode: 'kilo' },
          }),
        })
      )
    ).resolves.toBeNull();
    expect(mockReadGitHubState).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_binding_skipped',
      expect.objectContaining({ reason: 'manual_review' })
    );
  });

  it('binds a manual review that publishes to the provider', async () => {
    await expect(
      buildThreadResolutionBinding(
        input({
          isManualReview: true,
          review: review({
            manual_config: { agentConfig: config(), instructions: null, outputMode: 'provider' },
          }),
        })
      )
    ).resolves.toEqual({
      version: 1,
      platform: 'github',
      ownerType: 'user',
      ownerId: 'user-1',
      integrationId: integration().id,
      providerRepositoryId: '123',
      repoFullName: 'o/r',
      prNumber: 1,
      previousHeadSha: PREVIOUS,
      pinnedHeadSha: PINNED,
      candidates: [candidate],
    });
  });

  it('skips a manual GitLab review while automatic GitLab resolution stays on', async () => {
    const gitlabReview = {
      platform: 'gitlab' as const,
      provider_repository_id: '1:o/r',
      platform_project_id: 77,
      gitlab_instance_url: 'https://gitlab.example.com',
    };
    const gitlabIntegration = integration({ platform: 'gitlab' });
    const gitlabToken = { accessToken: 'prat', instanceUrl: 'https://gitlab.example.com' };

    await expect(
      buildThreadResolutionBinding(
        input({
          isManualReview: true,
          review: review({
            ...gitlabReview,
            manual_config: { agentConfig: config(), instructions: null, outputMode: 'provider' },
          }),
          integration: gitlabIntegration,
          gitlab: gitlabToken,
        })
      )
    ).resolves.toBeNull();
    expect(mockReadGitLabState).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_binding_skipped',
      expect.objectContaining({ reason: 'manual_platform_unsupported' })
    );

    await expect(
      buildThreadResolutionBinding(
        input({
          review: review(gitlabReview),
          integration: gitlabIntegration,
          gitlab: gitlabToken,
        })
      )
    ).resolves.toEqual(expect.objectContaining({ platform: 'gitlab', candidates: [candidate] }));
  });

  it('skips with a stable reason when the app identity is not verified', async () => {
    mockReadGitHubState.mockRejectedValueOnce(new GitHubAppIdentityError('app_id_unknown'));
    await expect(buildThreadResolutionBinding(input())).resolves.toBeNull();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_candidates_unavailable',
      expect.objectContaining({
        reason: 'app_identity_unverified',
        identityReason: 'app_id_unknown',
      })
    );
  });

  it('skips without a prior completed review at another head', async () => {
    await expect(
      buildThreadResolutionBinding(input({ previousHeadSha: null }))
    ).resolves.toBeNull();
    await expect(
      buildThreadResolutionBinding(input({ previousHeadSha: PINNED }))
    ).resolves.toBeNull();
  });

  it('does not offer the setting on an unsupported provider', async () => {
    await expect(
      buildThreadResolutionBinding(input({ review: review({ platform: 'bitbucket' }) }))
    ).resolves.toBeNull();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_binding_skipped',
      expect.objectContaining({ reason: 'platform_unsupported' })
    );
  });

  it('skips a repository that is no longer selected', async () => {
    await expect(
      buildThreadResolutionBinding(
        input({
          config: config({
            repository_selection_mode: 'selected',
            selected_repository_ids: [456],
          }),
        })
      )
    ).resolves.toBeNull();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_binding_skipped',
      expect.objectContaining({ reason: 'repository_not_selected' })
    );
  });

  it('skips an excluded source branch', async () => {
    await expect(
      buildThreadResolutionBinding(
        input({ config: config({ excluded_base_branches: ['feature'] }) })
      )
    ).resolves.toBeNull();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_binding_skipped',
      expect.objectContaining({ reason: 'branch_excluded' })
    );
  });

  it('skips an inactive integration', async () => {
    await expect(
      buildThreadResolutionBinding(
        input({ integration: integration({ integration_status: 'inactive' }) })
      )
    ).resolves.toBeNull();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_binding_skipped',
      expect.objectContaining({ reason: 'integration_inactive' })
    );
  });

  it.each([
    ['suspended', { suspended_at: '2026-01-01T00:00:00Z' }],
    ['disconnected', { github_disconnected_at: '2026-01-01T00:00:00Z' }],
  ])('skips a %s integration before any provider call', async (_label, fields) => {
    await expect(
      buildThreadResolutionBinding(input({ integration: integration(fields) }))
    ).resolves.toBeNull();
    expect(mockReadGitHubState).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_binding_skipped',
      expect.objectContaining({ reason: 'integration_inactive' })
    );
  });

  it('binds an agent_only integration to the code_review purpose with its repository id', async () => {
    await buildThreadResolutionBinding(
      input({ integration: integration({ github_connection_role: 'agent_only' }) })
    );

    expect(mockReadGitHubState).toHaveBeenCalledWith(
      expect.objectContaining({
        integrationId: integration().id,
        purpose: 'code_review',
        repositoryId: 123,
      })
    );
  });

  it('binds a workflow integration to the workflow purpose', async () => {
    await buildThreadResolutionBinding(
      input({ integration: integration({ github_connection_role: 'workflow' }) })
    );

    expect(mockReadGitHubState).toHaveBeenCalledWith(
      expect.objectContaining({
        integrationId: integration().id,
        purpose: 'workflow',
        repositoryId: 123,
      })
    );
  });

  it('keeps the review running when the candidate read fails', async () => {
    mockReadGitHubState.mockRejectedValue(new Error('rate limited'));
    await expect(buildThreadResolutionBinding(input())).resolves.toBeNull();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_candidates_unavailable',
      expect.objectContaining({ reason: 'read_failed' })
    );
  });

  it('skips when the installation cannot resolve threads', async () => {
    mockReadGitHubState.mockResolvedValue({ truncated: false, canResolveThreads: false });
    await expect(buildThreadResolutionBinding(input())).resolves.toBeNull();
    expect(mockLog).toHaveBeenCalledWith(
      'code_review_thread_resolution_binding_skipped',
      expect.objectContaining({ reason: 'installation_cannot_resolve' })
    );
    expect(mockSelectGitHub).not.toHaveBeenCalled();
  });

  it('binds a GitLab merge request through the project token', async () => {
    await expect(
      buildThreadResolutionBinding(
        input({
          review: review({
            platform: 'gitlab',
            provider_repository_id: '1:o/r',
            platform_project_id: 77,
            gitlab_instance_url: 'https://gitlab.example.com',
          }),
          integration: integration({ platform: 'gitlab' }),
          gitlab: {
            accessToken: 'prat',
            instanceUrl: 'https://gitlab.example.com',
          },
        })
      )
    ).resolves.toEqual(
      expect.objectContaining({
        platform: 'gitlab',
        pinnedHeadSha: PINNED,
        candidates: [candidate],
      })
    );
    expect(mockReadGitLabState).toHaveBeenCalledWith(
      expect.objectContaining({ accessToken: 'prat', mrIid: 1 })
    );
  });
});
