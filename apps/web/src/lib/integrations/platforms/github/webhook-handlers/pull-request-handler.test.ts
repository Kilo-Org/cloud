const mockGetBotUserId = jest.fn();
const mockGetAgentConfigForOwner = jest.fn();
const mockCreateCheckRun = jest.fn();
const mockUpdateCheckRun = jest.fn();
const mockUpdateCheckRunId = jest.fn();
const mockCreateCodeReviewIfAbsent = jest.fn();
const mockCancelSupersededReviewsForPR = jest.fn();
const mockFindExistingReview = jest.fn();
const mockFindActiveReviewsForPR = jest.fn();
const mockUpdateReviewHeadShaAndCheckRun = jest.fn();
const mockTryDispatchPendingReviews = jest.fn();
const mockCancelReview = jest.fn();
const mockAddReactionToPR = jest.fn();
const mockCreateGitHubInstallationClientScope = jest.fn(() => ({ get: jest.fn() }));
const mockResolveMergeHeadContent = jest.fn();
const mockFindReviewCoveringHeads = jest.fn();
const mockGetCheckRunConclusion = jest.fn();
const mockFindLatestCheckRunId = jest.fn();
const mockGetPRHeadCommit = jest.fn();
const mockLogBranchExclusionSkip = jest.fn();
const mockReadAutomatedReviewEntitlement = jest.fn();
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

jest.mock('@/lib/code-reviews/core/branch-exclusion-log', () => ({
  logBranchExclusionSkip: (...args: unknown[]) => mockLogBranchExclusionSkip(...args),
}));

jest.mock('@/lib/code-reviews/retry-review', () => ({
  retryFailedCodeReview: (...args: unknown[]) => mockRetryFailedCodeReview(...args),
  isPullRequestClosedCancellation: (review: { status?: string; terminal_reason?: string | null }) =>
    review.status === 'cancelled' && review.terminal_reason === 'pull_request_closed',
}));

jest.mock('@/lib/bot-users/bot-user-service', () => ({
  getBotUserId: (organizationId: string, botType: string) =>
    mockGetBotUserId(organizationId, botType),
}));

jest.mock('@/lib/agent-config/db/agent-configs', () => ({
  getAgentConfigForOwner: (owner: unknown, agentType: string, platform: string) =>
    mockGetAgentConfigForOwner(owner, agentType, platform),
}));

jest.mock('@/lib/code-reviews/core/organization-admission', () => ({
  readAutomatedReviewEntitlement: (...args: unknown[]) =>
    mockReadAutomatedReviewEntitlement(...args),
  logAutomatedReviewAdmissionSkipped: (...args: unknown[]) =>
    mockLogAutomatedReviewAdmissionSkipped(...args),
}));

jest.mock('@/lib/code-reviews/db/code-reviews', () => {
  class CodeReviewActivePublisherConflictError extends Error {}
  return {
    CodeReviewActivePublisherConflictError,
    createCodeReviewIfAbsent: (...args: unknown[]) => mockCreateCodeReviewIfAbsent(...args),
    cancelSupersededReviewsForPR: (...args: unknown[]) => mockCancelSupersededReviewsForPR(...args),
    findExistingReview: (...args: unknown[]) => mockFindExistingReview(...args),
    findActiveReviewsForPR: (...args: unknown[]) => mockFindActiveReviewsForPR(...args),
    findReviewCoveringHeads: (...args: unknown[]) => mockFindReviewCoveringHeads(...args),
    findSameHeadReviewForWebhook: jest.fn(),
    settleCancelledReviews: jest.fn(),
    supersedeActivePublisherAndCreateReview: jest.fn(),
    updateReviewHeadShaAndCheckRun: (...args: unknown[]) =>
      mockUpdateReviewHeadShaAndCheckRun(...args),
    updateCheckRunId: (...args: unknown[]) => mockUpdateCheckRunId(...args),
  };
});

jest.mock('@/lib/code-reviews/dispatch/dispatch-pending-reviews', () => ({
  tryDispatchPendingReviews: (...args: unknown[]) => mockTryDispatchPendingReviews(...args),
}));

jest.mock('@/lib/code-reviews/client/code-review-worker-client', () => ({
  codeReviewWorkerClient: {
    cancelReview: (...args: unknown[]) => mockCancelReview(...args),
  },
}));

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  addReactionToPR: (...args: unknown[]) => mockAddReactionToPR(...args),
  createCheckRun: (...args: unknown[]) => mockCreateCheckRun(...args),
  createGitHubInstallationClientScope: () => mockCreateGitHubInstallationClientScope(),
  findLatestCheckRunId: (...args: unknown[]) => mockFindLatestCheckRunId(...args),
  getCheckRunConclusion: (...args: unknown[]) => mockGetCheckRunConclusion(...args),
  getPRHeadCommit: (...args: unknown[]) => mockGetPRHeadCommit(...args),
  resolveMergeHeadContent: (...args: unknown[]) => mockResolveMergeHeadContent(...args),
  updateCheckRun: (...args: unknown[]) => mockUpdateCheckRun(...args),
}));

import {
  getGitHubPullRequestCheckoutRef,
  isGitHubForkPullRequest,
  resolvePullRequestCheckoutRef,
} from '@/lib/integrations/platforms/github/webhook-handlers/pull-request-checkout-ref';
import { handlePullRequest } from '@/lib/integrations/platforms/github/webhook-handlers/pull-request-handler';
import type { PullRequestPayload } from '@/lib/integrations/platforms/github/webhook-schemas';
import type { PlatformIntegration } from '@kilocode/db/schema';

function pullRequestPayload(overrides: Partial<PullRequestPayload> = {}): PullRequestPayload {
  return {
    action: 'synchronize',
    installation: { id: 98765 },
    repository: {
      id: 123,
      name: 'widgets',
      full_name: 'acme/widgets',
      owner: { login: 'acme' },
    },
    pull_request: {
      number: 42,
      title: 'Add widgets',
      state: 'open',
      draft: false,
      html_url: 'https://github.com/acme/widgets/pull/42',
      user: { id: 111, login: 'alice', avatar_url: 'https://example.com/a.png', type: 'User' },
      head: { sha: 'abc123', ref: 'feature/widgets', repo: { full_name: 'acme/widgets' } },
      base: { sha: 'def456', ref: 'main' },
    },
    ...overrides,
  };
}

function platformIntegration(overrides: Partial<PlatformIntegration> = {}): PlatformIntegration {
  return {
    id: '8b2ff443-8396-4b07-99ae-7015789da7dd',
    owned_by_organization_id: 'f2aa36d7-9c1b-4db9-ae4a-a4492618796d',
    owned_by_user_id: null,
    kilo_requester_user_id: null,
    platform_installation_id: '98765',
    github_app_type: 'standard',
    ...overrides,
  } as PlatformIntegration;
}

