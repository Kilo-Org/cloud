const mockCreateVerifiedGitLabWebhookReview = jest.fn();
const mockGetBotUserId = jest.fn();
const mockGetAgentConfigForOwner = jest.fn();
const mockCreateCodeReview = jest.fn();
const mockCancelActiveCodeReviewsById = jest.fn();
const mockCancelSupersededReviewsForPR = jest.fn();
const mockFindExistingReview = jest.fn();
const mockFindActiveProviderPublishingReview = jest.fn();
const mockFindActiveReviewsForPR = jest.fn();
const mockUpdateReviewHeadShaAndCheckRun = jest.fn();
const mockTryDispatchPendingReviews = jest.fn();
const mockCancelReview = jest.fn();
const mockAddReactionToMR = jest.fn();
const mockSetCommitStatus = jest.fn();
const mockIsMergeCommit = jest.fn();
const mockGetIntegrationById = jest.fn();
const mockGetOrCreateProjectAccessToken = jest.fn();
const mockGetValidGitLabProjectAccessToken = jest.fn();
const mockGetValidGitLabToken = jest.fn();
const mockFetchGitLabMergeRequest = jest.fn();
const mockLogBranchExclusionSkip = jest.fn();
const mockResolveGitLabCommitStatusRef = jest.fn();
const mockReadAutomatedReviewAdmission = jest.fn();
const mockLogAutomatedReviewAdmissionSkipped = jest.fn();
const mockRetryFailedCodeReview = jest.fn();
const mockCaptureException = jest.fn();
const afterTasks: Array<Promise<void>> = [];
const mockRunAfterResponse = jest.fn(
  (work: () => Promise<void>, onFailure?: (error: unknown) => void) => {
    afterTasks.push(onFailure ? work().catch(onFailure) : work());
    return Promise.resolve();
  }
);

jest.mock('@/lib/after-response', () => ({
  runAfterResponse: (work: () => Promise<void>, onFailure?: (error: unknown) => void) =>
    mockRunAfterResponse(work, onFailure),
}));

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual('@sentry/nextjs'),
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

jest.mock('@/lib/code-reviews/retry-review', () => ({
  retryFailedCodeReview: (...args: unknown[]) => mockRetryFailedCodeReview(...args),
  isPullRequestClosedCancellation: (review: { status?: string; terminal_reason?: string | null }) =>
    review.status === 'cancelled' && review.terminal_reason === 'pull_request_closed',
}));

jest.mock('@/lib/code-reviews/core/branch-exclusion-log', () => ({
  logBranchExclusionSkip: (...args: unknown[]) => mockLogBranchExclusionSkip(...args),
}));

jest.mock('@/lib/code-reviews/core/organization-admission', () => ({
  readAutomatedReviewAdmission: (...args: unknown[]) => mockReadAutomatedReviewAdmission(...args),
  logAutomatedReviewAdmissionSkipped: (...args: unknown[]) =>
    mockLogAutomatedReviewAdmissionSkipped(...args),
}));

jest.mock('@/lib/bot-users/bot-user-service', () => ({
  getBotUserId: (...args: unknown[]) => mockGetBotUserId(...args),
}));

jest.mock('@/lib/agent-config/db/agent-configs', () => ({
  getGitLabReviewProjectConfig: (...args: unknown[]) => mockGetAgentConfigForOwner(...args),
}));

jest.mock('@/lib/code-reviews/db/code-reviews', () => ({
  cancelActiveCodeReviewsById: (...args: unknown[]) => mockCancelActiveCodeReviewsById(...args),
  createCodeReview: (...args: unknown[]) => mockCreateCodeReview(...args),
  createVerifiedGitLabWebhookReview: (...args: unknown[]) =>
    mockCreateVerifiedGitLabWebhookReview(...args),
  cancelSupersededReviewsForPR: (...args: unknown[]) => mockCancelSupersededReviewsForPR(...args),
  findExistingReview: (...args: unknown[]) => mockFindExistingReview(...args),
  findActiveProviderPublishingReview: (...args: unknown[]) =>
    mockFindActiveProviderPublishingReview(...args),
  findActiveReviewsForPR: (...args: unknown[]) => mockFindActiveReviewsForPR(...args),
  updateReviewHeadShaAndCheckRun: (...args: unknown[]) =>
    mockUpdateReviewHeadShaAndCheckRun(...args),
}));

jest.mock('@/lib/code-reviews/dispatch/dispatch-pending-reviews', () => ({
  tryDispatchPendingReviews: (...args: unknown[]) => mockTryDispatchPendingReviews(...args),
}));

jest.mock('@/lib/code-reviews/client/code-review-worker-client', () => ({
  codeReviewWorkerClient: {
    cancelReview: (...args: unknown[]) => mockCancelReview(...args),
  },
}));

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  addReactionToMR: (...args: unknown[]) => mockAddReactionToMR(...args),
  fetchGitLabMergeRequest: (...args: unknown[]) => mockFetchGitLabMergeRequest(...args),
  isMergeCommit: (...args: unknown[]) => mockIsMergeCommit(...args),
  setCommitStatus: (...args: unknown[]) => mockSetCommitStatus(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/commit-status-ref', () => ({
  resolveGitLabCommitStatusRef: (...args: unknown[]) => mockResolveGitLabCommitStatusRef(...args),
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationById: (...args: unknown[]) => mockGetIntegrationById(...args),
}));

jest.mock('@/lib/integrations/gitlab-service', () => ({
  getOrCreateProjectAccessToken: (...args: unknown[]) => mockGetOrCreateProjectAccessToken(...args),
  getValidGitLabProjectAccessToken: (...args: unknown[]) =>
    mockGetValidGitLabProjectAccessToken(...args),
  getValidGitLabToken: (...args: unknown[]) => mockGetValidGitLabToken(...args),
}));

