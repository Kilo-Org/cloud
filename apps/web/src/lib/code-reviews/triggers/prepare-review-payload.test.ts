import { captureException } from '@sentry/nextjs';
import { GitHubRuntimeAuthorizationError } from '@/lib/integrations/github/runtime-authorization';
const mockGenerateGitHubInstallationToken = jest.fn();
const mockGenerateGitHubReviewInstallationToken = jest.fn();
const mockFindKiloReviewComment = jest.fn();
const mockFetchPRInlineComments = jest.fn();
const mockGetPRHeadCommit = jest.fn();
const mockFetchGitHubRootTextFileAtRef = jest.fn();
const mockFetchGitHubRepositorySize = jest.fn();
const mockFindKiloReviewNote = jest.fn();
const mockFetchMRInlineComments = jest.fn();
const mockGetMRHeadCommit = jest.fn();
const mockGetMRDiffRefs = jest.fn();
const mockFetchGitLabRootTextFileAtRef = jest.fn();
const mockFetchGitLabRepositorySize = jest.fn();
const mockGetOrCreateProjectAccessToken = jest.fn();
const mockFindPreviousCompletedReview = jest.fn();
const mockUpdatePreviousReviewSummary = jest.fn();
const mockUpdateRepositoryReviewInstructionsMetadata = jest.fn();
const mockGenerateReviewPrompt = jest.fn();
const mockReadGitHubThreadResolutionState = jest.fn();
const mockSelectGitHubCandidates = jest.fn();

import type { CodeReviewAgentConfig } from '@/lib/agent-config/core/types';
import type * as CodeReviewsDb from '@/lib/code-reviews/db/code-reviews';

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  generateGitHubInstallationToken: (...args: unknown[]) =>
    mockGenerateGitHubInstallationToken(...args),
  generateGitHubReviewInstallationToken: (...args: unknown[]) =>
    mockGenerateGitHubReviewInstallationToken(...args),
  findKiloReviewComment: (...args: unknown[]) => mockFindKiloReviewComment(...args),
  fetchPRInlineComments: (...args: unknown[]) => mockFetchPRInlineComments(...args),
  getPRHeadCommit: (...args: unknown[]) => mockGetPRHeadCommit(...args),
  fetchGitHubRootTextFileAtRef: (...args: unknown[]) => mockFetchGitHubRootTextFileAtRef(...args),
  fetchGitHubRepositorySize: (...args: unknown[]) => mockFetchGitHubRepositorySize(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  findKiloReviewNote: (...args: unknown[]) => mockFindKiloReviewNote(...args),
  fetchMRInlineComments: (...args: unknown[]) => mockFetchMRInlineComments(...args),
  getMRHeadCommit: (...args: unknown[]) => mockGetMRHeadCommit(...args),
  getMRDiffRefs: (...args: unknown[]) => mockGetMRDiffRefs(...args),
  fetchGitLabRootTextFileAtRef: (...args: unknown[]) => mockFetchGitLabRootTextFileAtRef(...args),
  fetchGitLabRepositorySize: (...args: unknown[]) => mockFetchGitLabRepositorySize(...args),
  GitLabProjectAccessTokenPermissionError: class GitLabProjectAccessTokenPermissionError extends Error {},
  GitLabAuthenticationError: class GitLabAuthenticationError extends Error {},
}));

jest.mock('@/lib/integrations/gitlab-service', () => ({
  getOrCreateProjectAccessToken: (...args: unknown[]) => mockGetOrCreateProjectAccessToken(...args),
}));

jest.mock('@/lib/code-reviews/prompts/generate-prompt', () => ({
  generateReviewPrompt: (...args: unknown[]) => mockGenerateReviewPrompt(...args),
}));

jest.mock('@/lib/provider-review/github-thread-resolution', () => ({
  readGitHubThreadResolutionState: (...args: unknown[]) =>
    mockReadGitHubThreadResolutionState(...args),
  selectGitHubCandidates: (...args: unknown[]) => mockSelectGitHubCandidates(...args),
}));

jest.mock('@/lib/code-reviews/db/code-reviews', () => {
  const actual = jest.requireActual<typeof CodeReviewsDb>('@/lib/code-reviews/db/code-reviews');
  return {
    ...actual,
    findPreviousCompletedReview: (...args: unknown[]) => mockFindPreviousCompletedReview(...args),
    updatePreviousReviewSummary: (...args: unknown[]) => mockUpdatePreviousReviewSummary(...args),
    updateRepositoryReviewInstructionsMetadata: (...args: unknown[]) =>
      mockUpdateRepositoryReviewInstructionsMetadata(...args),
  };
});

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: jest.fn(),
  warnExceptInTest: jest.fn(),
  errorExceptInTest: jest.fn(),
  sentryLogger: jest.fn(() => jest.fn()),
}));

import { db } from '@kilocode/web-shared/lib/drizzle';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  agent_configs,
  cloud_agent_code_reviews,
  github_app_installations,
  kilocode_users,
  organizations,
  platform_integrations,
  type PlatformIntegration,
  type User,
} from '@kilocode/db/schema';
import { eq, or } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import {
  GitLabAuthenticationError,
  GitLabProjectAccessTokenPermissionError,
} from '@/lib/integrations/platforms/gitlab/adapter';
import { prepareReviewPayload } from './prepare-review-payload';
import { GitLabReviewCredentialRejectedError } from '../errors';

const REPO = `test-org/prepare-review-payload-${Date.now()}`;
const BITBUCKET_WORKSPACE_UUID = 'a07d5c40-2d2d-4e79-a812-6a47824a77d6';
const BITBUCKET_REPOSITORY_UUID = '38a47a32-cb87-4a9f-b75d-7224774bba77';
const BITBUCKET_REPOSITORY_SLUG = 'review-repository';
const BITBUCKET_REPO = `review-workspace/${BITBUCKET_REPOSITORY_SLUG}`;
const BITBUCKET_HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';

const baseAgentConfig = {
  review_style: 'balanced',
  focus_areas: [],
  custom_instructions: '',
  model_slug: 'test-model',
  repository_selection_mode: 'all',
  gate_threshold: 'off',
  disable_review_md: false,
} satisfies CodeReviewAgentConfig;

function defineIntegration(
  userId: string,
  overrides: Partial<typeof platform_integrations.$inferInsert> = {}
): typeof platform_integrations.$inferInsert {
  return {
    owned_by_user_id: userId,
    platform: 'github',
    integration_type: 'app',
    platform_installation_id: `installation-${Date.now()}-${Math.random()}`,
    platform_account_id: '12345',
    platform_account_login: 'test-org',
    repository_access: 'all',
    integration_status: 'active',
    github_app_type: 'standard',
    ...overrides,
  };
}

function defineReview(
  userId: string,
  integrationId: string | null,
  overrides: Partial<typeof cloud_agent_code_reviews.$inferInsert> = {}
): typeof cloud_agent_code_reviews.$inferInsert {
  return {
    owned_by_user_id: userId,
    platform_integration_id: integrationId,
    repo_full_name: REPO,
    pr_number: 123,
    pr_url: `https://github.com/${REPO}/pull/123`,
    pr_title: 'Test PR',
    pr_author: 'octocat',
    base_ref: 'main',
    head_ref: 'feature/review-policy',
    head_sha: 'headsha123',
    platform: 'github',
    status: 'pending',
    ...(overrides.platform === 'gitlab'
      ? { gitlab_instance_url: 'https://gitlab.example.com' }
      : {}),
    ...overrides,
  };
}

/** The structured rejection lines prepare emits for a rejected GitLab credential. */
function gitlabCredentialRejectionEvents() {
  return jest
    .mocked(logExceptInTest)
    .mock.calls.filter(([line]) => line === '[prepareReviewPayload] GitLab credential rejected');
}