afterEach(async () => {
  await Promise.allSettled(afterTasks);
});

beforeEach(() => {
  jest.clearAllMocks();
  afterTasks.length = 0;
  mockGetBotUserId.mockResolvedValue(null);
  mockGetAgentConfigForOwner.mockResolvedValue(null);
  mockCreateCheckRun.mockResolvedValue(98765);
  mockUpdateCheckRun.mockResolvedValue(undefined);
  mockUpdateCheckRunId.mockResolvedValue(undefined);
  mockCreateCodeReviewIfAbsent.mockResolvedValue({ reviewId: 'review-1', created: true });
  mockCancelSupersededReviewsForPR.mockResolvedValue([]);
  mockFindExistingReview.mockResolvedValue(null);
  mockFindActiveReviewsForPR.mockResolvedValue([]);
  mockUpdateReviewHeadShaAndCheckRun.mockResolvedValue(undefined);
  mockTryDispatchPendingReviews.mockResolvedValue({
    dispatched: 0,
    notDispatched: 1,
    activeCount: 0,
  });
  mockCancelReview.mockResolvedValue({ success: true, reviewId: 'old-review' });
  mockAddReactionToPR.mockResolvedValue(undefined);
  mockCreateGitHubInstallationClientScope.mockImplementation(() => ({ get: jest.fn() }));
  mockResolveMergeHeadContent.mockResolvedValue({ kind: 'not_merge' });
  mockFindReviewCoveringHeads.mockResolvedValue(null);
  mockGetCheckRunConclusion.mockResolvedValue(undefined);
  mockFindLatestCheckRunId.mockResolvedValue(undefined);
  mockGetPRHeadCommit.mockResolvedValue('abc123');
  mockReadAutomatedReviewEntitlement.mockResolvedValue({
    admission: 'admitted',
    councilEntitled: false,
  });
});

describe('resolvePullRequestCheckoutRef', () => {
  it('builds GitHub synthetic pull refs', () => {
    expect(getGitHubPullRequestCheckoutRef(123)).toBe('refs/pull/123/head');
  });

  it('uses refs/pull/<number>/head for same-repo PRs', () => {
    const result = resolvePullRequestCheckoutRef({
      pull_request: {
        number: 123,
        head: {
          ref: 'feature/same-repo',
          repo: { full_name: 'acme/widgets' },
        },
      },
      repository: {
        full_name: 'acme/widgets',
      },
    });

    expect(result).toEqual({
      checkoutRef: 'refs/pull/123/head',
      isForkPr: false,
      headRepoFullName: 'acme/widgets',
    });
  });

  it('uses refs/pull/<number>/head for fork PRs', () => {
    const result = resolvePullRequestCheckoutRef({
      pull_request: {
        number: 456,
        head: {
          ref: 'feature/fork-branch',
          repo: { full_name: 'external/widgets-fork' },
        },
      },
      repository: {
        full_name: 'acme/widgets',
      },
    });

    expect(result).toEqual({
      checkoutRef: 'refs/pull/456/head',
      isForkPr: true,
      headRepoFullName: 'external/widgets-fork',
    });
  });

  it('treats a missing head.repo as a fork PR (deleted fork fails closed)', () => {
    // A same-repo PR always carries head.repo, so a null one can only be a fork whose repo was
    // deleted after opening. It must resolve to isForkPr: true so the council fork-exclusion holds.
    const result = resolvePullRequestCheckoutRef({
      pull_request: {
        number: 789,
        head: {
          ref: 'feature/missing-head-repo',
        },
      },
      repository: {
        full_name: 'acme/widgets',
      },
    });

    expect(result).toEqual({
      checkoutRef: 'refs/pull/789/head',
      isForkPr: true,
      headRepoFullName: null,
    });
  });

  it('treats repository names case-insensitively for same-repo PRs', () => {
    const result = resolvePullRequestCheckoutRef({
      pull_request: {
        number: 790,
        head: {
          ref: 'feature/case',
          repo: { full_name: 'Acme/Widgets' },
        },
      },
      repository: {
        full_name: 'acme/widgets',
      },
    });

    expect(result).toEqual({
      checkoutRef: 'refs/pull/790/head',
      isForkPr: false,
      headRepoFullName: 'Acme/Widgets',
    });
  });

  it('classifies missing repository names as a fork', () => {
    expect(isGitHubForkPullRequest('acme/widgets', '')).toBe(true);
    expect(isGitHubForkPullRequest('', 'acme/widgets')).toBe(true);
    expect(isGitHubForkPullRequest(null, 'acme/widgets')).toBe(true);
    expect(isGitHubForkPullRequest('acme/widgets', null)).toBe(true);
  });
});