import {
  handleMergeRequestCodeReview,
  shouldSkipUpdateForMergeCommit,
} from '@/lib/integrations/platforms/gitlab/webhook-handlers/merge-request-handler';
import type { MergeRequestPayload } from '@/lib/integrations/platforms/gitlab/webhook-schemas';
import type * as CodeReviews from '@/lib/code-reviews/db/code-reviews';
import {
  cloud_agent_code_reviews,
  platform_integrations,
  type PlatformIntegration,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import type { GitLabWebhookIntegration } from '@/lib/integrations/db/platform-integrations';

const HEAD_SHA = 'abc1230000000000000000000000000000000000';

function mergeRequestPayload(overrides: Partial<MergeRequestPayload> = {}): MergeRequestPayload {
  return {
    object_kind: 'merge_request',
    user: { id: 1, username: 'alice', name: 'Alice' },
    project: {
      id: 123,
      path_with_namespace: 'acme/widgets',
      web_url: 'https://gitlab.com/acme/widgets',
      default_branch: 'main',
      namespace: 'acme',
      path: 'widgets',
      name: 'widgets',
      description: null,
      avatar_url: null,
      git_ssh_url: 'git@gitlab.com:acme/widgets.git',
      git_http_url: 'https://gitlab.com/acme/widgets.git',
      visibility_level: 20,
      homepage: 'https://gitlab.com/acme/widgets',
      url: 'git@gitlab.com:acme/widgets.git',
      ssh_url: 'git@gitlab.com:acme/widgets.git',
      http_url: 'https://gitlab.com/acme/widgets.git',
    },
    object_attributes: {
      id: 456,
      iid: 42,
      title: 'Add widgets',
      action: 'update',
      url: 'https://gitlab.com/acme/widgets/-/merge_requests/42',
      source_branch: 'feature/widgets',
      target_branch: 'main',
      source_project_id: 123,
      target_project_id: 123,
      state: 'opened',
      draft: false,
      work_in_progress: false,
      last_commit: { id: HEAD_SHA, message: 'Add widgets' },
    },
    ...overrides,
  } as MergeRequestPayload;
}

function platformIntegration(
  overrides: Partial<GitLabWebhookIntegration> = {}
): GitLabWebhookIntegration {
  return {
    id: '8b2ff443-8396-4b07-99ae-7015789da7dd',
    owned_by_organization_id: 'f2aa36d7-9c1b-4db9-ae4a-a4492618796d',
    owned_by_user_id: null,
    kilo_requester_user_id: null,
    integration_status: 'active',
    suspended_at: null,
    webhook_secret: 'test-webhook-secret',
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  afterTasks.length = 0;
  mockGetBotUserId.mockResolvedValue(null);
  mockGetAgentConfigForOwner.mockResolvedValue(null);
  mockCancelActiveCodeReviewsById.mockResolvedValue([]);
  mockCreateCodeReview.mockResolvedValue('review-1');
  mockCreateVerifiedGitLabWebhookReview.mockResolvedValue({ reviewId: 'review-1', cancelled: [] });
  mockCancelSupersededReviewsForPR.mockResolvedValue([]);
  mockFindExistingReview.mockResolvedValue(null);
  mockFindActiveProviderPublishingReview.mockResolvedValue(null);
  mockFindActiveReviewsForPR.mockResolvedValue([]);
  mockUpdateReviewHeadShaAndCheckRun.mockResolvedValue(true);
  mockResolveGitLabCommitStatusRef.mockImplementation(
    async ({ fallbackRef }: { fallbackRef: string }) => fallbackRef
  );
  mockTryDispatchPendingReviews.mockResolvedValue({
    dispatched: 0,
    notDispatched: 1,
    activeCount: 0,
  });
  mockCancelReview.mockResolvedValue({ success: true, reviewId: 'old-review' });
  mockAddReactionToMR.mockResolvedValue(undefined);
  mockSetCommitStatus.mockResolvedValue(undefined);
  mockIsMergeCommit.mockResolvedValue(false);
  mockGetIntegrationById.mockResolvedValue({
    id: '8b2ff443-8396-4b07-99ae-7015789da7dd',
    metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
  });
  mockGetOrCreateProjectAccessToken.mockResolvedValue('prat-token');
  mockGetValidGitLabProjectAccessToken.mockResolvedValue('prat-token');
  mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
  mockReadAutomatedReviewAdmission.mockResolvedValue('admitted');
});

describe('project-bound GitLab webhook reviews', () => {
  const instanceUrl = 'https://gitlab.example.com/gitlab';
  const row = platformIntegration({ owned_by_user_id: 'user-1', owned_by_organization_id: null });
  const integration: PlatformIntegration = {
    ...row,
    platform: 'gitlab',
    metadata: { gitlab_instance_url: instanceUrl },
    created_by_user_id: null,
    integration_type: 'pat',
    platform_installation_id: null,
    platform_account_id: null,
    platform_account_login: null,
    permissions: null,
    scopes: null,
    repository_access: null,
    repositories: null,
    repositories_synced_at: null,
    auth_invalid_at: null,
    auth_invalid_reason: null,
    platform_requester_account_id: null,
    suspended_by: null,
    github_app_type: null,
    github_installation_id: null,
    github_disconnected_at: null,
    github_connection_role: null,
    github_authorized_by_user_id: null,
    github_authorized_user_id: null,
    github_authorized_at: null,
    installed_at: '2026-01-01T00:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
  const payload = mergeRequestPayload();
  payload.object_attributes = {
    ...payload.object_attributes,
    action: 'update',
    url: `${instanceUrl}/acme/widgets/-/merge_requests/42`,
    source_project_id: 999,
  };
  const provider = {
    iid: 42,
    state: 'opened',
    web_url: payload.object_attributes.url,
    source_project_id: 999,
    target_project_id: 123,
    source_branch: 'feature/widgets',
    target_branch: 'main',
    sha: HEAD_SHA,
  };
  const binding = { projectId: 123, integration, instanceUrl };

  beforeEach(() => {
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
  });

  it('records the verified fork checkout even when the first verified update is a merge commit', async () => {
    mockIsMergeCommit.mockResolvedValue(true);
    mockFetchGitLabMergeRequest.mockResolvedValueOnce(provider);

    const response = await handleMergeRequestCodeReview(payload, row, binding);

    expect(response.status).toBe(202);
    expect(mockCreateVerifiedGitLabWebhookReview).toHaveBeenCalledWith(
      expect.objectContaining({
        providerRepositoryId: `${instanceUrl}/-/projects/123`,
        headRef: 'refs/merge-requests/42/head',
      })
    );
  });

  it('returns 202 without waiting for pending review dispatch', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValueOnce(provider);
    const dispatch = Promise.withResolvers<{
      dispatched: number;
      notDispatched: number;
      activeCount: number;
    }>();
    let dispatchSettled = false;
    void dispatch.promise.then(() => {
      dispatchSettled = true;
    });
    mockTryDispatchPendingReviews.mockReturnValueOnce(dispatch.promise);

    const response = await handleMergeRequestCodeReview(payload, row, binding);

    expect(response.status).toBe(202);
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(1);
    expect(mockRunAfterResponse).toHaveBeenCalledTimes(1);
    expect(afterTasks).toHaveLength(1);
    expect(dispatchSettled).toBe(false);

    dispatch.resolve({ dispatched: 0, notDispatched: 1, activeCount: 0 });
    await Promise.all(afterTasks);
    expect(dispatchSettled).toBe(true);
  });

  it('captures a deferred dispatch failure after returning 202', async () => {
    mockFetchGitLabMergeRequest.mockResolvedValueOnce(provider);
    const dispatchError = new Error('dispatch failed');
    mockTryDispatchPendingReviews.mockRejectedValueOnce(dispatchError);

    const response = await handleMergeRequestCodeReview(payload, row, binding);

    expect(response.status).toBe(202);
    await Promise.all(afterTasks);
    expect(mockCaptureException).toHaveBeenCalledWith(dispatchError, {
      tags: { source: 'merge_request_webhook_dispatch' },
      extra: {
        reviewId: 'review-1',
        project: 'acme/widgets',
        mrIid: 42,
        owner: expect.anything(),
      },
    });
  });

  it.each(['retried', 'already_in_flight'] as const)(
    'withholds the review id on a reopen restart when the stored instance differs (%s)',
    async outcome => {
      mockFindExistingReview.mockResolvedValue({
        id: 'review-1',
        status: 'cancelled',
        terminal_reason: 'pull_request_closed',
        session_id: null,
        gitlab_instance_url: 'https://other.example.com',
      });
      mockRetryFailedCodeReview.mockResolvedValue({ outcome });
      mockFetchGitLabMergeRequest.mockResolvedValue(provider);
      const reopenPayload: MergeRequestPayload = {
        ...payload,
        object_attributes: { ...payload.object_attributes, action: 'reopen' },
      };

      const response = await handleMergeRequestCodeReview(reopenPayload, row, binding);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        message: 'Review restarted for this commit',
      });
    }
  );

  it.each(['retried', 'already_in_flight'] as const)(
    'returns the review id on a reopen restart when the binding instance matches (%s)',
    async outcome => {
      mockFindExistingReview.mockResolvedValue({
        id: 'review-1',
        status: 'cancelled',
        terminal_reason: 'pull_request_closed',
        session_id: null,
        gitlab_instance_url: instanceUrl,
      });
      mockRetryFailedCodeReview.mockResolvedValue({ outcome });
      mockFetchGitLabMergeRequest.mockResolvedValue(provider);
      const reopenPayload: MergeRequestPayload = {
        ...payload,
        object_attributes: { ...payload.object_attributes, action: 'reopen' },
      };

      const response = await handleMergeRequestCodeReview(reopenPayload, row, binding);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        message: 'Review restarted for this commit',
        reviewId: 'review-1',
      });
    }
  );

  async function insertLegacyReview(legacyInstance: string, projectId: number, headSha: string) {
    const user = await insertTestUser();
    const [storedIntegration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'pat',
        integration_status: 'active',
        metadata: { gitlab_instance_url: instanceUrl },
      })
      .returning();
    const [legacyReview] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: user.id,
        platform_integration_id: storedIntegration.id,
        platform: 'gitlab',
        platform_project_id: projectId,
        repo_full_name: 'acme/widgets',
        pr_number: 42,
        pr_url: `${legacyInstance}/acme/widgets/-/merge_requests/42`,
        pr_title: 'Add widgets',
        pr_author: 'alice',
        base_ref: 'main',
        head_ref: 'feature/widgets',
        head_sha: headSha,
        status: 'running',
      })
      .returning({ id: cloud_agent_code_reviews.id });
    return {
      storedIntegration,
      legacyReview,
      webhookIntegration: { ...row, ...storedIntegration },
    };
  }

  function useDatabaseForAdmission(projectBound: boolean, storedIntegration: PlatformIntegration) {
    const reviewDb = jest.requireActual<typeof CodeReviews>('@/lib/code-reviews/db/code-reviews');
    mockCancelSupersededReviewsForPR.mockImplementationOnce(reviewDb.cancelSupersededReviewsForPR);
    mockFindExistingReview.mockImplementationOnce(reviewDb.findExistingReview);
    mockFindActiveProviderPublishingReview.mockImplementationOnce(
      reviewDb.findActiveProviderPublishingReview
    );
    if (projectBound) {
      mockCreateVerifiedGitLabWebhookReview.mockImplementationOnce(
        reviewDb.createVerifiedGitLabWebhookReview
      );
      mockFetchGitLabMergeRequest.mockResolvedValueOnce(provider);
    } else {
      mockCreateCodeReview.mockImplementationOnce(reviewDb.createCodeReview);
      mockGetIntegrationById.mockResolvedValueOnce(storedIntegration);
    }
  }

  it('continues a legacy active review on the merge-commit head and posts its pending check', async () => {
    const reviewsBefore = await db
      .select({ id: cloud_agent_code_reviews.id })
      .from(cloud_agent_code_reviews);
    const { storedIntegration, webhookIntegration } = await insertLegacyReview(
      instanceUrl,
      123,
      'legacy-head'
    );
    const reviewDb = jest.requireActual<typeof CodeReviews>('@/lib/code-reviews/db/code-reviews');
    mockGetIntegrationById.mockResolvedValue(storedIntegration);
    mockIsMergeCommit.mockResolvedValueOnce(true);
    mockFindActiveReviewsForPR.mockImplementationOnce(reviewDb.findActiveReviewsForPR);
    mockUpdateReviewHeadShaAndCheckRun.mockImplementationOnce(
      reviewDb.updateReviewHeadShaAndCheckRun
    );

    const response = await handleMergeRequestCodeReview(payload, webhookIntegration);

    // Recovery-first admits the delivery, so the legacy review continues and the review is
    // queued instead of answered with the skip acknowledgement.
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      message: 'Code review queued',
      reviewId: expect.any(String),
    });
    // The recovered credential admits the delivery, so the review is queued for the merge-commit
    // head instead of being acknowledged as skipped.
    expect(mockCreateCodeReview).toHaveBeenCalledWith(
      expect.objectContaining({ headSha: HEAD_SHA, gitLabInstanceUrl: instanceUrl })
    );
    expect(mockSetCommitStatus).toHaveBeenCalledWith(
      'prat-token',
      123,
      HEAD_SHA,
      'pending',
      expect.objectContaining({ targetUrl: expect.stringContaining('review-1') }),
      instanceUrl
    );

    // The admitted delivery creates a review of its own; remove it so later cases start from the
    // same rows this one did.
    const before = new Set(reviewsBefore.map(row => row.id));
    const after = await db
      .select({ id: cloud_agent_code_reviews.id })
      .from(cloud_agent_code_reviews);
    for (const row of after) {
      if (!before.has(row.id)) {
        await db.delete(cloud_agent_code_reviews).where(eq(cloud_agent_code_reviews.id, row.id));
      }
    }
  });

  it('atomically replaces a matching legacy review at the same SHA on a verified delivery', async () => {
    const { storedIntegration, legacyReview, webhookIntegration } = await insertLegacyReview(
      instanceUrl,
      123,
      HEAD_SHA
    );
    useDatabaseForAdmission(true, storedIntegration);

    const response = await handleMergeRequestCodeReview(payload, webhookIntegration, {
      ...binding,
      integration: storedIntegration,
    });

    expect(response.status).toBe(202);
    const { reviewId } = await response.json();
    const reviews = await db
      .select()
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.platform_integration_id, storedIntegration.id));
    expect(reviews).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: legacyReview.id,
          status: 'cancelled',
          terminal_reason: 'superseded',
          head_sha: HEAD_SHA,
        }),
        expect.objectContaining({
          id: reviewId,
          status: 'pending',
          head_sha: HEAD_SHA,
          gitlab_instance_url: instanceUrl,
          provider_repository_id: `${instanceUrl}/-/projects/123`,
        }),
      ])
    );
  });

  describe.each([true, false])('legacy rows (project-bound delivery: %s)', projectBound => {
    it.each([
      { legacyInstance: instanceUrl, projectId: 123, expectedStatus: 'cancelled' },
      {
        legacyInstance: 'https://previous.gitlab.example.com',
        projectId: 123,
        expectedStatus: 'running',
      },
      { legacyInstance: instanceUrl, projectId: 999, expectedStatus: 'running' },
    ])(
      'admits a newer head and leaves the legacy status $expectedStatus ($legacyInstance, project $projectId)',
      async ({ legacyInstance, projectId, expectedStatus }) => {
        const { storedIntegration, legacyReview, webhookIntegration } = await insertLegacyReview(
          legacyInstance,
          projectId,
          'legacy-head'
        );
        useDatabaseForAdmission(projectBound, storedIntegration);

        const response = await handleMergeRequestCodeReview(
          payload,
          webhookIntegration,
          projectBound ? { ...binding, integration: storedIntegration } : undefined
        );

        expect(response.status).toBe(202);
        const rows = await db
          .select({
            id: cloud_agent_code_reviews.id,
            headSha: cloud_agent_code_reviews.head_sha,
            status: cloud_agent_code_reviews.status,
            instance: cloud_agent_code_reviews.gitlab_instance_url,
          })
          .from(cloud_agent_code_reviews)
          .where(eq(cloud_agent_code_reviews.platform_integration_id, storedIntegration.id));
        expect(rows).toEqual(
          expect.arrayContaining([
            { id: legacyReview.id, headSha: 'legacy-head', status: expectedStatus, instance: null },
            expect.objectContaining({
              headSha: HEAD_SHA,
              status: 'pending',
              instance: instanceUrl,
            }),
          ])
        );
      }
    );
  });

  it('retires the exact older legacy publisher without creating a review for a verified excluded branch', async () => {
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      projectSelected: true,
      branchExclusions: { excluded_base_branches: ['feature/widgets'] },
    });
    mockFetchGitLabMergeRequest.mockResolvedValueOnce(provider);
    mockCancelSupersededReviewsForPR.mockImplementation(async (scope, excludeSha) =>
      scope.providerRepositoryId === null &&
      scope.gitLabInstanceUrl === instanceUrl &&
      scope.platformProjectId === 123 &&
      scope.platformIntegrationId === row.id &&
      scope.repoFullName === 'acme/widgets' &&
      scope.prNumber === 42 &&
      excludeSha === HEAD_SHA
        ? [
            {
              id: 'legacy-review',
              prevStatus: 'running',
              sessionId: 'legacy-session',
              latestActiveAttemptId: 'legacy-attempt',
              checkRunId: null,
              headSha: 'old-head',
              platform: 'gitlab',
              platformProjectId: 123,
              platformIntegrationId: row.id,
            },
          ]
        : []
    );

    const response = await handleMergeRequestCodeReview(payload, row, binding);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ message: 'Skipped excluded branch' });
    expect(mockCancelReview).toHaveBeenCalledWith(
      'legacy-review',
      'Superseded by new push',
      'legacy-attempt',
      'superseded'
    );
    expect(mockSetCommitStatus).toHaveBeenCalledTimes(1);
    expect(mockSetCommitStatus).toHaveBeenCalledWith(
      'prat-token',
      123,
      'old-head',
      'canceled',
      expect.anything(),
      instanceUrl
    );
    expect(mockCreateVerifiedGitLabWebhookReview).not.toHaveBeenCalled();
    expect(mockCreateCodeReview).not.toHaveBeenCalled();
  });

  it.each([
    { web_url: `${instanceUrl}/acme/other/-/merge_requests/42` },
    { target_project_id: 456 },
    { source_branch: 'different-branch' },
    { sha: 'different-head' },
    { draft: true },
  ])('does not queue a review when GitLab reports a different checkout (%j)', async difference => {
    mockFetchGitLabMergeRequest.mockResolvedValueOnce({ ...provider, ...difference });

    await handleMergeRequestCodeReview(payload, row, binding);

    expect(mockCreateVerifiedGitLabWebhookReview).not.toHaveBeenCalled();
    expect(mockCancelSupersededReviewsForPR).not.toHaveBeenCalled();
  });
});