describe('prepareReviewPayload', () => {
  let testUser: User;
  let otherUser: User;
  let testOrganizationId: string;
  let otherOrganizationId: string;
  let integration: PlatformIntegration;
  let organizationIntegration: PlatformIntegration;
  let otherUserIntegration: PlatformIntegration;
  let otherOrganizationIntegration: PlatformIntegration;
  let gitlabIntegration: PlatformIntegration;
  let bitbucketIntegration: PlatformIntegration;

  beforeAll(async () => {
    testUser = await insertTestUser();
    otherUser = await insertTestUser();
    const [organization] = await db
      .insert(organizations)
      .values({ name: `Prepare Review Payload ${Date.now()}` })
      .returning({ id: organizations.id });
    testOrganizationId = organization.id;
    const [otherOrganization] = await db
      .insert(organizations)
      .values({ name: `Prepare Review Payload Other ${Date.now()}` })
      .returning({ id: organizations.id });
    otherOrganizationId = otherOrganization.id;
    [integration] = await db
      .insert(platform_integrations)
      .values(defineIntegration(testUser.id))
      .returning();
    [organizationIntegration] = await db
      .insert(platform_integrations)
      .values(
        defineIntegration(testUser.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
        })
      )
      .returning();
    [otherUserIntegration] = await db
      .insert(platform_integrations)
      .values(defineIntegration(otherUser.id))
      .returning();
    [otherOrganizationIntegration] = await db
      .insert(platform_integrations)
      .values(
        defineIntegration(testUser.id, {
          owned_by_user_id: null,
          owned_by_organization_id: otherOrganizationId,
        })
      )
      .returning();
    [gitlabIntegration] = await db
      .insert(platform_integrations)
      .values(
        defineIntegration(testUser.id, {
          platform: 'gitlab',
          integration_type: 'oauth',
          platform_installation_id: `gitlab-installation-${Date.now()}-${Math.random()}`,
          metadata: {
            access_token: 'gitlab-oauth-token',
            gitlab_instance_url: 'https://gitlab.example.com',
          },
        })
      )
      .returning();
    [bitbucketIntegration] = await db
      .insert(platform_integrations)
      .values(
        defineIntegration(testUser.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
          platform: 'bitbucket',
          integration_type: 'workspace_access_token',
          platform_installation_id: null,
          platform_account_id: BITBUCKET_WORKSPACE_UUID,
          platform_account_login: 'review-workspace',
          repository_access: 'selected',
          repositories: [
            {
              id: BITBUCKET_REPOSITORY_UUID,
              name: 'Review repository',
              full_name: BITBUCKET_REPO,
              private: true,
              default_branch: 'main',
            },
          ],
          integration_status: 'active',
          auth_invalid_at: null,
          github_app_type: null,
        })
      )
      .returning();
  });

  beforeEach(() => {
    jest.mocked(captureException).mockClear();
    jest.mocked(logExceptInTest).mockClear();
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'github-token',
      expires_at: '2099-01-01T00:00:00.000Z',
    });
    mockGenerateGitHubReviewInstallationToken.mockResolvedValue({
      token: 'github-review-token',
      expires_at: '2099-01-01T00:00:00.000Z',
    });
    mockFindKiloReviewComment.mockResolvedValue(null);
    mockFetchPRInlineComments.mockResolvedValue([]);
    mockGetPRHeadCommit.mockResolvedValue('headsha123');
    mockFetchGitHubRootTextFileAtRef.mockResolvedValue('# Review policy\n\nFlag only regressions.');
    mockFetchGitHubRepositorySize.mockResolvedValue('100 MB');
    mockFindKiloReviewNote.mockResolvedValue(null);
    mockFetchMRInlineComments.mockResolvedValue([]);
    mockGetMRHeadCommit.mockResolvedValue('headsha123');
    mockGetMRDiffRefs.mockResolvedValue({
      baseSha: 'base-sha',
      startSha: 'start-sha',
      headSha: 'headsha123',
    });
    mockFetchGitLabRootTextFileAtRef.mockResolvedValue('# GitLab review policy');
    mockFetchGitLabRepositorySize.mockResolvedValue('100 MB');
    mockGetOrCreateProjectAccessToken.mockResolvedValue('gitlab-project-token');
    mockFindPreviousCompletedReview.mockResolvedValue(null);
    mockUpdatePreviousReviewSummary.mockResolvedValue(undefined);
    mockUpdateRepositoryReviewInstructionsMetadata.mockResolvedValue(undefined);
    mockGenerateReviewPrompt.mockResolvedValue({
      prompt: 'generated prompt',
      version: 'test-version',
    });
    mockReadGitHubThreadResolutionState.mockResolvedValue({
      canResolveThreads: true,
      truncated: false,
    });
    mockSelectGitHubCandidates.mockReturnValue([]);
  });

  afterEach(async () => {
    await db.delete(agent_configs).where(eq(agent_configs.owned_by_user_id, testUser.id));
    await db
      .delete(cloud_agent_code_reviews)
      .where(
        or(
          eq(cloud_agent_code_reviews.owned_by_user_id, testUser.id),
          eq(cloud_agent_code_reviews.owned_by_organization_id, testOrganizationId)
        )
      );
    mockGenerateGitHubInstallationToken.mockReset();
    mockGenerateGitHubReviewInstallationToken.mockReset();
    mockFindKiloReviewComment.mockReset();
    mockFetchPRInlineComments.mockReset();
    mockGetPRHeadCommit.mockReset();
    mockFetchGitHubRootTextFileAtRef.mockReset();
    mockFetchGitHubRepositorySize.mockReset();
    mockFindKiloReviewNote.mockReset();
    mockFetchMRInlineComments.mockReset();
    mockGetMRHeadCommit.mockReset();
    mockGetMRDiffRefs.mockReset();
    mockFetchGitLabRootTextFileAtRef.mockReset();
    mockFetchGitLabRepositorySize.mockReset();
    mockGetOrCreateProjectAccessToken.mockReset();
    mockFindPreviousCompletedReview.mockReset();
    mockUpdatePreviousReviewSummary.mockReset();
    mockUpdateRepositoryReviewInstructionsMetadata.mockReset();
    mockGenerateReviewPrompt.mockReset();
    mockReadGitHubThreadResolutionState.mockReset();
    mockSelectGitHubCandidates.mockReset();
  });

  afterAll(async () => {
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.id, bitbucketIntegration.id));
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.id, gitlabIntegration.id));
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.id, otherOrganizationIntegration.id));
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.id, otherUserIntegration.id));
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.id, organizationIntegration.id));
    await db.delete(platform_integrations).where(eq(platform_integrations.id, integration.id));
    await db.delete(organizations).where(eq(organizations.id, otherOrganizationId));
    await db.delete(organizations).where(eq(organizations.id, testOrganizationId));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, otherUser.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  it('captures explicit runtime rejection diagnostics alongside the review ID', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id))
      .returning();
    const diagnostics = {
      installationId: integration.platform_installation_id ?? 'installation-1',
      appType: 'standard' as const,
      integrationIds: [integration.id],
    };
    const error = new GitHubRuntimeAuthorizationError('blocked_personal_owner', diagnostics);
    mockGenerateGitHubInstallationToken.mockRejectedValueOnce(error);
    const owner = { type: 'user' as const, id: testUser.id, userId: testUser.id };
    await expect(
      prepareReviewPayload({
        reviewId: review.id,
        owner,
        agentConfig: { config: baseAgentConfig },
        platform: 'github',
      })
    ).rejects.toBe(error);
    expect(captureException).toHaveBeenCalledWith(error, {
      tags: {
        operation: 'prepareReviewPayload',
        githubRuntimeAuthorizationReason: 'blocked_personal_owner',
      },
      extra: {
        reviewId: review.id,
        owner,
        platform: 'github',
        githubRuntimeAuthorization: { reason: 'blocked_personal_owner', ...diagnostics },
      },
    });
  });

  it('fetches GitHub REVIEW.md from the base ref when enabled and persists used metadata', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id))
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(mockFetchGitHubRootTextFileAtRef).toHaveBeenCalledWith({
      token: 'github-token',
      owner: 'test-org',
      repo: REPO.split('/')[1],
      path: 'REVIEW.md',
      ref: 'main',
      egress: null,
    });
    expect(mockFetchGitHubRepositorySize).toHaveBeenCalledWith({
      token: 'github-token',
      owner: 'test-org',
      repo: REPO.split('/')[1],
      egress: null,
    });
    expect(payload.repositorySize).toBe('100 MB');
    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      123,
      expect.objectContaining({
        repositoryReviewInstructions: '# Review policy\n\nFlag only regressions.',
      })
    );
    expect(mockFindPreviousCompletedReview).toHaveBeenCalledWith(
      {
        owner: { type: 'user', id: testUser.id, userId: testUser.id },
        platform: 'github',
        repoFullName: REPO,
        prNumber: 123,
        platformIntegrationId: integration.id,
      },
      'headsha123',
      {}
    );
    expect(mockUpdatePreviousReviewSummary).toHaveBeenCalledWith(review.id, {
      body: null,
      headSha: null,
      observed: true,
    });
    expect(mockUpdateRepositoryReviewInstructionsMetadata).toHaveBeenCalledWith(review.id, {
      imports: [],
      used: true,
      ref: 'main',
      truncated: false,
    });
    expect(mockUpdateRepositoryReviewInstructionsMetadata.mock.invocationCallOrder[0]).toBeLessThan(
      mockGenerateReviewPrompt.mock.invocationCallOrder[0]
    );
  });

  it('captures the previous summary before generating the update prompt', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id))
      .returning();
    const previousSummaryBody = '<!-- kilo-review -->\n## Code Review Summary\n\nOld findings';
    mockFindKiloReviewComment.mockResolvedValueOnce({
      commentId: 99,
      body: previousSummaryBody,
    });
    mockFindPreviousCompletedReview.mockResolvedValueOnce({
      head_sha: 'previous-head-sha',
      session_id: null,
    });

    await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(mockUpdatePreviousReviewSummary).toHaveBeenCalledWith(review.id, {
      body: previousSummaryBody,
      headSha: 'previous-head-sha',
      observed: true,
    });
    expect(mockUpdatePreviousReviewSummary.mock.invocationCallOrder[0]).toBeLessThan(
      mockGenerateReviewPrompt.mock.invocationCallOrder[0]
    );
  });

  it('snapshots a resolved GitHub summary when a sibling lookup rejects', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id))
      .returning();
    const summaryBody = '<!-- kilo-review -->\n## Code Review Summary\n\nOld findings';
    mockFindKiloReviewComment.mockResolvedValueOnce({ commentId: 99, body: summaryBody });
    mockFetchPRInlineComments.mockRejectedValueOnce(new Error('inline lookup failed'));

    await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(mockFindKiloReviewComment).toHaveBeenCalledTimes(1);
    expect(mockUpdatePreviousReviewSummary).toHaveBeenCalledWith(review.id, {
      body: summaryBody,
      headSha: null,
      observed: true,
    });
    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      123,
      expect.objectContaining({ existingReviewState: null })
    );
  });

  it('snapshots observed false when the GitHub summary lookup rejects', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id))
      .returning();
    mockFindKiloReviewComment.mockRejectedValueOnce(new Error('summary lookup failed'));

    await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(mockFindKiloReviewComment).toHaveBeenCalledTimes(1);
    expect(mockUpdatePreviousReviewSummary).toHaveBeenCalledWith(review.id, {
      body: null,
      headSha: null,
      observed: false,
    });
    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      123,
      expect.objectContaining({ existingReviewState: null })
    );
  });

  it('snapshots a resolved GitLab summary when a sibling lookup rejects', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, gitlabIntegration.id, {
          platform: 'gitlab',
          platform_project_id: 456,
          pr_url: `https://gitlab.example.com/${REPO}/-/merge_requests/123`,
        })
      )
      .returning();
    const summaryBody = '<!-- kilo-review -->\n## Code Review Summary\n\nOld findings';
    mockFindKiloReviewNote.mockResolvedValueOnce({ noteId: 88, body: summaryBody });
    mockGetMRDiffRefs.mockRejectedValueOnce(new Error('diff refs lookup failed'));

    await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'gitlab',
    });

    expect(mockFindKiloReviewNote).toHaveBeenCalledTimes(1);
    expect(mockUpdatePreviousReviewSummary).toHaveBeenCalledWith(review.id, {
      body: summaryBody,
      headSha: null,
      observed: true,
    });
    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      123,
      expect.objectContaining({ existingReviewState: null })
    );
  });

  it('snapshots observed false when the GitLab summary lookup rejects', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, gitlabIntegration.id, {
          platform: 'gitlab',
          platform_project_id: 456,
          pr_url: `https://gitlab.example.com/${REPO}/-/merge_requests/123`,
        })
      )
      .returning();
    mockFindKiloReviewNote.mockRejectedValueOnce(new Error('summary lookup failed'));

    await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'gitlab',
    });

    expect(mockFindKiloReviewNote).toHaveBeenCalledTimes(1);
    expect(mockUpdatePreviousReviewSummary).toHaveBeenCalledWith(review.id, {
      body: null,
      headSha: null,
      observed: false,
    });
    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      123,
      expect.objectContaining({ existingReviewState: null })
    );
  });

  it('infers no-issues status from the current summary without archived warnings', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id))
      .returning();
    mockFindKiloReviewComment.mockResolvedValueOnce({
      commentId: 99,
      body: [
        '<!-- kilo-review -->',
        '## Code Review Summary',
        '',
        '**Status:** No Issues Found | **Recommendation:** Merge',
        '',
        '<!-- kilo-review-history -->',
        '<details>',
        '<summary><b>Previous Review Summary</b></summary>',
        '',
        '<!-- kilo-review-history-entry -->',
        '### Previous review',
        '',
        '**Status:** 1 Issue Found',
        '',
        'Archived WARNING',
        '',
        '</details>',
        '<!-- /kilo-review-history -->',
      ].join('\n'),
    });

    await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      123,
      expect.objectContaining({
        existingReviewState: expect.objectContaining({ previousStatus: 'no-issues' }),
      })
    );
  });

  it('infers issues-found status from the current summary without archived no-issues text', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id))
      .returning();
    mockFindKiloReviewComment.mockResolvedValueOnce({
      commentId: 99,
      body: [
        '<!-- kilo-review -->',
        '## Code Review Summary',
        '',
        '**Status:** 1 Issue Found | **Recommendation:** Address before merge',
        '',
        'WARNING in current summary',
        '',
        '<!-- kilo-review-history -->',
        '<details>',
        '<summary><b>Previous Review Summary</b></summary>',
        '',
        '<!-- kilo-review-history-entry -->',
        '### Previous review',
        '',
        '**Status:** No Issues Found | **Recommendation:** Merge',
        '',
        '</details>',
        '<!-- /kilo-review-history -->',
      ].join('\n'),
    });

    await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      123,
      expect.objectContaining({
        existingReviewState: expect.objectContaining({ previousStatus: 'issues-found' }),
      })
    );
  });

  it('fetches GitLab REVIEW.md from the base ref when enabled', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, gitlabIntegration.id, {
          platform: 'gitlab',
          platform_project_id: 456,
          gitlab_instance_url: null,
          pr_url: `https://gitlab.example.com/${REPO}/-/merge_requests/123`,
        })
      )
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'gitlab',
    });
    const [stored] = await db
      .select({ instance: cloud_agent_code_reviews.gitlab_instance_url })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, review.id));
    expect(stored?.instance).toBe('https://gitlab.example.com');

    expect(payload.sessionInput).toMatchObject({
      gitUrl: `https://gitlab.example.com/${REPO}.git`,
      gitToken: 'gitlab-project-token',
      platform: 'gitlab',
      gitlabMergeRequestIid: 123,
    });
    // GitLab sessions are reused across reviews, so the publication self-check is GitHub-only.
    expect(payload.sessionInput).not.toHaveProperty('envVars');
    expect(payload.repositorySize).toBe('100 MB');
    expect(payload.sessionInput).not.toHaveProperty('gitlabCodeReviewTokenRef');
    expect(mockFetchGitLabRepositorySize).toHaveBeenCalledWith(
      'gitlab-project-token',
      REPO,
      'https://gitlab.example.com'
    );
    expect(mockFindPreviousCompletedReview).toHaveBeenCalledWith(
      {
        owner: { type: 'user', id: testUser.id, userId: testUser.id },
        platform: 'gitlab',
        repoFullName: REPO,
        prNumber: 123,
        platformIntegrationId: gitlabIntegration.id,
        gitLabInstanceUrl: 'https://gitlab.example.com',
        providerRepositoryId: null,
        gitLabLegacyReview: {
          platformIntegrationId: gitlabIntegration.id,
          platformProjectId: 456,
          prUrl: `https://gitlab.example.com/${REPO}/-/merge_requests/123`,
        },
      },
      'headsha123',
      {}
    );
    expect(mockFetchGitLabRootTextFileAtRef).toHaveBeenCalledWith(
      'gitlab-project-token',
      REPO,
      'REVIEW.md',
      'main',
      'https://gitlab.example.com'
    );
    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      123,
      expect.objectContaining({
        gitlabContext: { baseSha: 'base-sha', startSha: 'start-sha', headSha: 'headsha123' },
        repositoryReviewInstructions: '# GitLab review policy',
      })
    );
    expect(mockUpdateRepositoryReviewInstructionsMetadata).toHaveBeenCalledWith(review.id, {
      imports: [],
      used: true,
      ref: 'main',
      truncated: false,
    });
  });

  it('builds forward-shaped reviewAgents for a standard review (single agent mirroring the session model)', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, gitlabIntegration.id, {
          platform: 'gitlab',
          platform_project_id: 456,
          pr_url: `https://gitlab.example.com/${REPO}/-/merge_requests/123`,
        })
      )
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: { ...baseAgentConfig, thinking_effort: 'high' } },
      platform: 'gitlab',
    });

    // Standard review => exactly one 'standard' agent, and agents[0] mirrors what the
    // session actually runs on (no drift between the two).
    expect(payload.reviewAgents).toEqual({
      reviewType: 'standard',
      agents: [{ role: 'standard', model: 'test-model', thinkingEffort: 'high' }],
    });
    expect(payload.reviewAgents.agents[0].model).toBe(payload.sessionInput.model);
    expect(payload.reviewAgents.agents[0].thinkingEffort).toBe(payload.sessionInput.variant);
  });

  it('refuses a historical GitLab review whose canonical MR URL belongs to the previous instance', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, gitlabIntegration.id, {
          platform: 'gitlab',
          platform_project_id: 456,
          gitlab_instance_url: null,
          pr_number: 5123,
          pr_url: `https://old.gitlab.example.com/${REPO}/-/merge_requests/5123`,
        })
      )
      .returning();
    await expect(
      prepareReviewPayload({
        reviewId: review.id,
        owner: { type: 'user', id: testUser.id, userId: testUser.id },
        agentConfig: { config: baseAgentConfig },
        platform: 'gitlab',
      })
    ).rejects.toThrow('GitLab review instance is unknown or no longer connected');
    expect(mockGetOrCreateProjectAccessToken).not.toHaveBeenCalled();
  });

  it('throws when a provider GitLab review is missing its integration', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, null, {
          platform: 'gitlab',
          pr_url: `https://gitlab.example.com/${REPO}/-/merge_requests/123`,
        })
      )
      .returning();

    await expect(
      prepareReviewPayload({
        reviewId: review.id,
        owner: { type: 'user', id: testUser.id, userId: testUser.id },
        agentConfig: { config: baseAgentConfig },
        platform: 'gitlab',
      })
    ).rejects.toThrow('is missing its integration');
  });

  it('reports a rejected GitLab credential as a reconnect problem', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, gitlabIntegration.id, {
          platform: 'gitlab',
          platform_project_id: 456,
          pr_url: `https://gitlab.example.com/${REPO}/-/merge_requests/123`,
        })
      )
      .returning();
    // The service wraps the adapter refusal, so the cause carries the kind.
    mockGetOrCreateProjectAccessToken.mockRejectedValueOnce(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message:
          'GitLab rejected the connected credential. Reconnect the GitLab integration and try again.',
        cause: new GitLabAuthenticationError(456, 401, 'GitLab rejected the credential.'),
      })
    );

    const failure = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'gitlab',
    }).catch((error: unknown) => error);

    expect((failure as Error).message).toBe(
      `GitLab rejected the connected credential while preparing this review of ${REPO}. Reconnect the GitLab integration, then retry.`
    );
    expect((failure as Error).message).not.toContain('Maintainer');
    expect(failure).toBeInstanceOf(GitLabReviewCredentialRejectedError);
    // The credential is the customer's to replace, so this is not an unexpected error.
    expect(captureException).not.toHaveBeenCalled();
    // One countable event with the stable reason keeps the rejection visible in logs.
    expect(gitlabCredentialRejectionEvents()).toEqual([
      [
        '[prepareReviewPayload] GitLab credential rejected',
        {
          reviewId: review.id,
          platform: 'gitlab',
          ownerType: 'user',
          ownerId: testUser.id,
          integrationId: gitlabIntegration.id,
          repoFullName: REPO,
          reason: 'gitlab_credential_rejected',
        },
      ],
    ]);
  });

  it('reports a broker reconnect refusal as a reconnect problem', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, gitlabIntegration.id, {
          platform: 'gitlab',
          platform_project_id: 456,
          pr_url: `https://gitlab.example.com/${REPO}/-/merge_requests/123`,
        })
      )
      .returning();
    mockGetOrCreateProjectAccessToken.mockRejectedValueOnce(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'GitLab integration must be reconnected',
      })
    );

    await expect(
      prepareReviewPayload({
        reviewId: review.id,
        owner: { type: 'user', id: testUser.id, userId: testUser.id },
        agentConfig: { config: baseAgentConfig },
        platform: 'gitlab',
      })
    ).rejects.toThrow('Reconnect the GitLab integration, then retry.');
    expect(captureException).not.toHaveBeenCalled();
    expect(gitlabCredentialRejectionEvents()).toEqual([
      [
        '[prepareReviewPayload] GitLab credential rejected',
        {
          reviewId: review.id,
          platform: 'gitlab',
          ownerType: 'user',
          ownerId: testUser.id,
          integrationId: gitlabIntegration.id,
          repoFullName: REPO,
          reason: 'gitlab_credential_rejected',
        },
      ],
    ]);
  });

  it('keeps Maintainer-role guidance when GitLab refuses the role', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, gitlabIntegration.id, {
          platform: 'gitlab',
          platform_project_id: 456,
          pr_url: `https://gitlab.example.com/${REPO}/-/merge_requests/123`,
        })
      )
      .returning();
    mockGetOrCreateProjectAccessToken.mockRejectedValueOnce(
      new GitLabProjectAccessTokenPermissionError(
        456,
        403,
        'Insufficient permissions to create Project Access Token for project 456. Requires Maintainer role or higher.'
      )
    );

    await expect(
      prepareReviewPayload({
        reviewId: review.id,
        owner: { type: 'user', id: testUser.id, userId: testUser.id },
        agentConfig: { config: baseAgentConfig },
        platform: 'gitlab',
      })
    ).rejects.toThrow('You need Maintainer role or higher');
    // A permission refusal is not the reconnect case, so it stays reported.
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it('preserves the wrapped service guidance for a create refusal', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, gitlabIntegration.id, {
          platform: 'gitlab',
          platform_project_id: 456,
          pr_url: `https://gitlab.example.com/${REPO}/-/merge_requests/123`,
        })
      )
      .returning();
    // The service wraps the adapter refusal in a TRPCError before the trigger sees it.
    mockGetOrCreateProjectAccessToken.mockRejectedValueOnce(
      new TRPCError({
        code: 'FORBIDDEN',
        message:
          'Cannot create bot token for project 456. Check that the group plan and settings allow project access tokens.',
      })
    );

    const request = prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'gitlab',
    });

    await expect(request).rejects.toThrow(
      'Check that the group plan and settings allow project access tokens.'
    );
    await expect(request).rejects.not.toThrow('You need Maintainer role or higher');
    // A permission refusal is not the reconnect case, so it stays reported.
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it('prepares a fresh tokenless Bitbucket review from exact organization integration identity', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, bitbucketIntegration.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
          platform: 'bitbucket',
          repo_full_name: BITBUCKET_REPO,
          pr_url: `https://bitbucket.org/${BITBUCKET_REPO}/pull-requests/123`,
          head_sha: BITBUCKET_HEAD_SHA,
        })
      )
      .returning();
    mockFindPreviousCompletedReview.mockResolvedValueOnce({
      head_sha: 'previous-bitbucket-head',
      session_id: 'agent_previous_bitbucket',
    });
    const bitbucketConfig = {
      ...baseAgentConfig,
      repository_selection_mode: 'selected' as const,
      selected_repository_ids: [BITBUCKET_REPOSITORY_UUID],
      gate_threshold: 'critical' as const,
      disable_review_md: false,
      review_memory_enabled: true,
      review_analytics_enabled: true,
      sandbox_allocation: 'aws-ec2-16g' as const,
    } satisfies CodeReviewAgentConfig;

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'org', id: testOrganizationId, userId: testUser.id },
      agentConfig: { config: bitbucketConfig },
      platform: 'bitbucket',
    });

    expect(payload).toMatchObject({
      reviewId: review.id,
      owner: { type: 'org', id: testOrganizationId, userId: testUser.id },
      sessionInput: {
        gitUrl: `https://bitbucket.org/${BITBUCKET_REPO}.git`,
        kilocodeOrganizationId: testOrganizationId,
        platform: 'bitbucket',
        bitbucketWorkspaceUuid: BITBUCKET_WORKSPACE_UUID,
        bitbucketWorkspaceSlug: 'review-workspace',
        bitbucketRepositoryUuid: BITBUCKET_REPOSITORY_UUID,
        bitbucketRepositorySlug: BITBUCKET_REPOSITORY_SLUG,
        bitbucketIntegrationId: bitbucketIntegration.id,
        bitbucketPullRequestId: 123,
        bitbucketExpectedHeadSha: BITBUCKET_HEAD_SHA,
        upstreamBranch: 'feature/review-policy',
        prompt: 'generated prompt',
        sandboxAllocation: 'aws-ec2-16g',
      },
    });
    expect(payload.previousCloudAgentSessionId).toBeUndefined();
    // Bitbucket must carry the same forward-shaped reviewAgents contract as
    // GitHub/GitLab, mirroring the session's model (no drift).
    expect(payload.reviewAgents).toEqual({
      reviewType: 'standard',
      agents: [{ role: 'standard', model: 'test-model', thinkingEffort: null }],
    });
    expect(payload.reviewAgents.agents[0].model).toBe(payload.sessionInput.model);
    expect(payload.sessionInput).not.toHaveProperty('githubToken');
    expect(payload.sessionInput).not.toHaveProperty('gitToken');
    expect(payload.sessionInput).not.toHaveProperty('gateThreshold');
    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(bitbucketConfig, BITBUCKET_REPO, 123, {
      platform: 'bitbucket',
      expectedHeadSha: BITBUCKET_HEAD_SHA,
    });
    expect(mockFindPreviousCompletedReview).not.toHaveBeenCalled();
    expect(mockFetchGitHubRootTextFileAtRef).not.toHaveBeenCalled();
    expect(mockFetchGitLabRootTextFileAtRef).not.toHaveBeenCalled();
    expect(mockUpdatePreviousReviewSummary).not.toHaveBeenCalled();
    expect(mockUpdateRepositoryReviewInstructionsMetadata).not.toHaveBeenCalled();
  });

  it('carries the organization compute choice on a GitHub review', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, organizationIntegration.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
        })
      )
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'org', id: testOrganizationId, userId: testUser.id },
      agentConfig: {
        config: { ...baseAgentConfig, sandbox_allocation: 'cloudflare-containers-standard-4' },
      },
      platform: 'github',
    });

    expect(payload.sessionInput.sandboxAllocation).toBe('cloudflare-containers-standard-4');
    expect(payload.sessionInput).not.toHaveProperty('githubIntegrationId');
    expect(payload.sessionInput).not.toHaveProperty('githubAccessPurpose');
  });

  it('omits a retired Vercel compute choice so follow-ups can reuse the session', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, organizationIntegration.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
        })
      )
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'org', id: testOrganizationId, userId: testUser.id },
      agentConfig: {
        config: { ...baseAgentConfig, sandbox_allocation: 'vercel-small' },
      },
      platform: 'github',
    });

    expect(payload.sessionInput).not.toHaveProperty('sandboxAllocation');
    expect(payload.sessionInput).not.toHaveProperty('githubIntegrationId');
    expect(payload.sessionInput).not.toHaveProperty('githubAccessPurpose');
  });

  it('pins a delegated GitHub review to its agent-only organization link', async () => {
    const installationId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const [installation] = await db
      .insert(github_app_installations)
      .values({
        github_app_type: 'standard',
        installation_id: installationId,
        account_login: 'test-org',
        lifecycle_state: 'active',
        sharing_mode: 'exclusive',
        repository_access: 'all',
      })
      .returning();
    const [delegatedIntegration] = await db
      .insert(platform_integrations)
      .values(
        defineIntegration(testUser.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
          github_connection_role: 'agent_only',
          platform_installation_id: installationId,
          github_installation_id: installation.id,
        })
      )
      .returning();
    try {
      const [review] = await db
        .insert(cloud_agent_code_reviews)
        .values(
          defineReview(testUser.id, delegatedIntegration.id, {
            owned_by_user_id: null,
            owned_by_organization_id: testOrganizationId,
            provider_repository_id: '424242',
          })
        )
        .returning();

      const payload = await prepareReviewPayload({
        reviewId: review.id,
        owner: { type: 'org', id: testOrganizationId, userId: testUser.id },
        agentConfig: { config: baseAgentConfig },
        platform: 'github',
      });

      expect(payload.sessionInput).toMatchObject({
        githubRepo: REPO,
        githubIntegrationId: delegatedIntegration.id,
        githubAccessPurpose: 'agent',
        githubRepositoryId: 424242,
        kilocodeOrganizationId: testOrganizationId,
      });
    } finally {
      await db
        .delete(cloud_agent_code_reviews)
        .where(eq(cloud_agent_code_reviews.platform_integration_id, delegatedIntegration.id));
      await db
        .delete(platform_integrations)
        .where(eq(platform_integrations.id, delegatedIntegration.id));
      await db
        .delete(github_app_installations)
        .where(eq(github_app_installations.id, installation.id));
    }
  });

  it('carries the organization compute choice on a GitLab review', async () => {
    const [orgGitLabIntegration] = await db
      .insert(platform_integrations)
      .values(
        defineIntegration(testUser.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
          platform: 'gitlab',
          integration_type: 'oauth',
          platform_installation_id: `gitlab-org-${Date.now()}-${Math.random()}`,
          metadata: {
            access_token: 'gitlab-oauth-token',
            gitlab_instance_url: 'https://gitlab.example.com',
          },
        })
      )
      .returning();
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, orgGitLabIntegration.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
          platform: 'gitlab',
          platform_project_id: 456,
          pr_url: `https://gitlab.example.com/${REPO}/-/merge_requests/123`,
        })
      )
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'org', id: testOrganizationId, userId: testUser.id },
      agentConfig: { config: { ...baseAgentConfig, sandbox_allocation: 'aws-ec2-8g' } },
      platform: 'gitlab',
    });

    expect(payload.sessionInput).toMatchObject({
      platform: 'gitlab',
      sandboxAllocation: 'aws-ec2-8g',
    });
  });

  it('never carries a compute choice for a personal owner', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id))
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: {
        config: { ...baseAgentConfig, sandbox_allocation: 'cloudflare-containers-standard-4' },
      },
      platform: 'github',
    });

    expect(payload.sessionInput).not.toHaveProperty('sandboxAllocation');
  });

  it('omits the compute choice when the organization has none saved', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, organizationIntegration.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
        })
      )
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'org', id: testOrganizationId, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(payload.sessionInput).not.toHaveProperty('sandboxAllocation');
  });

  it('rejects a Bitbucket review whose repo is not selected in the integration cache', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, bitbucketIntegration.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
          platform: 'bitbucket',
          repo_full_name: 'review-workspace/not-selected',
          pr_url: 'https://bitbucket.org/review-workspace/not-selected/pull-requests/123',
          head_sha: BITBUCKET_HEAD_SHA,
        })
      )
      .returning();

    await expect(
      prepareReviewPayload({
        reviewId: review.id,
        owner: { type: 'org', id: testOrganizationId, userId: testUser.id },
        agentConfig: {
          config: {
            ...baseAgentConfig,
            repository_selection_mode: 'selected',
            selected_repository_ids: [BITBUCKET_REPOSITORY_UUID],
          },
        },
        platform: 'bitbucket',
      })
    ).rejects.toThrow('Bitbucket review repository identity does not match its integration cache');

    expect(mockGenerateReviewPrompt).not.toHaveBeenCalled();
  });

  it('normalizes trailing slashes in self-hosted GitLab review repository URLs', async () => {
    const [trailingSlashIntegration] = await db
      .insert(platform_integrations)
      .values(
        defineIntegration(testUser.id, {
          platform: 'gitlab',
          integration_type: 'oauth',
          platform_installation_id: `gitlab-trailing-${Date.now()}-${Math.random()}`,
          metadata: {
            access_token: 'gitlab-oauth-token',
            gitlab_instance_url: 'https://gitlab.example.com/gitlab/',
          },
        })
      )
      .returning();
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, trailingSlashIntegration.id, {
          platform: 'gitlab',
          platform_project_id: 456,
          gitlab_instance_url: 'https://gitlab.example.com/gitlab',
          pr_url: `https://gitlab.example.com/gitlab/${REPO}/-/merge_requests/123`,
        })
      )
      .returning();

    try {
      const payload = await prepareReviewPayload({
        reviewId: review.id,
        owner: { type: 'user', id: testUser.id, userId: testUser.id },
        agentConfig: { config: baseAgentConfig },
        platform: 'gitlab',
      });

      expect(payload.sessionInput.gitUrl).toBe(`https://gitlab.example.com/gitlab/${REPO}.git`);
    } finally {
      await db
        .delete(platform_integrations)
        .where(eq(platform_integrations.id, trailingSlashIntegration.id));
    }
  });

  it('falls back to built-in guidance when REVIEW.md is missing', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id))
      .returning();
    mockFetchGitHubRootTextFileAtRef.mockResolvedValueOnce(null);

    await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      123,
      expect.objectContaining({ repositoryReviewInstructions: null })
    );
    expect(mockUpdateRepositoryReviewInstructionsMetadata).toHaveBeenCalledWith(review.id, {
      imports: [],
      used: false,
      ref: null,
      truncated: false,
    });
  });

  it('continues payload preparation when repository size lookup fails', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id))
      .returning();
    mockFetchGitHubRepositorySize.mockRejectedValueOnce(new Error('metadata unavailable'));

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(payload.repositorySize).toBeNull();
    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      123,
      expect.any(Object)
    );
  });

  it('falls back to built-in guidance when REVIEW.md is empty', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id))
      .returning();
    mockFetchGitHubRootTextFileAtRef.mockResolvedValueOnce('  \n\t\n');

    await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      123,
      expect.objectContaining({ repositoryReviewInstructions: null })
    );
    expect(mockUpdateRepositoryReviewInstructionsMetadata).toHaveBeenCalledWith(review.id, {
      imports: [],
      used: false,
      ref: null,
      truncated: false,
    });
  });

  it('falls back to built-in guidance when REVIEW.md fetch fails', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id))
      .returning();
    mockFetchGitHubRootTextFileAtRef.mockRejectedValueOnce(new Error('temporary outage'));

    await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      123,
      expect.objectContaining({ repositoryReviewInstructions: null })
    );
    expect(mockUpdateRepositoryReviewInstructionsMetadata).toHaveBeenCalledWith(review.id, {
      imports: [],
      used: false,
      ref: null,
      truncated: false,
    });
  });

  it('skips GitHub REVIEW.md lookup by default', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id))
      .returning();

    await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: {
        config: {
          ...baseAgentConfig,
          disable_review_md: undefined,
        },
      },
      platform: 'github',
    });

    expect(mockFetchGitHubRootTextFileAtRef).not.toHaveBeenCalled();
    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      123,
      expect.objectContaining({ repositoryReviewInstructions: null })
    );
    expect(mockUpdateRepositoryReviewInstructionsMetadata).toHaveBeenCalledWith(review.id, {
      imports: [],
      used: false,
      ref: null,
      truncated: false,
    });
  });

  it('skips GitLab REVIEW.md lookup when disabled', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, gitlabIntegration.id, {
          platform: 'gitlab',
          platform_project_id: 456,
          pr_url: `https://gitlab.example.com/${REPO}/-/merge_requests/123`,
        })
      )
      .returning();

    await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: {
        config: {
          ...baseAgentConfig,
          disable_review_md: true,
        },
      },
      platform: 'gitlab',
    });

    expect(mockFetchGitLabRootTextFileAtRef).not.toHaveBeenCalled();
    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      123,
      expect.objectContaining({ repositoryReviewInstructions: null })
    );
    expect(mockUpdateRepositoryReviewInstructionsMetadata).toHaveBeenCalledWith(review.id, {
      imports: [],
      used: false,
      ref: null,
      truncated: false,
    });
  });

  it('persists truncation metadata for large REVIEW.md content', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id))
      .returning();
    mockFetchGitHubRootTextFileAtRef.mockResolvedValueOnce('a'.repeat(20_005));

    await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(mockUpdateRepositoryReviewInstructionsMetadata).toHaveBeenCalledWith(review.id, {
      imports: [],
      used: true,
      ref: 'main',
      truncated: true,
    });
    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      123,
      expect.objectContaining({
        repositoryReviewInstructions: expect.stringContaining(
          '[REVIEW.md truncated after 20000 characters.]'
        ),
      })
    );
  });

  it('uses the stable GitHub pull ref for agent checkout when the stored head_ref is a branch name', async () => {
    const prNumber = 1234;
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id, { pr_number: prNumber }))
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected inserted review');
    }

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: {
        type: 'user',
        id: testUser.id,
        userId: testUser.id,
      },
      agentConfig: {
        config: baseAgentConfig,
      },
      platform: 'github',
    });

    expect(payload.sessionInput).toMatchObject({
      githubRepo: REPO,
      platform: 'github',
      upstreamBranch: 'refs/pull/1234/head',
      githubPullRequestNumber: 1234,
    });
    expect(payload.sessionInput).not.toHaveProperty('envVars');
    expect(payload.sessionInput).not.toHaveProperty('gitlabCodeReviewTokenRef');
    expect(payload.sessionInput).not.toHaveProperty('gitlabMergeRequestIid');
  });

  it('carries a valid GitHub head SHA and omits an invalid one', async () => {
    const headSha = '0123456789abcdef0123456789abcdef01234567';
    const [validReview] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id, { pr_number: 1236, head_sha: headSha }))
      .returning({ id: cloud_agent_code_reviews.id });
    if (!validReview) throw new Error('Expected inserted review');

    const validPayload = await prepareReviewPayload({
      reviewId: validReview.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });
    expect(validPayload.sessionInput.githubExpectedHeadSha).toBe(headSha);

    const [invalidReview] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id, { pr_number: 1237, head_sha: 'not-a-sha' }))
      .returning({ id: cloud_agent_code_reviews.id });
    if (!invalidReview) throw new Error('Expected inserted review');

    const invalidPayload = await prepareReviewPayload({
      reviewId: invalidReview.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });
    expect(invalidPayload.sessionInput).not.toHaveProperty('githubExpectedHeadSha');
  });

  it('pins the shared GitHub association a review session must authorize with', async () => {
    const [installation] = await db
      .insert(github_app_installations)
      .values({
        github_app_type: 'standard',
        installation_id: `${Date.now()}${Math.floor(Math.random() * 1000)}`,
        account_login: 'test-org',
        account_type: 'Organization',
        lifecycle_state: 'active',
        sharing_mode: 'web_cloud_agent',
      })
      .returning();
    const [sharedIntegration] = await db
      .insert(platform_integrations)
      .values(
        defineIntegration(testUser.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
          platform_installation_id: installation.installation_id,
          github_installation_id: installation.id,
          github_connection_role: 'agent_only',
        })
      )
      .returning();
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, sharedIntegration.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
          provider_repository_id: '424242',
        })
      )
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'org', id: testOrganizationId, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(payload.sessionInput).toMatchObject({
      githubRepo: REPO,
      kilocodeOrganizationId: testOrganizationId,
      githubIntegrationId: sharedIntegration.id,
      githubAccessPurpose: 'agent',
      githubRepositoryId: 424242,
    });
    // The stored token is minted for the reviewed repository, never for the whole association.
    expect(mockGenerateGitHubReviewInstallationToken).toHaveBeenCalledWith(
      installation.installation_id,
      424242,
      sharedIntegration.id,
      'standard'
    );
    expect(mockGenerateGitHubInstallationToken).not.toHaveBeenCalled();

    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.id, sharedIntegration.id));
    await db
      .delete(github_app_installations)
      .where(eq(github_app_installations.id, installation.id));
  });

  it('refuses a shared GitHub review that names no repository ID', async () => {
    const [installation] = await db
      .insert(github_app_installations)
      .values({
        github_app_type: 'standard',
        installation_id: `${Date.now()}${Math.floor(Math.random() * 1000)}`,
        account_login: 'test-org',
        account_type: 'Organization',
        lifecycle_state: 'active',
        sharing_mode: 'web_cloud_agent',
      })
      .returning();
    const [sharedIntegration] = await db
      .insert(platform_integrations)
      .values(
        defineIntegration(testUser.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
          platform_installation_id: installation.installation_id,
          github_installation_id: installation.id,
          github_connection_role: 'agent_only',
        })
      )
      .returning();
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, sharedIntegration.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
        })
      )
      .returning();

    await expect(
      prepareReviewPayload({
        reviewId: review.id,
        owner: { type: 'org', id: testOrganizationId, userId: testUser.id },
        agentConfig: { config: baseAgentConfig },
        platform: 'github',
      })
    ).rejects.toThrow('has no GitHub repository ID');

    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.id, sharedIntegration.id));
    await db
      .delete(github_app_installations)
      .where(eq(github_app_installations.id, installation.id));
  });

  it('resolves a shared review repository ID from the integration cache when the row has none', async () => {
    const [installation] = await db
      .insert(github_app_installations)
      .values({
        github_app_type: 'standard',
        installation_id: `${Date.now()}${Math.floor(Math.random() * 1000)}`,
        account_login: 'test-org',
        account_type: 'Organization',
        lifecycle_state: 'active',
        sharing_mode: 'web_cloud_agent',
      })
      .returning();
    const [sharedIntegration] = await db
      .insert(platform_integrations)
      .values(
        defineIntegration(testUser.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
          platform_installation_id: installation.installation_id,
          github_installation_id: installation.id,
          github_connection_role: 'agent_only',
          repository_access: 'selected',
          repositories: [{ id: 777, name: 'repo', full_name: REPO, private: false }],
        })
      )
      .returning();
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, sharedIntegration.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
        })
      )
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'org', id: testOrganizationId, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(payload.sessionInput).toMatchObject({ githubRepositoryId: 777 });
    expect(mockGenerateGitHubReviewInstallationToken).toHaveBeenCalledWith(
      expect.any(String),
      777,
      sharedIntegration.id,
      'standard'
    );

    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.id, sharedIntegration.id));
    await db
      .delete(github_app_installations)
      .where(eq(github_app_installations.id, installation.id));
  });

  it('leaves a workflow GitHub association unpinned for the review session', async () => {
    const [workflowIntegration] = await db
      .insert(platform_integrations)
      .values(
        defineIntegration(testUser.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
          github_connection_role: 'workflow',
        })
      )
      .returning();
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, workflowIntegration.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
        })
      )
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'org', id: testOrganizationId, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(payload.sessionInput).not.toHaveProperty('githubIntegrationId');
    expect(payload.sessionInput).not.toHaveProperty('githubAccessPurpose');

    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.id, workflowIntegration.id));
  });

  it('does not continue previous cloud-agent sessions for GitHub pull-ref reviews', async () => {
    const prNumber = 1235;
    mockFindPreviousCompletedReview.mockResolvedValueOnce({
      head_sha: 'sha-previous',
      session_id: 'previous-cloud-agent-session',
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id, { pr_number: prNumber }))
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected inserted review');
    }

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: {
        type: 'user',
        id: testUser.id,
        userId: testUser.id,
      },
      agentConfig: {
        config: baseAgentConfig,
      },
      platform: 'github',
    });

    expect(payload.previousCloudAgentSessionId).toBeUndefined();
    expect(payload.sessionInput).toMatchObject({
      githubRepo: REPO,
      platform: 'github',
      upstreamBranch: 'refs/pull/1235/head',
    });
  });

  it('uses the stable merge-request ref for GitLab agent checkout when the stored head_ref is a source branch', async () => {
    const prNumber = 1238;
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, gitlabIntegration.id, {
          platform: 'gitlab',
          platform_project_id: 456,
          pr_number: prNumber,
          pr_url: `https://gitlab.example.com/${REPO}/-/merge_requests/${prNumber}`,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected inserted review');
    }

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: {
        type: 'user',
        id: testUser.id,
        userId: testUser.id,
      },
      agentConfig: {
        config: baseAgentConfig,
      },
      platform: 'gitlab',
    });

    expect(payload.sessionInput).toMatchObject({
      platform: 'gitlab',
      upstreamBranch: 'refs/merge-requests/1238/head',
      gitlabMergeRequestIid: prNumber,
    });
  });

  it.each(['unbound', 'bound'])('does not continue %s GitLab sessions', async delivery => {
    const bound = delivery === 'bound';
    const verifiedRepositoryId = 'https://gitlab.example.com/-/projects/456';
    const prNumber = 1236;
    const verifiedCheckoutRef = `refs/merge-requests/${prNumber}/head`;
    const prUrl = `https://gitlab.example.com/${REPO}/-/merge_requests/${prNumber}`;
    const completed = defineReview(testUser.id, gitlabIntegration.id, {
      platform: 'gitlab',
      platform_project_id: 456,
      gitlab_instance_url: null,
      pr_number: prNumber,
      pr_url: prUrl,
      status: 'completed',
      head_sha: 'gitlab-previous-sha',
      session_id: 'previous-gitlab-cloud-agent-session',
      created_at: '2026-01-01T00:00:00Z',
    });
    await db.insert(cloud_agent_code_reviews).values([
      {
        ...completed,
        gitlab_instance_url: 'https://gitlab.example.com',
        provider_repository_id: verifiedRepositoryId,
        head_ref: verifiedCheckoutRef,
        head_sha: 'verified-previous-sha',
        session_id: 'verified-gitlab-cloud-agent-session',
        created_at: '2025-12-31T00:00:00Z',
      },
      completed,
      {
        ...completed,
        platform_project_id: 999,
        head_sha: 'different-project-sha',
        session_id: 'different-project-session',
        created_at: '2026-01-02T00:00:00Z',
      },
      {
        ...completed,
        pr_url: `https://other.gitlab.example.com/${REPO}/-/merge_requests/${prNumber}`,
        head_sha: 'different-instance-sha',
        session_id: 'different-instance-session',
        created_at: '2026-01-03T00:00:00Z',
      },
    ]);
    const reviewDb = jest.requireActual<typeof CodeReviewsDb>('@/lib/code-reviews/db/code-reviews');
    mockFindPreviousCompletedReview.mockImplementationOnce(reviewDb.findPreviousCompletedReview);

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, gitlabIntegration.id, {
          platform: 'gitlab',
          pr_number: prNumber,
          platform_project_id: 456,
          ...(bound
            ? { provider_repository_id: verifiedRepositoryId, head_ref: verifiedCheckoutRef }
            : {}),
          pr_url: prUrl,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected inserted review');
    }

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: {
        type: 'user',
        id: testUser.id,
        userId: testUser.id,
      },
      agentConfig: {
        config: baseAgentConfig,
      },
      platform: 'gitlab',
    });

    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      prNumber,
      expect.objectContaining({
        previousHeadSha: bound ? 'verified-previous-sha' : 'gitlab-previous-sha',
      })
    );
    expect(payload.previousCloudAgentSessionId).toBeUndefined();
    expect(logExceptInTest).toHaveBeenCalledWith(
      '[prepareReviewPayload] Disabling GitLab session continuation for merge-request-ref checkout safety',
      expect.objectContaining({ reviewId: review.id })
    );
  });

  it('binds fixed-thread resolution for a manual review that publishes to GitHub', async () => {
    const previousHeadSha = '1'.repeat(40);
    const pinnedHeadSha = '2'.repeat(40);
    const candidate = {
      threadId: 'THREAD_1',
      rootCommentId: '9001',
      path: 'src/a.ts',
      line: 10,
      issueExcerpt: 'Excerpt',
      rootUpdatedAt: '2026-01-01T00:00:00Z',
      reviewedHeadSha: previousHeadSha,
    };
    mockFindPreviousCompletedReview.mockResolvedValue({
      head_sha: previousHeadSha,
      session_id: null,
    });
    mockSelectGitHubCandidates.mockReturnValue([candidate]);
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'github',
      created_by: testUser.id,
      config: { ...baseAgentConfig, auto_resolve_fixed_threads: true },
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, integration.id, {
          provider_repository_id: '12345',
          head_sha: pinnedHeadSha,
          manual_config: {
            agentConfig: { ...baseAgentConfig, auto_resolve_fixed_threads: true },
            instructions: null,
            outputMode: 'provider',
          },
        })
      )
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(mockSelectGitHubCandidates).toHaveBeenCalledWith(
      expect.objectContaining({ currentHeadSha: pinnedHeadSha })
    );
    expect(mockFindPreviousCompletedReview).toHaveBeenCalledWith(
      expect.objectContaining({ repoFullName: REPO, prNumber: 123 }),
      'headsha123',
      { includeManualReviews: true }
    );
    expect(payload.threadResolution).toEqual({
      version: 1,
      platform: 'github',
      ownerType: 'user',
      ownerId: testUser.id,
      integrationId: integration.id,
      providerRepositoryId: '12345',
      repoFullName: REPO,
      prNumber: 123,
      previousHeadSha,
      pinnedHeadSha,
      candidates: [candidate],
    });
    // The manual run still reviews the full change, not an incremental diff.
    expect(mockGenerateReviewPrompt).toHaveBeenCalledWith(
      expect.any(Object),
      REPO,
      123,
      expect.objectContaining({
        outputMode: 'provider',
        previousHeadSha: null,
        threadResolutionCandidates: [candidate],
      })
    );
  });

  it('uses current owner settings, not the manual snapshot, for eligibility', async () => {
    mockFindPreviousCompletedReview.mockResolvedValue({
      head_sha: '1'.repeat(40),
      session_id: null,
    });
    mockSelectGitHubCandidates.mockReturnValue([]);
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'github',
      created_by: testUser.id,
      config: {
        ...baseAgentConfig,
        auto_resolve_fixed_threads: true,
        repository_selection_mode: 'selected',
        selected_repository_ids: [999],
      },
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, integration.id, {
          provider_repository_id: '12345',
          head_sha: '2'.repeat(40),
          manual_config: {
            agentConfig: { ...baseAgentConfig, auto_resolve_fixed_threads: true },
            instructions: null,
            outputMode: 'provider',
          },
        })
      )
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(payload.threadResolution).toBeUndefined();
    expect(mockReadGitHubThreadResolutionState).not.toHaveBeenCalled();
    expect(mockSelectGitHubCandidates).not.toHaveBeenCalled();
    expect(logExceptInTest).toHaveBeenCalledWith(
      'code_review_thread_resolution_binding_skipped',
      expect.objectContaining({ reason: 'repository_not_selected' })
    );
  });

  it('emits a stable reason when the manual prior-head lookup fails', async () => {
    mockFindPreviousCompletedReview.mockRejectedValue(new Error('database unavailable'));
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'github',
      created_by: testUser.id,
      config: { ...baseAgentConfig, auto_resolve_fixed_threads: true },
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, integration.id, {
          provider_repository_id: '12345',
          head_sha: '2'.repeat(40),
          manual_config: {
            agentConfig: { ...baseAgentConfig, auto_resolve_fixed_threads: true },
            instructions: null,
            outputMode: 'provider',
          },
        })
      )
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(payload.threadResolution).toBeUndefined();
    expect(mockReadGitHubThreadResolutionState).not.toHaveBeenCalled();
    expect(logExceptInTest).toHaveBeenCalledWith(
      'code_review_thread_resolution_binding_skipped',
      expect.objectContaining({ reason: 'prior_head_lookup_failed' })
    );
  });

  it('leaves thread state untouched for a manual GitLab review that publishes', async () => {
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      created_by: testUser.id,
      config: { ...baseAgentConfig, auto_resolve_fixed_threads: true },
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, gitlabIntegration.id, {
          platform: 'gitlab',
          platform_project_id: 456,
          provider_repository_id: '1:' + REPO,
          pr_url: `https://gitlab.example.com/${REPO}/-/merge_requests/123`,
          head_sha: '2'.repeat(40),
          manual_config: {
            agentConfig: { ...baseAgentConfig, auto_resolve_fixed_threads: true },
            instructions: null,
            outputMode: 'provider',
          },
        })
      )
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'gitlab',
    });

    expect(payload.threadResolution).toBeUndefined();
    expect(mockFindPreviousCompletedReview).not.toHaveBeenCalled();
    expect(mockReadGitHubThreadResolutionState).not.toHaveBeenCalled();
  });

  it('leaves provider thread state untouched for a Kilo-only manual review', async () => {
    mockFindPreviousCompletedReview.mockResolvedValue({
      head_sha: '1'.repeat(40),
      session_id: null,
    });
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'github',
      created_by: testUser.id,
      config: { ...baseAgentConfig, auto_resolve_fixed_threads: true },
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, integration.id, {
          provider_repository_id: '12345',
          head_sha: '2'.repeat(40),
          manual_config: {
            agentConfig: { ...baseAgentConfig, auto_resolve_fixed_threads: true },
            instructions: null,
            outputMode: 'kilo',
          },
        })
      )
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(payload.threadResolution).toBeUndefined();
    expect(mockFindPreviousCompletedReview).not.toHaveBeenCalled();
    expect(mockReadGitHubThreadResolutionState).not.toHaveBeenCalled();
    expect(mockSelectGitHubCandidates).not.toHaveBeenCalled();
    expect(mockGenerateGitHubInstallationToken).not.toHaveBeenCalled();
  });

  it('prepares an organization review with the organization integration', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, organizationIntegration.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
        })
      )
      .returning();

    const payload = await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'org', id: testOrganizationId, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(payload.owner).toEqual({ type: 'org', id: testOrganizationId, userId: testUser.id });
    expect(mockGenerateGitHubInstallationToken).toHaveBeenCalledWith(
      organizationIntegration.platform_installation_id,
      'standard',
      organizationIntegration.id
    );
    expect(payload.sessionInput).toMatchObject({
      githubToken: 'github-token',
      platform: 'github',
    });
  });

  it('prepares a personal review with the personal integration', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, integration.id))
      .returning();

    await prepareReviewPayload({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { config: baseAgentConfig },
      platform: 'github',
    });

    expect(mockGenerateGitHubInstallationToken).toHaveBeenCalledWith(
      integration.platform_installation_id,
      'standard',
      integration.id
    );
  });

  it('rejects a review whose integration belongs to another user', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, otherUserIntegration.id))
      .returning();

    await expect(
      prepareReviewPayload({
        reviewId: review.id,
        owner: { type: 'user', id: testUser.id, userId: testUser.id },
        agentConfig: { config: baseAgentConfig },
        platform: 'github',
      })
    ).rejects.toThrow(`Provider Code Reviewer job ${review.id} integration is unavailable`);

    expect(mockGenerateGitHubInstallationToken).not.toHaveBeenCalled();
    expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
  });

  it('rejects an organization review whose integration belongs to another organization', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        defineReview(testUser.id, otherOrganizationIntegration.id, {
          owned_by_user_id: null,
          owned_by_organization_id: testOrganizationId,
        })
      )
      .returning();

    await expect(
      prepareReviewPayload({
        reviewId: review.id,
        owner: { type: 'org', id: testOrganizationId, userId: testUser.id },
        agentConfig: { config: baseAgentConfig },
        platform: 'github',
      })
    ).rejects.toThrow(`Provider Code Reviewer job ${review.id} integration is unavailable`);

    expect(mockGenerateGitHubInstallationToken).not.toHaveBeenCalled();
    expect(mockFindKiloReviewComment).not.toHaveBeenCalled();
  });

  it('rejects a personal review whose integration is organization owned', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(defineReview(testUser.id, organizationIntegration.id))
      .returning();

    await expect(
      prepareReviewPayload({
        reviewId: review.id,
        owner: { type: 'user', id: testUser.id, userId: testUser.id },
        agentConfig: { config: baseAgentConfig },
        platform: 'github',
      })
    ).rejects.toThrow('integration is unavailable');

    expect(mockGenerateGitHubInstallationToken).not.toHaveBeenCalled();
  });
});