describe('handlePullRequest', () => {
  it('acknowledges org integrations that do not have a code review user context', async () => {
    const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: 'Code review user context not configured' });
    expect(mockGetBotUserId).toHaveBeenCalledWith(
      'f2aa36d7-9c1b-4db9-ae4a-a4492618796d',
      'code-review'
    );
    expect(mockGetAgentConfigForOwner).not.toHaveBeenCalled();
  });

  it('skips an access-blocked organization before creating a review', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: {},
    });
    mockReadAutomatedReviewEntitlement.mockResolvedValue({
      admission: 'access_blocked',
      councilEntitled: false,
    });
    const integration = platformIntegration();

    const response = await handlePullRequest(pullRequestPayload(), integration);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: 'Organization trial has expired. Code review skipped.',
    });
    expect(mockReadAutomatedReviewEntitlement).toHaveBeenCalledWith(
      {
        type: 'org',
        id: integration.owned_by_organization_id,
        userId: 'bot-user-1',
      },
      'github'
    );
    expect(mockLogAutomatedReviewAdmissionSkipped).toHaveBeenCalledWith('github');
    expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
    expect(mockCreateCheckRun).not.toHaveBeenCalled();
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
  });

  it('still migrates an in-flight review to a covered merge head for a blocked organization', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
    mockReadAutomatedReviewEntitlement.mockResolvedValue({
      admission: 'access_blocked',
      councilEntitled: false,
    });
    mockFindActiveReviewsForPR.mockResolvedValue(['review-1']);
    mockResolveMergeHeadContent.mockResolvedValue({
      kind: 'review_content',
      shas: ['merge-sha', 'content-sha'],
    });
    mockFindReviewCoveringHeads.mockResolvedValue({
      checkRunId: 12345,
      headSha: 'content-sha',
      id: 'review-1',
      status: 'running',
    });

    const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: 'Skipped merge commit' });
    expect(mockUpdateReviewHeadShaAndCheckRun).toHaveBeenCalledWith('review-1', 'abc123', 98765);
    expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
  });

  it('still carries a finished verdict to a covered merge head for a blocked organization', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
    mockReadAutomatedReviewEntitlement.mockResolvedValue({
      admission: 'access_blocked',
      councilEntitled: false,
    });
    mockResolveMergeHeadContent.mockResolvedValue({
      kind: 'review_content',
      shas: ['merge-sha', 'content-sha'],
    });
    mockFindReviewCoveringHeads.mockResolvedValue({
      checkRunId: 12345,
      headSha: 'content-sha',
      id: 'review-1',
      status: 'completed',
    });
    mockGetCheckRunConclusion.mockResolvedValue('success');

    const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: 'Skipped merge commit' });
    expect(mockCreateCheckRun).toHaveBeenCalledWith(
      '98765',
      'acme',
      'widgets',
      'abc123',
      expect.objectContaining({ conclusion: 'success' }),
      'standard'
    );
    expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
  });

  it('still cancels a superseded review for a blocked organization', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
    mockReadAutomatedReviewEntitlement.mockResolvedValue({
      admission: 'access_blocked',
      councilEntitled: false,
    });
    mockFindActiveReviewsForPR.mockResolvedValue(['running-review']);
    mockCancelSupersededReviewsForPR.mockResolvedValue([
      {
        id: 'running-review',
        prevStatus: 'running',
        sessionId: 'session-running',
        latestActiveAttemptId: 'running-attempt',
        checkRunId: null,
        headSha: 'old-running-sha',
        platform: 'github',
        platformProjectId: null,
        platformIntegrationId: 'integration-1',
      },
    ]);

    const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: 'Organization trial has expired. Code review skipped.',
    });
    expect(mockCancelSupersededReviewsForPR).toHaveBeenCalled();
    expect(mockCancelReview).toHaveBeenCalledWith(
      'running-review',
      'Superseded by new push',
      'running-attempt',
      'superseded'
    );
    expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
    expect(mockCreateCheckRun).not.toHaveBeenCalled();
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
  });

  it('admits the review after the organization regains access', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: {},
    });
    mockReadAutomatedReviewEntitlement
      .mockResolvedValueOnce({ admission: 'access_blocked', councilEntitled: false })
      .mockResolvedValueOnce({ admission: 'admitted', councilEntitled: false });

    const skipped = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(skipped.status).toBe(200);
    expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();

    const admitted = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(admitted.status).toBe(202);
    expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalledTimes(1);
  });

  it('does not count a bot-authored pull request as an entitlement skip', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
    mockReadAutomatedReviewEntitlement.mockResolvedValue({
      admission: 'access_blocked',
      councilEntitled: false,
    });
    const base = pullRequestPayload();

    const response = await handlePullRequest(
      pullRequestPayload({
        pull_request: {
          ...base.pull_request,
          user: {
            id: 222,
            login: 'dependabot[bot]',
            avatar_url: 'https://example.com/bot.png',
            type: 'Bot',
          },
        },
      }),
      platformIntegration()
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: 'Skipped bot-authored PR' });
    expect(mockReadAutomatedReviewEntitlement).not.toHaveBeenCalled();
    expect(mockLogAutomatedReviewAdmissionSkipped).not.toHaveBeenCalled();
  });

  it('does not count an already-reviewed head as an entitlement skip', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
    mockReadAutomatedReviewEntitlement.mockResolvedValue({
      admission: 'access_blocked',
      councilEntitled: false,
    });
    mockFindExistingReview.mockResolvedValue({ id: 'review-1', session_id: 'session-1' });

    const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: 'Review already exists for this commit',
      reviewId: 'review-1',
      sessionId: 'session-1',
    });
    expect(mockReadAutomatedReviewEntitlement).not.toHaveBeenCalled();
    expect(mockLogAutomatedReviewAdmissionSkipped).not.toHaveBeenCalled();
  });

  it('returns a generic failure when the entitlement lookup fails', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
    mockReadAutomatedReviewEntitlement.mockResolvedValue({
      admission: 'check_failed',
      councilEntitled: false,
    });

    const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ message: 'Could not check code review admission' });
    expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
    expect(mockCreateCheckRun).not.toHaveBeenCalled();
    expect(mockLogAutomatedReviewAdmissionSkipped).not.toHaveBeenCalled();
  });

  it('passes the integration GitHub app type when cancelling an orphaned check run', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: {},
    });
    mockUpdateCheckRunId.mockRejectedValue(new Error('database write failed'));

    const response = await handlePullRequest(
      pullRequestPayload(),
      platformIntegration({ github_app_type: 'standard' })
    );

    expect(response.status).toBe(202);
    await Promise.all(afterTasks);
    expect(mockUpdateCheckRun).toHaveBeenCalledWith(
      '98765',
      'acme',
      'widgets',
      98765,
      { status: 'completed', conclusion: 'cancelled' },
      'standard'
    );
    expect(mockUpdateCheckRun.mock.calls[0]).toHaveLength(6);
  });

  it('starts the eyes reaction while check creation is still pending', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
    const checkRun = Promise.withResolvers<number>();
    mockCreateCheckRun.mockReturnValueOnce(checkRun.promise);
    const reactionStarted = Promise.withResolvers<void>();
    mockAddReactionToPR.mockImplementationOnce(async () => {
      reactionStarted.resolve();
    });

    const handling = handlePullRequest(
      pullRequestPayload(),
      platformIntegration({ github_app_type: 'standard' })
    );
    await reactionStarted.promise;

    expect(mockCreateCheckRun).toHaveBeenCalledTimes(1);
    expect(mockUpdateCheckRunId).not.toHaveBeenCalled();
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();

    checkRun.resolve(98765);
    const response = await handling;

    expect(response.status).toBe(202);
    await Promise.all(afterTasks);
    expect(mockCreateCheckRun.mock.calls[0][8]).toBe(mockAddReactionToPR.mock.calls[0][8]);
    expect(mockUpdateCheckRunId).toHaveBeenCalledWith('review-1', 98765);
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(1);
  });

  it('returns 202 before deferred check creation and eyes reaction settle, and dispatches only after check ID persistence', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
    const checkRun = Promise.withResolvers<number>();
    const reaction = Promise.withResolvers<void>();
    const persistence = Promise.withResolvers<void>();
    const persistenceStarted = Promise.withResolvers<void>();
    mockCreateCheckRun.mockReturnValueOnce(checkRun.promise);
    mockAddReactionToPR.mockReturnValueOnce(reaction.promise);
    mockUpdateCheckRunId.mockImplementationOnce(() => {
      persistenceStarted.resolve();
      return persistence.promise;
    });

    const response = await handlePullRequest(
      pullRequestPayload(),
      platformIntegration({ github_app_type: 'standard' })
    );

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ message: 'Code review queued', reviewId: 'review-1' });
    expect(mockRunAfterResponse).toHaveBeenCalledTimes(1);
    expect(mockRunAfterResponse.mock.invocationCallOrder[0]).toBeLessThan(
      mockCreateCheckRun.mock.invocationCallOrder[0]
    );
    expect(mockCreateCheckRun).toHaveBeenCalledTimes(1);
    expect(mockAddReactionToPR).toHaveBeenCalledTimes(1);
    expect(mockUpdateCheckRunId).not.toHaveBeenCalled();
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();

    checkRun.resolve(98765);
    await persistenceStarted.promise;
    expect(mockUpdateCheckRunId).toHaveBeenCalledWith('review-1', 98765);
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();

    reaction.resolve();
    persistence.resolve();
    await Promise.all(afterTasks);

    expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(1);
  });

  it('waits for check ID persistence before dispatching pending reviews', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
    const persistence = Promise.withResolvers<void>();
    const persistenceStarted = Promise.withResolvers<void>();
    mockUpdateCheckRunId.mockImplementationOnce(() => {
      persistenceStarted.resolve();
      return persistence.promise;
    });

    const handling = handlePullRequest(pullRequestPayload(), platformIntegration());
    const response = await handling;
    expect(response.status).toBe(202);
    await persistenceStarted.promise;

    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();

    persistence.resolve();
    await Promise.all(afterTasks);

    expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(1);
  });

  it('returns 202 without waiting for pending review dispatch', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
    const dispatch = Promise.withResolvers<{
      dispatched: number;
      notDispatched: number;
      activeCount: number;
    }>();
    const dispatchStarted = Promise.withResolvers<void>();
    let dispatchSettled = false;
    void dispatch.promise.then(() => {
      dispatchSettled = true;
    });
    mockTryDispatchPendingReviews.mockImplementationOnce(() => {
      dispatchStarted.resolve();
      return dispatch.promise;
    });

    const response = await handlePullRequest(
      pullRequestPayload(),
      platformIntegration({ github_app_type: 'standard' })
    );

    expect(response.status).toBe(202);
    expect(mockRunAfterResponse).toHaveBeenCalledTimes(1);
    expect(afterTasks).toHaveLength(1);
    expect(dispatchSettled).toBe(false);

    await dispatchStarted.promise;
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(1);
    expect(dispatchSettled).toBe(false);

    dispatch.resolve({ dispatched: 0, notDispatched: 1, activeCount: 0 });
    await Promise.all(afterTasks);
    expect(dispatchSettled).toBe(true);
  });

  it('captures a deferred dispatch failure after returning 202', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
    const dispatchError = new Error('dispatch failed');
    mockTryDispatchPendingReviews.mockRejectedValueOnce(dispatchError);

    const response = await handlePullRequest(
      pullRequestPayload(),
      platformIntegration({ github_app_type: 'standard' })
    );

    expect(response.status).toBe(202);
    await Promise.all(afterTasks);
    expect(mockCaptureException).toHaveBeenCalledWith(dispatchError, {
      tags: { source: 'pull_request_webhook_dispatch' },
      extra: {
        reviewId: 'review-1',
        repository: 'acme/widgets',
        prNumber: 42,
        owner: expect.anything(),
      },
    });
  });

  it.each([
    {
      name: 'check creation failure',
      arrangeFailure: () => {
        mockCreateCheckRun.mockRejectedValueOnce(new Error('check run failed'));
      },
      effectSucceeded: () => {
        expect(mockAddReactionToPR).toHaveBeenCalledTimes(1);
        expect(mockUpdateCheckRunId).not.toHaveBeenCalled();
      },
    },
    {
      name: 'eyes reaction failure',
      arrangeFailure: () => {
        mockAddReactionToPR.mockRejectedValueOnce(new Error('reaction failed'));
      },
      effectSucceeded: () => {
        expect(mockCreateCheckRun).toHaveBeenCalledTimes(1);
        expect(mockUpdateCheckRunId).toHaveBeenCalledWith('review-1', 98765);
      },
    },
  ])('returns 202 despite an independent $name', async ({ arrangeFailure, effectSucceeded }) => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
    arrangeFailure();

    const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(response.status).toBe(202);
    await Promise.all(afterTasks);
    effectSucceeded();
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(1);
  });

  it('forwards the lite app type explicitly on the shared review effect scope', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });

    const response = await handlePullRequest(
      pullRequestPayload(),
      platformIntegration({ github_app_type: 'lite' })
    );

    expect(response.status).toBe(202);
    await Promise.all(afterTasks);
    const scope = mockCreateGitHubInstallationClientScope.mock.results[0].value;
    expect(mockCreateCheckRun).not.toHaveBeenCalled();
    expect(mockAddReactionToPR).toHaveBeenCalledWith(
      '98765',
      'acme',
      'widgets',
      42,
      'eyes',
      'lite',
      '8b2ff443-8396-4b07-99ae-7015789da7dd',
      'workflow',
      scope
    );
  });

  it('creates a distinct client scope for each newly created review delivery', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
    mockCreateCodeReviewIfAbsent
      .mockResolvedValueOnce({ reviewId: 'review-1', created: true })
      .mockResolvedValueOnce({ reviewId: 'review-2', created: true });

    const first = await handlePullRequest(
      pullRequestPayload(),
      platformIntegration({ github_app_type: 'standard' })
    );
    const second = await handlePullRequest(
      pullRequestPayload(),
      platformIntegration({ github_app_type: 'standard' })
    );

    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    await Promise.all(afterTasks);
    expect(mockCreateGitHubInstallationClientScope).toHaveBeenCalledTimes(2);
    const firstScope = mockCreateCheckRun.mock.calls[0][8];
    const secondScope = mockCreateCheckRun.mock.calls[1][8];
    expect(firstScope).not.toBe(secondScope);
    expect(mockAddReactionToPR.mock.calls[0][8]).toBe(firstScope);
    expect(mockAddReactionToPR.mock.calls[1][8]).toBe(secondScope);
  });

  it('restarts a review cancelled when its pull request closed unmerged', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
    mockReadAutomatedReviewEntitlement.mockResolvedValue({
      admission: 'admitted',
      councilEntitled: false,
    });
    mockFindExistingReview.mockResolvedValue({
      id: 'review-1',
      status: 'cancelled',
      terminal_reason: 'pull_request_closed',
      review_type: 'standard',
      session_id: null,
    });
    mockRetryFailedCodeReview.mockResolvedValue({ outcome: 'retried' });

    const response = await handlePullRequest(
      pullRequestPayload({ action: 'reopened' }),
      platformIntegration()
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: 'Review restarted for this commit',
      reviewId: 'review-1',
    });
    expect(mockRetryFailedCodeReview).toHaveBeenCalledWith({
      review: expect.objectContaining({ id: 'review-1' }),
      owner: expect.anything(),
      retryReason: 'pull_request_reopened',
    });
    expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
  });

  it('does not restart a closed review for a non-reopen delivery', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
    mockFindExistingReview.mockResolvedValue({
      id: 'review-1',
      status: 'cancelled',
      terminal_reason: 'pull_request_closed',
      review_type: 'standard',
      session_id: null,
    });

    const response = await handlePullRequest(
      pullRequestPayload({ action: 'synchronize' }),
      platformIntegration()
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: 'Review already exists for this commit',
      reviewId: 'review-1',
      sessionId: null,
    });
    expect(mockRetryFailedCodeReview).not.toHaveBeenCalled();
  });

  it('does not restart a closed review for an access-blocked organization', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
    mockReadAutomatedReviewEntitlement.mockResolvedValue({
      admission: 'access_blocked',
      councilEntitled: false,
    });
    mockFindExistingReview.mockResolvedValue({
      id: 'review-1',
      status: 'cancelled',
      terminal_reason: 'pull_request_closed',
      review_type: 'standard',
      session_id: null,
    });

    const response = await handlePullRequest(
      pullRequestPayload({ action: 'reopened' }),
      platformIntegration()
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: expect.stringContaining('Code review skipped.'),
    });
    expect(mockRetryFailedCodeReview).not.toHaveBeenCalled();
    expect(mockLogAutomatedReviewAdmissionSkipped).toHaveBeenCalledWith('github');
  });

  it('does not restart a council review the organization no longer selects', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: {
        council: {
          enabled: true,
          aggregation_strategy: 'unanimous',
          specialists: [
            {
              id: 'security',
              role: 'security',
              name: 'Security',
              enabled: true,
              required: false,
              lens: 'x',
            },
            {
              id: 'performance',
              role: 'performance',
              name: 'Performance',
              enabled: true,
              required: false,
              lens: 'y',
            },
          ],
        },
        council_enabled_repository_ids: [123],
      },
    });
    mockReadAutomatedReviewEntitlement.mockResolvedValue({
      admission: 'admitted',
      councilEntitled: false,
    });
    mockFindExistingReview.mockResolvedValue({
      id: 'review-1',
      status: 'cancelled',
      terminal_reason: 'pull_request_closed',
      review_type: 'council',
      session_id: null,
    });

    const response = await handlePullRequest(
      pullRequestPayload({ action: 'reopened' }),
      platformIntegration()
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: 'Review already exists for this commit',
      reviewId: 'review-1',
      sessionId: null,
    });
    expect(mockRetryFailedCodeReview).not.toHaveBeenCalled();
  });

  it('restarts a council review when the council config is inactive', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: { council: { enabled: false } },
    });
    mockReadAutomatedReviewEntitlement.mockResolvedValue({
      admission: 'admitted',
      councilEntitled: false,
    });
    mockFindExistingReview.mockResolvedValue({
      id: 'review-1',
      status: 'cancelled',
      terminal_reason: 'pull_request_closed',
      review_type: 'council',
      session_id: null,
    });
    mockRetryFailedCodeReview.mockResolvedValue({ outcome: 'retried' });

    const response = await handlePullRequest(
      pullRequestPayload({ action: 'reopened' }),
      platformIntegration()
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: 'Review restarted for this commit',
      reviewId: 'review-1',
    });
    expect(mockRetryFailedCodeReview).toHaveBeenCalled();
  });

  it('answers a duplicate delivery with 200 and the existing review, without a check run', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: {},
    });
    mockCreateCodeReviewIfAbsent.mockResolvedValue({
      reviewId: 'existing-review',
      created: false,
    });

    const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: 'Review already exists for this commit',
      reviewId: 'existing-review',
    });
    expect(mockCreateCheckRun).not.toHaveBeenCalled();
    expect(mockAddReactionToPR).not.toHaveBeenCalled();
    expect(mockCreateGitHubInstallationClientScope).not.toHaveBeenCalled();
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
  });

  describe('automated council review type', () => {
    const councilConfig = {
      is_enabled: true,
      config: {
        council: {
          enabled: true,
          aggregation_strategy: 'unanimous',
          specialists: [
            {
              id: 'security',
              role: 'security',
              name: 'Security',
              enabled: true,
              required: false,
              lens: 'x',
            },
            {
              id: 'performance',
              role: 'performance',
              name: 'Performance',
              enabled: true,
              required: false,
              lens: 'y',
            },
          ],
        },
        // Repo 123 (acme/widgets, from pullRequestPayload) opted into council.
        council_enabled_repository_ids: [123],
        // Review bot PRs so the council bot-exclusion test reaches the council decision; the
        // feature-level bot skip (default on) would otherwise drop bot PRs before this point.
        skip_bot_pull_requests: false,
      },
    };

    it('creates a council review when entitled + council active + repo opted in', async () => {
      mockGetBotUserId.mockResolvedValue('bot-user-1');
      mockGetAgentConfigForOwner.mockResolvedValue(councilConfig);
      mockReadAutomatedReviewEntitlement.mockResolvedValue({
        admission: 'admitted',
        councilEntitled: true,
      });

      await handlePullRequest(pullRequestPayload(), platformIntegration());

      expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ reviewType: 'council', repoFullName: 'acme/widgets' })
      );
    });

    it('falls back to standard when the repo has not opted into council without a second entitlement lookup', async () => {
      mockGetBotUserId.mockResolvedValue('bot-user-1');
      mockGetAgentConfigForOwner.mockResolvedValue({
        ...councilConfig,
        config: { ...councilConfig.config, council_enabled_repository_ids: [999] },
      });
      mockReadAutomatedReviewEntitlement.mockResolvedValue({
        admission: 'admitted',
        councilEntitled: true,
      });

      await handlePullRequest(pullRequestPayload(), platformIntegration());

      expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ reviewType: 'standard' })
      );
      // The single admission snapshot supplies both answers; no second lookup runs.
      expect(mockReadAutomatedReviewEntitlement).toHaveBeenCalledTimes(1);
    });

    it('falls back to standard when the org is not council-entitled', async () => {
      mockGetBotUserId.mockResolvedValue('bot-user-1');
      mockGetAgentConfigForOwner.mockResolvedValue(councilConfig);
      mockReadAutomatedReviewEntitlement.mockResolvedValue({
        admission: 'admitted',
        councilEntitled: false,
      });

      await handlePullRequest(pullRequestPayload(), platformIntegration());

      expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ reviewType: 'standard' })
      );
      expect(mockReadAutomatedReviewEntitlement).toHaveBeenCalledTimes(1);
    });

    it('hard-excludes a bot-authored PR from council (downgrades to standard)', async () => {
      mockGetBotUserId.mockResolvedValue('bot-user-1');
      mockGetAgentConfigForOwner.mockResolvedValue(councilConfig);
      mockReadAutomatedReviewEntitlement.mockResolvedValue({
        admission: 'admitted',
        councilEntitled: true,
      });

      const payload = pullRequestPayload();
      payload.pull_request.user.type = 'Bot';
      await handlePullRequest(payload, platformIntegration());

      expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ reviewType: 'standard' })
      );
    });

    it('hard-excludes a fork PR from council (downgrades to standard)', async () => {
      mockGetBotUserId.mockResolvedValue('bot-user-1');
      mockGetAgentConfigForOwner.mockResolvedValue(councilConfig);
      mockReadAutomatedReviewEntitlement.mockResolvedValue({
        admission: 'admitted',
        councilEntitled: true,
      });

      // Head repo differs from the base repo → resolvePullRequestCheckoutRef marks it a fork PR.
      const payload = pullRequestPayload();
      payload.pull_request.head.repo = { full_name: 'contributor/widgets' };
      await handlePullRequest(payload, platformIntegration());

      expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ reviewType: 'standard' })
      );
    });

    it('hard-excludes a fork PR whose fork was deleted (null head.repo) from council', async () => {
      mockGetBotUserId.mockResolvedValue('bot-user-1');
      mockGetAgentConfigForOwner.mockResolvedValue(councilConfig);
      mockReadAutomatedReviewEntitlement.mockResolvedValue({
        admission: 'admitted',
        councilEntitled: true,
      });

      // GitHub nulls head.repo when the contributor deletes their fork; this must still be a fork.
      const payload = pullRequestPayload();
      payload.pull_request.head.repo = null;
      await handlePullRequest(payload, platformIntegration());

      expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ reviewType: 'standard' })
      );
    });

    const labelGatedConfig = {
      ...councilConfig,
      config: {
        ...councilConfig.config,
        council: { ...councilConfig.config.council, required_labels: ['council'] },
      },
    };

    it('runs council when the required-label gate is satisfied', async () => {
      mockGetBotUserId.mockResolvedValue('bot-user-1');
      mockGetAgentConfigForOwner.mockResolvedValue(labelGatedConfig);
      mockReadAutomatedReviewEntitlement.mockResolvedValue({
        admission: 'admitted',
        councilEntitled: true,
      });

      const payload = pullRequestPayload();
      payload.pull_request.labels = [{ name: 'Council' }]; // case-insensitive match
      await handlePullRequest(payload, platformIntegration());

      expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ reviewType: 'council' })
      );
    });

    it('downgrades to standard when the required label is missing', async () => {
      mockGetBotUserId.mockResolvedValue('bot-user-1');
      mockGetAgentConfigForOwner.mockResolvedValue(labelGatedConfig);
      mockReadAutomatedReviewEntitlement.mockResolvedValue({
        admission: 'admitted',
        councilEntitled: true,
      });

      const payload = pullRequestPayload();
      payload.pull_request.labels = [{ name: 'bug' }];
      await handlePullRequest(payload, platformIntegration());

      expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ reviewType: 'standard' })
      );
    });
  });

  describe('bot pull request guardrail', () => {
    it('skips a bot-authored PR by default (skip_bot_pull_requests unset) and creates no review', async () => {
      mockGetBotUserId.mockResolvedValue('bot-user-1');
      mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });

      const payload = pullRequestPayload();
      payload.pull_request.user.type = 'Bot';
      const response = await handlePullRequest(payload, platformIntegration());

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ message: 'Skipped bot-authored PR' });
      expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
    });

    it('still cancels a superseded review and resolves its stale check run before skipping a bot PR', async () => {
      mockGetBotUserId.mockResolvedValue('bot-user-1');
      mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });
      // A prior in-flight review (from before the skip was enabled) superseded by this bot push.
      mockFindActiveReviewsForPR.mockResolvedValue(['old-review']);
      mockCancelSupersededReviewsForPR.mockResolvedValue([
        {
          id: 'queued-review',
          prevStatus: 'queued',
          sessionId: 'session-queued',
          latestActiveAttemptId: 'queued-attempt',
          checkRunId: 555,
          headSha: 'old-sha',
          platform: 'github',
          platformProjectId: null,
          platformIntegrationId: 'integration-1',
        },
      ]);

      const payload = pullRequestPayload();
      payload.pull_request.user.type = 'Bot';
      const response = await handlePullRequest(payload, platformIntegration());

      // The bot PR is still skipped (no new review)...
      expect(response.status).toBe(200);
      expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
      // ...but the stale review is cancelled and its check run resolved, so the PR isn't left stuck.
      expect(mockCancelSupersededReviewsForPR).toHaveBeenCalled();
      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        '98765',
        'acme',
        'widgets',
        555,
        expect.objectContaining({ status: 'completed', conclusion: 'cancelled' }),
        'standard'
      );
    });

    it('routes a bot PR with a merge-commit head through skip, not merge-commit migration', async () => {
      mockGetBotUserId.mockResolvedValue('bot-user-1');
      mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });

      const payload = pullRequestPayload();
      payload.pull_request.user.type = 'Bot';
      const response = await handlePullRequest(payload, platformIntegration());

      // The bot-skip decision never reads the merge chain, so the PR is skipped as a bot PR (not re-pointed to a
      // new SHA with a fresh check run by migrateInFlightReviewsToMergeCommitHead).
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ message: 'Skipped bot-authored PR' });
      expect(mockResolveMergeHeadContent).not.toHaveBeenCalled();
      expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
    });

    it('reviews a bot-authored PR when skip_bot_pull_requests is false', async () => {
      mockGetBotUserId.mockResolvedValue('bot-user-1');
      mockGetAgentConfigForOwner.mockResolvedValue({
        is_enabled: true,
        config: { skip_bot_pull_requests: false },
      });

      const payload = pullRequestPayload();
      payload.pull_request.user.type = 'Bot';
      await handlePullRequest(payload, platformIntegration());

      expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalled();
    });

    it('reviews a non-bot PR while the guardrail is on', async () => {
      mockGetBotUserId.mockResolvedValue('bot-user-1');
      mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config: {} });

      await handlePullRequest(pullRequestPayload(), platformIntegration());

      expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalled();
    });
  });

  it('cancels superseded DB rows, interrupts queued/running only, and creates the new review', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: {},
    });
    mockFindActiveReviewsForPR.mockResolvedValue(['old-review']);
    mockCancelSupersededReviewsForPR.mockResolvedValue([
      {
        id: 'pending-review',
        prevStatus: 'pending',
        sessionId: null,
        latestActiveAttemptId: 'pending-attempt',
        checkRunId: 101,
        headSha: 'old-pending-sha',
        platform: 'github',
        platformProjectId: null,
        platformIntegrationId: 'integration-1',
      },
      {
        id: 'queued-review',
        prevStatus: 'queued',
        sessionId: 'session-queued',
        latestActiveAttemptId: 'queued-attempt',
        checkRunId: 102,
        headSha: 'old-queued-sha',
        platform: 'github',
        platformProjectId: null,
        platformIntegrationId: 'integration-1',
      },
      {
        id: 'running-review',
        prevStatus: 'running',
        sessionId: 'session-running',
        latestActiveAttemptId: 'running-attempt',
        checkRunId: null,
        headSha: 'old-running-sha',
        platform: 'github',
        platformProjectId: null,
        platformIntegrationId: 'integration-1',
      },
    ]);

    const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(response.status).toBe(202);
    expect(mockCancelSupersededReviewsForPR).toHaveBeenCalledWith(
      {
        owner: {
          type: 'org',
          id: 'f2aa36d7-9c1b-4db9-ae4a-a4492618796d',
          userId: 'bot-user-1',
        },
        platform: 'github',
        platformIntegrationId: '8b2ff443-8396-4b07-99ae-7015789da7dd',
        prNumber: 42,
        repoFullName: 'acme/widgets',
      },
      'abc123'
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
    expect(mockUpdateCheckRun).toHaveBeenCalledWith(
      '98765',
      'acme',
      'widgets',
      101,
      {
        status: 'completed',
        conclusion: 'cancelled',
        output: {
          title: 'Kilo Code Review superseded',
          summary: 'A newer commit was pushed; this review was cancelled.',
        },
      },
      'standard'
    );
    expect(mockUpdateCheckRun).toHaveBeenCalledWith(
      '98765',
      'acme',
      'widgets',
      102,
      {
        status: 'completed',
        conclusion: 'cancelled',
        output: {
          title: 'Kilo Code Review superseded',
          summary: 'A newer commit was pushed; this review was cancelled.',
        },
      },
      'standard'
    );
    expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        platform: 'github',
        platformIntegrationId: '8b2ff443-8396-4b07-99ae-7015789da7dd',
        repoFullName: 'acme/widgets',
        triggerSource: 'webhook',
      })
    );
    await Promise.all(afterTasks);
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(1);
  });

  it('skips supersession cancel on merge-commit synchronize events while a review is in flight', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: {},
    });
    mockFindActiveReviewsForPR.mockResolvedValue(['review-1']);
    mockResolveMergeHeadContent.mockResolvedValue({
      kind: 'review_content',
      shas: ['merge-sha', 'content-sha'],
    });
    mockFindReviewCoveringHeads.mockResolvedValue({
      checkRunId: 12345,
      headSha: 'content-sha',
      id: 'review-1',
      status: 'running',
    });

    const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: 'Skipped merge commit' });
    expect(mockFindReviewCoveringHeads).toHaveBeenCalledWith(expect.anything(), [
      'merge-sha',
      'content-sha',
    ]);
    // The running review is repointed at the head instead of superseded.
    expect(mockUpdateReviewHeadShaAndCheckRun).toHaveBeenCalledWith('review-1', 'abc123', 98765);
    expect(mockCancelSupersededReviewsForPR).not.toHaveBeenCalled();
    expect(mockCancelReview).not.toHaveBeenCalled();
    expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
  });

  it('carries a finished review verdict onto the merge-commit head', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: {},
    });
    mockResolveMergeHeadContent.mockResolvedValue({
      kind: 'review_content',
      shas: ['merge-sha', 'content-sha'],
    });
    mockFindReviewCoveringHeads.mockResolvedValue({
      checkRunId: 12345,
      headSha: 'content-sha',
      id: 'review-1',
      status: 'completed',
    });
    mockGetCheckRunConclusion.mockResolvedValue('success');

    const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(response.status).toBe(200);
    expect(mockGetCheckRunConclusion).toHaveBeenCalledWith(
      '98765',
      'acme',
      'widgets',
      12345,
      'standard'
    );
    expect(mockCreateCheckRun).toHaveBeenCalledWith(
      '98765',
      'acme',
      'widgets',
      'abc123',
      expect.objectContaining({ conclusion: 'success' }),
      'standard'
    );
    expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
  });

  it('gates the merge-commit head once when its Kilo check already exists', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: {},
    });
    mockResolveMergeHeadContent.mockResolvedValue({
      kind: 'review_content',
      shas: ['merge-sha', 'content-sha'],
    });
    mockFindReviewCoveringHeads.mockResolvedValue({
      checkRunId: 12345,
      headSha: 'content-sha',
      id: 'review-1',
      status: 'completed',
    });
    mockGetCheckRunConclusion.mockResolvedValue('success');
    // A run already sits on the merge head: the same delivery was gated before,
    // or a recovery sweep already visited this head.
    mockFindLatestCheckRunId.mockResolvedValue(55555);

    const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: 'Skipped merge commit' });
    expect(mockFindLatestCheckRunId).toHaveBeenCalledWith(
      '98765',
      'acme',
      'widgets',
      'abc123',
      'standard'
    );
    expect(mockCreateCheckRun).not.toHaveBeenCalled();
    expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
  });

  it('leaves the merge-commit head without a run when the finished verdict cannot be read', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: {},
    });
    mockResolveMergeHeadContent.mockResolvedValue({
      kind: 'review_content',
      shas: ['merge-sha', 'content-sha'],
    });
    mockFindReviewCoveringHeads.mockResolvedValue({
      checkRunId: 12345,
      headSha: 'content-sha',
      id: 'review-1',
      status: 'completed',
    });
    mockGetCheckRunConclusion.mockResolvedValue(undefined);

    const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(response.status).toBe(200);
    expect(mockCreateCheckRun).not.toHaveBeenCalled();
    expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
  });

  it('passes the base sha and head to the merge resolver', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: {},
    });

    await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(mockResolveMergeHeadContent).toHaveBeenCalledWith({
      appType: 'standard',
      baseSha: 'def456',
      headSha: 'abc123',
      installationId: '98765',
      owner: 'acme',
      repo: 'widgets',
    });
  });

  it('does not look for merge content on a non-synchronize event', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: {},
    });

    await handlePullRequest(pullRequestPayload({ action: 'opened' }), platformIntegration());

    expect(mockResolveMergeHeadContent).not.toHaveBeenCalled();
    expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalled();
  });

  it('reviews a merge-commit head whose content no review covers', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: {},
    });
    mockResolveMergeHeadContent.mockResolvedValue({
      kind: 'review_content',
      shas: ['merge-sha', 'content-sha'],
    });
    mockFindReviewCoveringHeads.mockResolvedValue(null);

    const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(response.status).toBe(202);
    expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        headSha: 'abc123',
        providerRepositoryId: '123',
        triggerSource: 'webhook',
      })
    );
  });

  it('reviews a merge-commit head that takes content from outside the base branch', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: {},
    });
    mockResolveMergeHeadContent.mockResolvedValue({ kind: 'unreviewed_content' });

    const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(response.status).toBe(202);
    expect(mockFindReviewCoveringHeads).not.toHaveBeenCalled();
    expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalled();
  });

  it('reviews the head when the review history cannot be read', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: {},
    });
    mockResolveMergeHeadContent.mockResolvedValue({
      kind: 'review_content',
      shas: ['merge-sha', 'content-sha'],
    });
    mockFindReviewCoveringHeads.mockRejectedValue(new Error('database unavailable'));

    const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

    expect(response.status).toBe(202);
    expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalled();
  });

  it('passes the integration GitHub app type when cancelling an orphaned merge-commit check run', async () => {
    mockGetBotUserId.mockResolvedValue('bot-user-1');
    mockGetAgentConfigForOwner.mockResolvedValue({
      is_enabled: true,
      config: {},
    });
    mockFindActiveReviewsForPR.mockResolvedValue(['review-1']);
    mockResolveMergeHeadContent.mockResolvedValue({
      kind: 'review_content',
      shas: ['merge-sha', 'content-sha'],
    });
    mockFindReviewCoveringHeads.mockResolvedValue({
      checkRunId: 12345,
      headSha: 'content-sha',
      id: 'review-1',
      status: 'running',
    });
    mockUpdateReviewHeadShaAndCheckRun.mockRejectedValue(new Error('database write failed'));

    const response = await handlePullRequest(
      pullRequestPayload(),
      platformIntegration({ github_app_type: 'standard' })
    );

    expect(response.status).toBe(200);
    expect(mockUpdateCheckRun).toHaveBeenCalledWith(
      '98765',
      'acme',
      'widgets',
      98765,
      { status: 'completed', conclusion: 'cancelled' },
      'standard'
    );
  });

  describe('branch exclusions', () => {
    function enabledConfig(config: Record<string, unknown>) {
      mockGetBotUserId.mockResolvedValue('bot-user-1');
      mockGetAgentConfigForOwner.mockResolvedValue({ is_enabled: true, config });
    }

    it('skips every repository on the owner-wide list', async () => {
      enabledConfig({ excluded_base_branches: ['feature/widgets'] });

      const first = await handlePullRequest(pullRequestPayload(), platformIntegration());
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ message: 'Skipped excluded branch' });

      const second = await handlePullRequest(
        pullRequestPayload({
          repository: { id: 456, name: 'other', full_name: 'acme/other', owner: { login: 'acme' } },
        }),
        platformIntegration()
      );
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual({ message: 'Skipped excluded branch' });
      expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
    });

    it('isolates a per-repository exclusion to its own repository', async () => {
      enabledConfig({
        repository_excluded_base_branches: [
          { repository_id: 999, repo_full_name: 'o/other', branches: ['feature/widgets'] },
        ],
      });

      const otherRepo = await handlePullRequest(pullRequestPayload(), platformIntegration());
      expect(otherRepo.status).toBe(202);
      expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalled();

      mockCreateCodeReviewIfAbsent.mockClear();
      enabledConfig({
        repository_excluded_base_branches: [
          { repository_id: 123, repo_full_name: 'o/widgets', branches: ['feature/widgets'] },
        ],
      });
      const matchingRepo = await handlePullRequest(pullRequestPayload(), platformIntegration());
      expect(matchingRepo.status).toBe(200);
      expect(await matchingRepo.json()).toEqual({ message: 'Skipped excluded branch' });
      expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
    });

    it('skips a pull request whose source branch is excluded', async () => {
      enabledConfig({ excluded_base_branches: ['test'] });
      const payload = pullRequestPayload({ action: 'opened' });
      payload.pull_request.head.ref = 'test';

      const response = await handlePullRequest(payload, platformIntegration());

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ message: 'Skipped excluded branch' });
      expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
    });

    it('creates a review when only the target branch is listed', async () => {
      enabledConfig({ excluded_base_branches: ['test'] });
      const payload = pullRequestPayload({ action: 'opened' });
      payload.pull_request.head.ref = 'main';
      payload.pull_request.base.ref = 'test';

      const response = await handlePullRequest(payload, platformIntegration());

      expect(response.status).toBe(202);
      expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalled();
    });

    it('creates a review when only the checkout ref is listed', async () => {
      enabledConfig({ excluded_base_branches: ['refs/pull/42/head'] });

      const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

      expect(response.status).toBe(202);
      expect(mockCreateCodeReviewIfAbsent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ headRef: 'refs/pull/42/head' })
      );
    });

    it('cancels a superseded review on an excluded push and skips the merge-head read', async () => {
      enabledConfig({ excluded_base_branches: ['feature/widgets'] });
      mockFindActiveReviewsForPR.mockResolvedValue(['old-review']);
      mockCancelSupersededReviewsForPR.mockResolvedValue([
        {
          id: 'running-review',
          prevStatus: 'running',
          sessionId: 'session-running',
          latestActiveAttemptId: 'running-attempt',
          checkRunId: 555,
          headSha: 'old-sha',
          platform: 'github',
          platformProjectId: null,
          platformIntegrationId: 'integration-1',
        },
      ]);

      const response = await handlePullRequest(pullRequestPayload(), platformIntegration());

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ message: 'Skipped excluded branch' });
      expect(mockCancelSupersededReviewsForPR).toHaveBeenCalled();
      expect(mockCancelReview).toHaveBeenCalledWith(
        'running-review',
        'Superseded by new push',
        'running-attempt',
        'superseded'
      );
      expect(mockUpdateCheckRun).toHaveBeenCalledWith(
        '98765',
        'acme',
        'widgets',
        555,
        expect.objectContaining({ status: 'completed', conclusion: 'cancelled' }),
        'standard'
      );
      // An excluded merge head must not be re-pointed to a new SHA with a fresh check run.
      expect(mockResolveMergeHeadContent).not.toHaveBeenCalled();
      expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
    });

    it('reports the branch exclusion for a bot on an excluded branch and emits one event', async () => {
      enabledConfig({ excluded_base_branches: ['feature/widgets'] });

      const payload = pullRequestPayload();
      payload.pull_request.user.type = 'Bot';
      const response = await handlePullRequest(payload, platformIntegration());

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ message: 'Skipped excluded branch' });
      expect(mockLogBranchExclusionSkip).toHaveBeenCalledTimes(1);
      const [scope, exclusionScope] = mockLogBranchExclusionSkip.mock.calls[0] as [
        { repoFullName: string },
        string,
      ];
      expect(scope.repoFullName).toBe('acme/widgets');
      expect(exclusionScope).toBe('global');
      expect(JSON.stringify(mockLogBranchExclusionSkip.mock.calls)).not.toContain(
        'feature/widgets'
      );
      expect(mockCreateCodeReviewIfAbsent).not.toHaveBeenCalled();
    });
  });
});