describe('shouldSkipUpdateForMergeCommit', () => {
  it('returns false for non-update actions without calling the check', async () => {
    const actions: Array<string | undefined> = ['open', 'reopen', 'close', 'merge', undefined];
    for (const action of actions) {
      let called = false;
      const result = await shouldSkipUpdateForMergeCommit({
        action,
        check: async () => {
          called = true;
          return true;
        },
      });

      expect(result).toBe(false);
      expect(called).toBe(false);
    }
  });

  it('returns true when update head is a merge commit', async () => {
    const result = await shouldSkipUpdateForMergeCommit({
      action: 'update',
      check: async () => true,
    });

    expect(result).toBe(true);
  });

  it('returns false when update head is not a merge commit', async () => {
    const result = await shouldSkipUpdateForMergeCommit({
      action: 'update',
      check: async () => false,
    });

    expect(result).toBe(false);
  });

  it('fails open when the check throws (review proceeds)', async () => {
    const result = await shouldSkipUpdateForMergeCommit({
      action: 'update',
      check: async () => {
        throw new Error('GitLab API unreachable');
      },
    });

    expect(result).toBe(false);
  });
});

describe('handleMergeRequestCodeReview', () => {
  it.each([
    [null, 'Skipped merge commit'],
    ['https://other.gitlab.example.com', 'Review already exists for this commit'],
  ] as const)(
    'acknowledges a legacy duplicate without identifiers (%s)',
    async (gitlab_instance_url, expectedMessage) => {
      mockGetBotUserId.mockResolvedValue('bot-user-1');
      mockGetAgentConfigForOwner.mockResolvedValue({
        is_enabled: true,
        projectSelected: true,
      });
      mockFindExistingReview.mockImplementation(async scope =>
        scope.gitLabInstanceUrl === undefined && scope.providerRepositoryId === null
          ? { id: 'historical-review', session_id: 'historical-session', gitlab_instance_url }
          : null
      );

      const response = await handleMergeRequestCodeReview(
        mergeRequestPayload(),
        platformIntegration()
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ message: expectedMessage });
      expect(mockCreateCodeReview).not.toHaveBeenCalled();
    }
  );

  it('skips an access-blocked organization before creating a review', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
    mockReadAutomatedReviewAdmission.mockResolvedValue('access_blocked');
    const integration = platformIntegration();

    const response = await handleMergeRequestCodeReview(mergeRequestPayload(), integration);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      message: 'Organization trial has expired. Code review skipped.',
    });
    expect(mockReadAutomatedReviewAdmission).toHaveBeenCalledWith(
      {
        type: 'org',
        id: integration.owned_by_organization_id,
        userId: 'bot-user-1',
      },
      'gitlab'
    );
    expect(mockLogAutomatedReviewAdmissionSkipped).toHaveBeenCalledWith('gitlab');
    expect(mockCreateCodeReview).not.toHaveBeenCalled();
    expect(mockCreateVerifiedGitLabWebhookReview).not.toHaveBeenCalled();
    expect(mockSetCommitStatus).not.toHaveBeenCalled();
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
  });

  it('admits the review after the organization regains access', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
    mockReadAutomatedReviewAdmission
      .mockResolvedValueOnce('access_blocked')
      .mockResolvedValueOnce('admitted');

    const skipped = await handleMergeRequestCodeReview(
      mergeRequestPayload(),
      platformIntegration()
    );

    expect(skipped.status).toBe(200);
    expect(mockCreateCodeReview).not.toHaveBeenCalled();

    const admitted = await handleMergeRequestCodeReview(
      mergeRequestPayload(),
      platformIntegration()
    );

    expect(admitted.status).toBe(202);
    expect(mockCreateCodeReview).toHaveBeenCalledTimes(1);
  });

  it('does not count an already-reviewed head as an entitlement skip', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
    mockReadAutomatedReviewAdmission.mockResolvedValue('access_blocked');
    mockFindExistingReview.mockResolvedValue({
      id: 'review-1',
      session_id: 'session-1',
      gitlab_instance_url: null,
    });

    const response = await handleMergeRequestCodeReview(
      mergeRequestPayload(),
      platformIntegration()
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      message: 'Review already exists for this commit',
    });
    expect(mockReadAutomatedReviewAdmission).not.toHaveBeenCalled();
    expect(mockLogAutomatedReviewAdmissionSkipped).not.toHaveBeenCalled();
  });

  it('returns a generic failure when the entitlement lookup fails', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
    mockReadAutomatedReviewAdmission.mockResolvedValue('check_failed');

    const response = await handleMergeRequestCodeReview(
      mergeRequestPayload(),
      platformIntegration()
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      message: 'Could not check code review admission',
    });
    expect(mockCreateCodeReview).not.toHaveBeenCalled();
    expect(mockLogAutomatedReviewAdmissionSkipped).not.toHaveBeenCalled();
  });

  it.each(['retried', 'already_in_flight'] as const)(
    'restarts a review cancelled when its merge request closed unmerged, without identifiers for a legacy webhook (%s)',
    async outcome => {
      mockGetBotUserId.mockResolvedValue('bot-user-1');
      mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
      mockReadAutomatedReviewAdmission.mockResolvedValue('admitted');
      mockFindExistingReview.mockResolvedValue({
        id: 'review-1',
        status: 'cancelled',
        terminal_reason: 'pull_request_closed',
        session_id: null,
        gitlab_instance_url: 'https://gitlab.com',
      });
      mockRetryFailedCodeReview.mockResolvedValue({ outcome });
      const payload = mergeRequestPayload();
      payload.object_attributes = { ...payload.object_attributes, action: 'reopen' };

      const response = await handleMergeRequestCodeReview(payload, platformIntegration());

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        message: 'Review restarted for this commit',
      });
      expect(mockRetryFailedCodeReview).toHaveBeenCalledWith({
        review: expect.objectContaining({ id: 'review-1' }),
        owner: expect.anything(),
        retryReason: 'pull_request_reopened',
      });
      expect(mockCreateCodeReview).not.toHaveBeenCalled();
    }
  );

  it('does not restart a closed review for a non-reopen update', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
    mockFindExistingReview.mockResolvedValue({
      id: 'review-1',
      status: 'cancelled',
      terminal_reason: 'pull_request_closed',
      session_id: null,
      gitlab_instance_url: 'https://gitlab.com',
    });

    const response = await handleMergeRequestCodeReview(
      mergeRequestPayload(),
      platformIntegration()
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      message: 'Review already exists for this commit',
    });
    expect(mockRetryFailedCodeReview).not.toHaveBeenCalled();
  });

  it('does not restart a closed review for an access-blocked organization', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
    mockReadAutomatedReviewAdmission.mockResolvedValue('access_blocked');
    mockFindExistingReview.mockResolvedValue({
      id: 'review-1',
      status: 'cancelled',
      terminal_reason: 'pull_request_closed',
      session_id: null,
      gitlab_instance_url: 'https://gitlab.com',
    });
    const payload = mergeRequestPayload();
    payload.object_attributes = { ...payload.object_attributes, action: 'reopen' };

    const response = await handleMergeRequestCodeReview(payload, platformIntegration());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      message: expect.stringContaining('Code review skipped.'),
    });
    expect(mockRetryFailedCodeReview).not.toHaveBeenCalled();
    expect(mockLogAutomatedReviewAdmissionSkipped).toHaveBeenCalledWith('gitlab');
  });

  it('still migrates an in-flight review to a covered merge head for a blocked organization', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
    mockReadAutomatedReviewAdmission.mockResolvedValue('access_blocked');
    mockFindActiveReviewsForPR.mockResolvedValue(['review-1']);
    mockIsMergeCommit.mockResolvedValue(true);

    const response = await handleMergeRequestCodeReview(
      mergeRequestPayload(),
      platformIntegration()
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ message: 'Skipped merge commit' });
    expect(mockUpdateReviewHeadShaAndCheckRun).toHaveBeenCalledTimes(1);
    expect(mockUpdateReviewHeadShaAndCheckRun).toHaveBeenCalledWith(
      'review-1',
      HEAD_SHA,
      null,
      expect.objectContaining({ instanceUrl: 'https://gitlab.example.com' })
    );
    expect(mockCreateCodeReview).not.toHaveBeenCalled();
  });

  it('still cancels a superseded review for a blocked organization', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
    mockReadAutomatedReviewAdmission.mockResolvedValue('access_blocked');
    mockCancelSupersededReviewsForPR.mockResolvedValue([
      {
        id: 'running-review',
        prevStatus: 'running',
        sessionId: 'session-running',
        latestActiveAttemptId: 'running-attempt',
        checkRunId: null,
        headSha: 'old-running-sha',
        headRef: 'feature/widgets',
        prNumber: 42,
        platform: 'gitlab',
        platformProjectId: 123,
        platformIntegrationId: 'integration-1',
      },
    ]);

    const response = await handleMergeRequestCodeReview(
      mergeRequestPayload(),
      platformIntegration()
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      message: 'Organization trial has expired. Code review skipped.',
    });
    expect(mockCancelSupersededReviewsForPR).toHaveBeenCalled();
    expect(mockCancelReview).toHaveBeenCalledWith(
      'running-review',
      'Superseded by new push',
      'running-attempt',
      'superseded'
    );
    expect(mockSetCommitStatus).toHaveBeenCalledWith(
      'prat-token',
      123,
      'old-running-sha',
      'canceled',
      expect.objectContaining({ description: 'Superseded by new push' }),
      'https://gitlab.example.com'
    );
    expect(mockSetCommitStatus).not.toHaveBeenCalledWith(
      'prat-token',
      123,
      HEAD_SHA,
      'pending',
      expect.anything(),
      expect.anything()
    );
    expect(mockCreateCodeReview).not.toHaveBeenCalled();
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
  });

  it('cancels each superseded commit on the pipeline its own commit ran on', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
    // The pipeline ref changed across the push: one superseded commit ran on the
    // merge request pipeline, another on the source branch, and one names none.
    mockResolveGitLabCommitStatusRef.mockImplementation(
      async ({ sha, fallbackRef }: { sha: string; fallbackRef: string }) => {
        if (sha === 'old-pending-sha') return 'refs/merge-requests/42/head';
        if (sha === 'old-running-sha') return undefined;
        return fallbackRef;
      }
    );
    mockCancelSupersededReviewsForPR.mockResolvedValue([
      {
        id: 'pending-review',
        prevStatus: 'pending',
        sessionId: null,
        latestActiveAttemptId: 'pending-attempt',
        checkRunId: null,
        headSha: 'old-pending-sha',
        headRef: 'feature/widgets',
        prNumber: 42,
        platform: 'gitlab',
        platformProjectId: 123,
        platformIntegrationId: 'integration-1',
      },
      {
        id: 'queued-review',
        prevStatus: 'queued',
        sessionId: 'session-queued',
        latestActiveAttemptId: 'queued-attempt',
        checkRunId: null,
        headSha: 'old-queued-sha',
        headRef: 'feature/widgets',
        prNumber: 42,
        platform: 'gitlab',
        platformProjectId: 123,
        platformIntegrationId: 'integration-1',
      },
      {
        id: 'running-review',
        prevStatus: 'running',
        sessionId: 'session-running',
        latestActiveAttemptId: 'running-attempt',
        checkRunId: null,
        headSha: 'old-running-sha',
        headRef: 'feature/widgets',
        prNumber: 42,
        platform: 'gitlab',
        platformProjectId: 123,
        platformIntegrationId: 'integration-1',
      },
    ]);

    const response = await handleMergeRequestCodeReview(
      mergeRequestPayload(),
      platformIntegration()
    );

    expect(response.status).toBe(202);
    expect(mockCancelSupersededReviewsForPR).toHaveBeenCalledWith(
      {
        owner: {
          type: 'org',
          id: 'f2aa36d7-9c1b-4db9-ae4a-a4492618796d',
          userId: 'bot-user-1',
        },
        platform: 'gitlab',
        platformIntegrationId: '8b2ff443-8396-4b07-99ae-7015789da7dd',
        providerRepositoryId: null,
        gitLabInstanceUrl: 'https://gitlab.example.com',
        prNumber: 42,
        repoFullName: 'acme/widgets',
      },
      HEAD_SHA,
      {
        platformIntegrationId: '8b2ff443-8396-4b07-99ae-7015789da7dd',
        platformProjectId: 123,
        prUrl: 'https://gitlab.example.com/acme/widgets/-/merge_requests/42',
      }
    );
    expect(mockCancelReview).toHaveBeenCalledTimes(2);
    expect(mockCancelReview).toHaveBeenNthCalledWith(
      1,
      'queued-review',
      'Superseded by new push',
      'queued-attempt',
      'superseded'
    );
    expect(mockCancelReview).toHaveBeenNthCalledWith(
      2,
      'running-review',
      'Superseded by new push',
      'running-attempt',
      'superseded'
    );
    expect(mockSetCommitStatus).toHaveBeenCalledWith(
      'prat-token',
      123,
      'old-pending-sha',
      'canceled',
      { description: 'Superseded by new push', ref: 'refs/merge-requests/42/head' },
      'https://gitlab.example.com'
    );
    expect(mockSetCommitStatus).toHaveBeenCalledWith(
      'prat-token',
      123,
      'old-queued-sha',
      'canceled',
      { description: 'Superseded by new push', ref: 'feature/widgets' },
      'https://gitlab.example.com'
    );
    expect(mockSetCommitStatus).toHaveBeenCalledWith(
      'prat-token',
      123,
      'old-running-sha',
      'canceled',
      { description: 'Superseded by new push' },
      'https://gitlab.example.com'
    );
    expect(mockResolveGitLabCommitStatusRef).toHaveBeenCalledWith(
      expect.objectContaining({ sha: 'old-pending-sha' })
    );
    expect(mockResolveGitLabCommitStatusRef).toHaveBeenCalledWith(
      expect.objectContaining({ sha: 'old-queued-sha' })
    );
    expect(mockResolveGitLabCommitStatusRef).toHaveBeenCalledWith(
      expect.objectContaining({ sha: 'old-running-sha' })
    );
    expect(mockSetCommitStatus).toHaveBeenCalledWith(
      'prat-token',
      123,
      HEAD_SHA,
      'pending',
      expect.objectContaining({ ref: 'feature/widgets' }),
      'https://gitlab.example.com'
    );
    expect(mockCreateCodeReview).toHaveBeenCalledWith(
      expect.objectContaining({
        platform: 'gitlab',
        platformIntegrationId: '8b2ff443-8396-4b07-99ae-7015789da7dd',
        repoFullName: 'acme/widgets',
        platformProjectId: 123,
        providerRepositoryId: undefined,
        // The review keeps the source branch; only the session checks out the
        // merge-request ref.
        headRef: 'feature/widgets',
        triggerSource: 'webhook',
      })
    );
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(1);
  });

  it('skips supersession cancel on merge-commit update events', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
    mockFindActiveReviewsForPR.mockResolvedValue(['review-1']);
    mockIsMergeCommit.mockResolvedValue(true);

    const response = await handleMergeRequestCodeReview(
      mergeRequestPayload(),
      platformIntegration()
    );

    expect(response.status).toBe(200);
    expect(mockCancelSupersededReviewsForPR).not.toHaveBeenCalled();
    expect(mockCancelReview).not.toHaveBeenCalled();
    expect(mockCreateCodeReview).not.toHaveBeenCalled();
  });

  it('migrates one active review before cancelling duplicate reviews for the merge commit', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
    mockFindActiveReviewsForPR.mockResolvedValue(['review-1', 'review-2']);
    mockCancelActiveCodeReviewsById.mockResolvedValue([
      {
        id: 'review-2',
        prevStatus: 'queued',
        sessionId: 'session-review-2',
        latestActiveAttemptId: 'attempt-review-2',
        checkRunId: null,
        headSha: 'old-duplicate-sha',
        headRef: 'feature/widgets',
        prNumber: 42,
        platform: 'gitlab',
        platformProjectId: 123,
        platformIntegrationId: '8b2ff443-8396-4b07-99ae-7015789da7dd',
      },
    ]);
    mockIsMergeCommit.mockResolvedValue(true);

    const response = await handleMergeRequestCodeReview(
      mergeRequestPayload(),
      platformIntegration()
    );

    expect(response.status).toBe(200);
    expect(mockCancelActiveCodeReviewsById).toHaveBeenCalledWith(
      ['review-2'],
      'Superseded by duplicate merge-commit continuation'
    );
    expect(mockCancelReview).toHaveBeenCalledWith(
      'review-2',
      'Superseded by duplicate merge-commit continuation',
      'attempt-review-2',
      'superseded'
    );
    expect(mockUpdateReviewHeadShaAndCheckRun).toHaveBeenCalledTimes(1);
    expect(mockUpdateReviewHeadShaAndCheckRun).toHaveBeenCalledWith(
      'review-1',
      HEAD_SHA,
      null,
      expect.objectContaining({ instanceUrl: 'https://gitlab.example.com' })
    );
    expect(mockSetCommitStatus).toHaveBeenCalledTimes(2);
    expect(mockSetCommitStatus).toHaveBeenNthCalledWith(
      1,
      'prat-token',
      123,
      'old-duplicate-sha',
      'canceled',
      { description: 'Superseded by duplicate merge-commit continuation', ref: 'feature/widgets' },
      'https://gitlab.example.com'
    );
    expect(mockSetCommitStatus).toHaveBeenNthCalledWith(
      2,
      'prat-token',
      123,
      HEAD_SHA,
      'pending',
      {
        targetUrl: 'http://localhost:3000/code-reviews/review-1',
        description: 'Kilo Code Review continuing from previous commit',
        ref: 'feature/widgets',
      },
      'https://gitlab.example.com'
    );
    expect(mockCancelSupersededReviewsForPR).not.toHaveBeenCalled();
    expect(mockCreateCodeReview).not.toHaveBeenCalled();
  });

  it('does not cancel duplicate merge-continuation reviews when survivor migration fails', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
    mockFindActiveReviewsForPR.mockResolvedValue(['review-1', 'review-2']);
    mockUpdateReviewHeadShaAndCheckRun.mockRejectedValue(new Error('unique conflict'));
    mockIsMergeCommit.mockResolvedValue(true);

    const response = await handleMergeRequestCodeReview(
      mergeRequestPayload(),
      platformIntegration()
    );

    expect(response.status).toBe(200);
    expect(mockUpdateReviewHeadShaAndCheckRun).toHaveBeenCalledWith(
      'review-1',
      HEAD_SHA,
      null,
      expect.objectContaining({ instanceUrl: 'https://gitlab.example.com' })
    );
    expect(mockCancelActiveCodeReviewsById).not.toHaveBeenCalled();
    expect(mockCancelReview).not.toHaveBeenCalled();
    expect(mockSetCommitStatus).not.toHaveBeenCalled();
    expect(mockCancelSupersededReviewsForPR).not.toHaveBeenCalled();
    expect(mockCreateCodeReview).not.toHaveBeenCalled();
  });

  it('does not supersede or create reviews when the project is no longer selected', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: false });

    const response = await handleMergeRequestCodeReview(
      mergeRequestPayload(),
      platformIntegration()
    );

    expect(response.status).toBe(200);
    expect(mockCreateCodeReview).not.toHaveBeenCalled();
    expect(mockCancelSupersededReviewsForPR).not.toHaveBeenCalled();
  });

  it('skips an excluded source branch after cancelling a superseded review', async () => {
    const integrationId = 'integration-1';
    mockGetIntegrationById.mockResolvedValue({
      id: integrationId,
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      projectSelected: true,
      branchExclusions: {
        excluded_base_branches: ['feature/widgets'],
      },
    });
    mockCancelSupersededReviewsForPR.mockResolvedValue([
      {
        id: 'running-review',
        prevStatus: 'running',
        sessionId: 'session-running',
        latestActiveAttemptId: 'running-attempt',
        checkRunId: null,
        headSha: 'old-sha',
        headRef: 'feature/widgets',
        prNumber: 42,
        platform: 'gitlab',
        platformProjectId: 123,
        platformIntegrationId: integrationId,
      },
    ]);

    const response = await handleMergeRequestCodeReview(
      mergeRequestPayload(),
      platformIntegration({ id: integrationId })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: 'Skipped excluded branch' });
    expect(mockCancelSupersededReviewsForPR).toHaveBeenCalled();
    expect(mockCancelReview).toHaveBeenCalledWith(
      'running-review',
      'Superseded by new push',
      'running-attempt',
      'superseded'
    );
    // The cleanup guard is reached: the delivered integration is read and the old SHA's status is
    // written as canceled, with no fresh pending status on the excluded head.
    expect(mockGetIntegrationById).toHaveBeenCalledWith(integrationId);
    expect(mockSetCommitStatus).toHaveBeenCalledTimes(1);
    expect(mockSetCommitStatus).toHaveBeenCalledWith(
      'prat-token',
      123,
      'old-sha',
      'canceled',
      { description: 'Superseded by new push', ref: 'feature/widgets' },
      'https://gitlab.example.com'
    );
    expect(mockSetCommitStatus).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      'pending',
      expect.anything(),
      expect.anything()
    );
    expect(mockLogBranchExclusionSkip).toHaveBeenCalledTimes(1);
    expect(mockFindExistingReview).not.toHaveBeenCalled();
    expect(mockCreateCodeReview).not.toHaveBeenCalled();
  });

  it('bypasses the merge-commit migration for an excluded source branch', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      projectSelected: true,
      branchExclusions: {
        repository_excluded_base_branches: [
          { repository_id: 123, repo_full_name: 'o/widgets', branches: ['feature/widgets'] },
        ],
      },
    });
    mockFindActiveReviewsForPR.mockResolvedValue(['review-1']);
    mockIsMergeCommit.mockResolvedValue(true);

    const response = await handleMergeRequestCodeReview(
      mergeRequestPayload(),
      platformIntegration()
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: 'Skipped excluded branch' });
    // The optimization never runs: no merge probe, no migration, no fresh pending status.
    expect(mockIsMergeCommit).not.toHaveBeenCalled();
    expect(mockUpdateReviewHeadShaAndCheckRun).not.toHaveBeenCalled();
    expect(mockSetCommitStatus).not.toHaveBeenCalled();
    expect(mockCreateCodeReview).not.toHaveBeenCalled();
  });

  it('rejects a legacy webhook whose merge request URL is not HTTP(S) before side effects', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
    const payload = mergeRequestPayload();
    payload.object_attributes = {
      ...payload.object_attributes,
      url: 'javascript:alert(1)',
    };

    const response = await handleMergeRequestCodeReview(payload, platformIntegration());

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ message: 'Invalid merge request URL' });
    expect(mockCancelSupersededReviewsForPR).not.toHaveBeenCalled();
    expect(mockCreateCodeReview).not.toHaveBeenCalled();
    expect(mockSetCommitStatus).not.toHaveBeenCalled();
  });

  it('rejects a legacy webhook whose head SHA is not a commit SHA before side effects', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
    const payload = mergeRequestPayload();
    payload.object_attributes = {
      ...payload.object_attributes,
      last_commit: { id: 'not-a-valid-sha', message: 'Add widgets' },
    };

    const response = await handleMergeRequestCodeReview(payload, platformIntegration());

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ message: 'Invalid head commit SHA' });
    expect(mockCancelSupersededReviewsForPR).not.toHaveBeenCalled();
    expect(mockCreateCodeReview).not.toHaveBeenCalled();
    expect(mockSetCommitStatus).not.toHaveBeenCalled();
  });

  it('creates a review when only the target branch is listed', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      projectSelected: true,
      branchExclusions: {
        excluded_base_branches: ['main'],
      },
    });

    const response = await handleMergeRequestCodeReview(
      mergeRequestPayload(),
      platformIntegration()
    );

    expect(response.status).toBe(202);
    expect(mockCreateCodeReview).toHaveBeenCalledWith(
      expect.objectContaining({ repoFullName: 'acme/widgets', platformProjectId: 123 })
    );
  });

  it('targets the merge request pipeline ref that already exists for the head commit', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, projectSelected: true });
    mockResolveGitLabCommitStatusRef.mockResolvedValueOnce('refs/merge-requests/42/head');

    const response = await handleMergeRequestCodeReview(
      mergeRequestPayload(),
      platformIntegration()
    );

    expect(response.status).toBe(202);
    expect(mockResolveGitLabCommitStatusRef).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 123,
        mergeRequestIid: 42,
        sha: HEAD_SHA,
        fallbackRef: 'feature/widgets',
      })
    );
    expect(mockSetCommitStatus).toHaveBeenCalledWith(
      'prat-token',
      123,
      HEAD_SHA,
      'pending',
      expect.objectContaining({ ref: 'refs/merge-requests/42/head' }),
      'https://gitlab.example.com'
    );
  });
});
