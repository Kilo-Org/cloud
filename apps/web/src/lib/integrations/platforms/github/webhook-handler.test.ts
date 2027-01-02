import { after, type NextRequest } from 'next/server';
import { captureException, captureMessage } from '@sentry/nextjs';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

const mockLogExceptInTest = jest.fn();

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/utils.server'),
  logExceptInTest: (...args: unknown[]) => mockLogExceptInTest(...args),
}));

const mockVerifyGitHubWebhookSignature = jest.fn(
  (_payload: string, _signature: string, _appType: string): 'valid' | 'invalid' | 'unconfigured' =>
    'valid'
);
const mockFindIntegrationByInstallationId = jest.fn();
const mockFindIntegrationRoutabilityByInstallationId = jest.fn();
const mockFindConnectedIntegrationByInstallationId = jest.fn();
const mockGetIntegrationForOrganization = jest.fn();
const mockLogWebhookEvent = jest.fn();
const mockUpdateWebhookEvent = jest.fn();
const STORED_WEBHOOK_EVENT = { id: 'we_1', createdAt: '2026-11-19T10:00:00.000Z' };
const mockHandlePullRequest = jest.fn();
const mockUpsertCliSessionPullRequestsFromWebhook = jest.fn();
const mockUpsertCliSessionPullRequestReviewFromWebhook = jest.fn();
const mockLinkStackedPullRequestsFromWebhook = jest.fn();
const mockHandleGitHubReviewCommentReply = jest.fn();
const mockHandleInstallationTargetRenamed = jest.fn();
const mockHandleRepositoryRenamed = jest.fn();
const mockRevokeStoredGitHubUserAuthorization = jest.fn();
const mockHandleInstallationDeleted = jest.fn();
const mockHandleInstallationSuspend = jest.fn();
const mockHandleInstallationUnsuspend = jest.fn();
const mockHandleInstallationRepositories = jest.fn();
const mockAssertGitHubInstallationRuntimeAuthorized = jest.fn();
const mockRevalidateGitHubInstallationRuntimeAuthorized = jest.fn();
const mockIsSharedGitHubInstallation = jest.fn();
const mockClaimSharedGitHubInstallationDelivery = jest.fn();
const mockCompleteSharedGitHubInstallationDelivery = jest.fn();
const mockReleaseSharedGitHubInstallationDelivery = jest.fn();
const mockMaterializeGitHubInstallationIdentity = jest.fn();
const mockObserveWatchPrWebhook = jest.fn();
const mockObservePrWebhook = jest.fn();
const mockResolveReviewRoutingIntegration = jest.fn();
const mockGetHealthyOrganizationIntegrationForInstallation = jest.fn();

jest.mock('@/lib/cloud-agent/watch-pr-webhook', () => ({
  observeWatchPrWebhook: (input: unknown) => mockObserveWatchPrWebhook(input),
}));
jest.mock('./pr-observations-webhook', () => ({
  observePrWebhook: (input: unknown) => mockObservePrWebhook(input),
}));

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  verifyGitHubWebhookSignature: (payload: string, signature: string, appType: string) =>
    mockVerifyGitHubWebhookSignature(payload, signature, appType),
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  findIntegrationByInstallationId: (
    platform: string,
    installationId: string | undefined,
    githubAppType?: string,
    options?: unknown
  ) =>
    options === undefined
      ? mockFindIntegrationByInstallationId(platform, installationId, githubAppType)
      : mockFindIntegrationByInstallationId(platform, installationId, githubAppType, options),
  findIntegrationRoutabilityByInstallationId: (
    platform: string,
    installationId: string | undefined,
    githubAppType?: string
  ) => mockFindIntegrationRoutabilityByInstallationId(platform, installationId, githubAppType),
  findConnectedIntegrationByInstallationId: (
    platform: string,
    installationId: string | undefined,
    githubAppType?: string
  ) => mockFindConnectedIntegrationByInstallationId(platform, installationId, githubAppType),
  getIntegrationForOrganization: (organizationId: string, platform: string) =>
    mockGetIntegrationForOrganization(organizationId, platform),
  getHealthyOrganizationIntegrationForInstallation: (
    organizationId: string,
    githubInstallationId: string
  ) => mockGetHealthyOrganizationIntegrationForInstallation(organizationId, githubInstallationId),
}));

jest.mock('@/lib/integrations/github/review-repository-assignments', () => ({
  resolveReviewRoutingIntegration: (integration: unknown, repositoryId: number) =>
    mockResolveReviewRoutingIntegration(integration, repositoryId),
}));

jest.mock('@/lib/integrations/db/webhook-events', () => ({
  logWebhookEvent: (data: unknown) => mockLogWebhookEvent(data),
  releaseWebhookEvent: jest.fn(),
  updateWebhookEvent: (eventId: string, updates: unknown) =>
    mockUpdateWebhookEvent(eventId, updates),
}));

jest.mock('@/lib/integrations/platforms/github/user-authorization', () => ({
  revokeStoredGitHubUserAuthorization: (githubUserId: string, appType: string, reason: string) =>
    mockRevokeStoredGitHubUserAuthorization(githubUserId, appType, reason),
}));

jest.mock('@/lib/integrations/github/runtime-authorization', () => ({
  GitHubRuntimeAuthorizationError: class GitHubRuntimeAuthorizationError extends Error {
    constructor(message: string) {
      super(message);
    }
  },
  assertGitHubInstallationRuntimeAuthorized: (
    installationId: string,
    appType: string,
    expectedIntegrationId?: string,
    purpose?: string,
    repositoryId?: number
  ) =>
    mockAssertGitHubInstallationRuntimeAuthorized(
      installationId,
      appType,
      expectedIntegrationId,
      purpose,
      repositoryId
    ),
  revalidateGitHubInstallationRuntimeAuthorized: (
    installationId: string,
    appType: string,
    expectedIntegrationId?: string,
    purpose?: string,
    repositoryId?: number
  ) =>
    mockRevalidateGitHubInstallationRuntimeAuthorized(
      installationId,
      appType,
      expectedIntegrationId,
      purpose,
      repositoryId
    ),
}));

jest.mock('@/lib/integrations/platforms/github/webhook-handlers', () => ({
  handleInstallationCreated: jest.fn(),
  handleInstallationDeleted: (payload: unknown, appType: string) =>
    mockHandleInstallationDeleted(payload, appType),
  handleInstallationRepositories: (payload: unknown, appType: string) =>
    mockHandleInstallationRepositories(payload, appType),
  handleInstallationSuspend: (payload: unknown, appType: string) =>
    mockHandleInstallationSuspend(payload, appType),
  handleInstallationUnsuspend: (payload: unknown, appType: string) =>
    mockHandleInstallationUnsuspend(payload, appType),
  handleInstallationTargetRenamed: (payload: unknown, appType: string) =>
    mockHandleInstallationTargetRenamed(payload, appType),
  handleRepositoryRenamed: (payload: unknown, appType: string) =>
    mockHandleRepositoryRenamed(payload, appType),
  handlePullRequest: (payload: unknown, platformIntegration: unknown) =>
    mockHandlePullRequest(payload, platformIntegration),
  upsertCliSessionPullRequestsFromWebhook: (payload: unknown, owner: unknown) =>
    mockUpsertCliSessionPullRequestsFromWebhook(payload, owner),
  upsertCliSessionPullRequestReviewFromWebhook: (payload: unknown, owner: unknown) =>
    mockUpsertCliSessionPullRequestReviewFromWebhook(payload, owner),
  linkStackedPullRequestsFromWebhook: (input: unknown) =>
    mockLinkStackedPullRequestsFromWebhook(input),
}));

jest.mock('@/lib/integrations/db/github-installations', () => ({
  isSharedGitHubInstallation: (installationId: string, appType: string) =>
    mockIsSharedGitHubInstallation(installationId, appType),
  claimGitHubInstallationDelivery: (input: unknown) =>
    mockClaimSharedGitHubInstallationDelivery(input),
  completeGitHubInstallationDelivery: (input: unknown) =>
    mockCompleteSharedGitHubInstallationDelivery(input),
  releaseGitHubInstallationDelivery: (input: unknown) =>
    mockReleaseSharedGitHubInstallationDelivery(input),
  materializeGitHubInstallationIdentity: (input: unknown) =>
    mockMaterializeGitHubInstallationIdentity(input),
}));

jest.mock('@/lib/code-reviews/review-memory/github-feedback', () => ({
  handleGitHubReviewCommentReply: (input: unknown) => mockHandleGitHubReviewCommentReply(input),
}));

jest.mock('next/server', () => {
  const actual = jest.requireActual('next/server');
  return {
    ...actual,
    after: jest.fn((fn: () => unknown) => fn()),
  };
});

import { handleGitHubWebhook, handleGitHubWebhookWithContext } from './webhook-handler';
import { PULL_REQUEST_UPSERT_ACTIONS } from './webhook-handlers/upsert-cli-session-pull-requests';
import { PULL_REQUEST_CODE_REVIEW_ACTIONS } from './webhook-handlers/pull-request-handler';
import { GitHubRuntimeAuthorizationError } from '@/lib/integrations/github/runtime-authorization';
import {
  getGitHubRuntimeAuthorizationScope,
  type GitHubRuntimeAuthorizationScope,
} from '@/lib/integrations/github/runtime-authorization-scope';
import { normalizeWatchPrEvent } from '@/lib/cloud-agent/watch-pr-events';

const integration = {
  id: 'pi_github',
  owned_by_organization_id: 'org_1',
  owned_by_user_id: null,
  platform_installation_id: '98765',
  github_app_type: 'standard',
  integration_status: 'active',
  suspended_at: null,
  auth_invalid_at: null,
  github_disconnected_at: null,
};

function signedGitHubRequest(eventType: string, payload: unknown): NextRequest {
  return new Request('https://app.example.com/api/webhooks/github', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-delivery': `delivery-${eventType}`,
      'x-github-event': eventType,
      'x-hub-signature-256': 'sha256=test',
    },
    body: JSON.stringify(payload),
  }) as NextRequest;
}

function pullRequestPayload(overrides: Record<string, unknown> = {}) {
  return {
    action: 'opened',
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

function reviewCommentPayload(overrides: Record<string, unknown> = {}) {
  return {
    action: 'created',
    installation: { id: 98765 },
    repository: {
      id: 123,
      name: 'widgets',
      full_name: 'acme/widgets',
      owner: { login: 'acme' },
    },
    comment: {
      id: 456,
      body: '@Kilo fix this',
      user: { login: 'alice' },
      html_url: 'https://github.com/acme/widgets/pull/42#discussion_r456',
      path: 'src/widget.ts',
      line: 10,
      diff_hunk: '@@ -1 +1 @@',
      author_association: 'MEMBER',
      in_reply_to_id: 123,
    },
    pull_request: {
      number: 42,
      title: 'Add widgets',
      html_url: 'https://github.com/acme/widgets/pull/42',
      user: { login: 'bob' },
      head: { sha: 'abc123', ref: 'feature/widgets' },
      base: { ref: 'main' },
    },
    ...overrides,
  };
}

function pullRequestReviewPayload(overrides: Record<string, unknown> = {}) {
  return {
    action: 'submitted',
    installation: { id: 98765 },
    review: { id: 9001, state: 'approved', user: { login: 'alice' } },
    pull_request: {
      number: 42,
      state: 'open',
      html_url: 'https://github.com/acme/widgets/pull/42',
      title: 'Add widgets',
      head: {
        sha: 'abc123',
        ref: 'feature/widgets',
        repo: {
          full_name: 'acme/widgets',
          clone_url: 'https://github.com/acme/widgets.git',
          html_url: 'https://github.com/acme/widgets',
        },
      },
    },
    repository: {
      id: 123,
      name: 'widgets',
      full_name: 'acme/widgets',
      owner: { login: 'acme' },
    },
    ...overrides,
  };
}

function issueCommentPayload(overrides: Record<string, unknown> = {}) {
  return {
    action: 'created',
    installation: { id: 98765 },
    repository: {
      id: 123,
      name: 'widgets',
      full_name: 'acme/widgets',
      owner: { login: 'acme' },
    },
    issue: {
      number: 7,
      title: 'Broken widget',
      pull_request: { url: 'https://api.github.com/repos/acme/widgets/pulls/7' },
    },
    comment: {
      id: 789,
      body: '@Kilo investigate this',
      user: { id: 111, login: 'alice', type: 'User' },
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
      html_url: 'https://github.com/acme/widgets/pull/7#issuecomment-789',
    },
    sender: { id: 111, login: 'alice', type: 'User' },
    ...overrides,
  };
}

async function waitForAfterTask() {
  await new Promise(resolve => setTimeout(resolve, 0));
}

describe('handleGitHubWebhook', () => {
  let now = Date.UTC(2026, 0, 1);

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(after).mockImplementation(task => {
      if (typeof task === 'function') void task();
    });
    mockAssertGitHubInstallationRuntimeAuthorized.mockReset();
    mockRevalidateGitHubInstallationRuntimeAuthorized.mockReset();
    mockRevalidateGitHubInstallationRuntimeAuthorized.mockResolvedValue(undefined);
    // Each test starts a fresh alarm window for the missing-secret report.
    now += 60_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockObserveWatchPrWebhook.mockResolvedValue(undefined);
    mockObservePrWebhook.mockResolvedValue(undefined);
    mockGetIntegrationForOrganization.mockResolvedValue(integration);
    mockVerifyGitHubWebhookSignature.mockReturnValue('valid');
    mockFindIntegrationByInstallationId.mockResolvedValue(integration);
    mockFindIntegrationRoutabilityByInstallationId.mockResolvedValue(integration);
    mockFindConnectedIntegrationByInstallationId.mockResolvedValue(integration);
    mockIsSharedGitHubInstallation.mockResolvedValue(false);
    mockClaimSharedGitHubInstallationDelivery.mockResolvedValue({
      status: 'claimed',
      githubInstallationId: 'canonical-installation',
    });
    mockLogWebhookEvent.mockResolvedValue({ event: STORED_WEBHOOK_EVENT, isDuplicate: false });
    mockUpdateWebhookEvent.mockResolvedValue(undefined);
    mockHandlePullRequest.mockResolvedValue(Response.json({ message: 'review queued' }));
    mockUpsertCliSessionPullRequestsFromWebhook.mockResolvedValue(1);
    mockUpsertCliSessionPullRequestReviewFromWebhook.mockResolvedValue(undefined);
    mockLinkStackedPullRequestsFromWebhook.mockResolvedValue(undefined);
    mockHandleGitHubReviewCommentReply.mockResolvedValue({
      recorded: false,
      reason: 'not-review-comment-reply',
    });
    mockHandleInstallationTargetRenamed.mockResolvedValue(
      Response.json({ message: 'Installation target updated' })
    );
    mockRevokeStoredGitHubUserAuthorization.mockResolvedValue({ kiloUserId: 'user_1' });
    mockHandleInstallationDeleted.mockResolvedValue(
      Response.json({ message: 'Installation removed' })
    );
    mockHandleInstallationSuspend.mockResolvedValue(
      Response.json({ message: 'Installation suspended' })
    );
    mockHandleInstallationUnsuspend.mockResolvedValue(
      Response.json({ message: 'Installation unsuspended' })
    );
    mockHandleInstallationRepositories.mockResolvedValue(
      Response.json({ message: 'Repositories updated' })
    );
    mockResolveReviewRoutingIntegration.mockResolvedValue({ status: 'workflow' });
  });

  it('defers passive observations off the response path for secondary-installation suppression', async () => {
    const payload = pullRequestReviewPayload();
    const watchStarted = Promise.withResolvers<void>();
    const watchDone = Promise.withResolvers<void>();
    const prStarted = Promise.withResolvers<void>();
    const prDone = Promise.withResolvers<void>();
    mockObserveWatchPrWebhook.mockImplementationOnce(() => {
      watchStarted.resolve();
      return watchDone.promise;
    });
    mockObservePrWebhook.mockImplementationOnce(() => {
      prStarted.resolve();
      return prDone.promise;
    });
    mockGetIntegrationForOrganization.mockResolvedValue({ ...integration, id: 'primary' });
    let settled = false;
    const pending = handleGitHubWebhook(
      signedGitHubRequest('pull_request_review', payload),
      'standard'
    ).then(response => {
      settled = true;
      return response;
    });
    await Promise.all([watchStarted.promise, prStarted.promise]);
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(true);
    expect(mockGetIntegrationForOrganization).toHaveBeenCalledWith('org_1', 'github');
    expect(mockObserveWatchPrWebhook).toHaveBeenCalledWith({
      eventType: 'pull_request_review',
      payload,
      deliveryId: 'delivery-pull_request_review',
      appType: 'standard',
    });
    expect(mockObservePrWebhook).toHaveBeenCalledWith({
      eventType: 'pull_request_review',
      payload,
      appType: 'standard',
    });
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledTimes(1);
    watchDone.resolve();
    prDone.resolve();
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: 'Event received' });
  });

  it('runs both observers and the integration lookup concurrently', async () => {
    const watchStarted = Promise.withResolvers<void>();
    const watchDone = Promise.withResolvers<void>();
    const prStarted = Promise.withResolvers<void>();
    const prDone = Promise.withResolvers<void>();
    const integrationStarted = Promise.withResolvers<void>();
    const integrationDone = Promise.withResolvers<typeof integration>();
    mockObserveWatchPrWebhook.mockImplementationOnce(() => {
      watchStarted.resolve();
      return watchDone.promise;
    });
    mockObservePrWebhook.mockImplementationOnce(() => {
      prStarted.resolve();
      return prDone.promise;
    });
    mockFindIntegrationByInstallationId.mockImplementationOnce(() => {
      integrationStarted.resolve();
      return integrationDone.promise;
    });
    const pending = handleGitHubWebhook(
      signedGitHubRequest('pull_request_review', pullRequestReviewPayload()),
      'standard'
    );
    await Promise.all([watchStarted.promise, prStarted.promise, integrationStarted.promise]);
    watchDone.resolve();
    prDone.resolve();
    integrationDone.resolve(integration);
    const response = await pending;
    expect(response.status).toBe(200);
  });

  it('keeps observers running after a rejected integration lookup without blocking the 500 response', async () => {
    const observerError = new Error('pr observation failed');
    const observerStarted = Promise.withResolvers<void>();
    const observerDone = Promise.withResolvers<void>();
    mockObservePrWebhook.mockImplementationOnce(() => {
      observerStarted.resolve();
      return observerDone.promise;
    });
    mockFindIntegrationByInstallationId.mockRejectedValueOnce(
      new Error('integration lookup failed')
    );
    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request_review', pullRequestReviewPayload()),
      'standard'
    );
    await observerStarted.promise;
    expect(response.status).toBe(500);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'integration lookup failed' }),
      expect.objectContaining({
        tags: expect.objectContaining({ source: 'github_webhook_handler' }),
      })
    );
    expect(captureException).not.toHaveBeenCalledWith(observerError, expect.anything());
    observerDone.reject(observerError);
    await waitForAfterTask();
    expect(captureException).toHaveBeenCalledWith(
      observerError,
      expect.objectContaining({
        tags: expect.objectContaining({ source: 'github_pr_observation' }),
      })
    );
  });

  it.each(['standard', 'lite'] as const)(
    'reports passive observation failures and continues core handling for the %s app',
    async appType => {
      const error = new Error('database unavailable');
      const payload = pullRequestPayload();
      mockObservePrWebhook.mockRejectedValueOnce(error);

      const response = await handleGitHubWebhook(
        signedGitHubRequest('pull_request', payload),
        appType
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ message: 'review queued' });
      expect(mockObservePrWebhook).toHaveBeenCalledWith({
        eventType: 'pull_request',
        payload,
        appType,
      });
      expect(captureException).toHaveBeenCalledTimes(1);
      expect(captureException).toHaveBeenCalledWith(error, {
        tags: {
          source: appType === 'lite' ? 'github_lite_pr_observation' : 'github_pr_observation',
          event: 'pull_request',
          delivery: 'delivery-pull_request',
          installation: '98765',
          action: 'opened',
        },
      });
      expect(mockFindIntegrationByInstallationId).toHaveBeenCalledWith('github', '98765', appType);
      expect(mockLogWebhookEvent).toHaveBeenCalledTimes(1);
      expect(mockHandlePullRequest).toHaveBeenCalledWith(payload, integration);
    }
  );

  it('passes the signed raw PR payload to watch normalization before legacy schema stripping', async () => {
    const headSha = 'a'.repeat(40);
    const baseSha = 'b'.repeat(40);
    const payload = pullRequestPayload({
      before: 'c'.repeat(40),
      pull_request: {
        ...pullRequestPayload().pull_request,
        updated_at: '2026-10-14T12:00:00Z',
        head: {
          sha: headSha,
          ref: 'feature/widgets',
          repo: { id: 123, full_name: 'acme/widgets' },
        },
        base: { sha: baseSha, ref: 'main', repo: { id: 123 } },
      },
    });
    mockObserveWatchPrWebhook.mockImplementationOnce(async ({ eventType, payload: rawPayload }) => {
      expect(normalizeWatchPrEvent(eventType, rawPayload)).toMatchObject({
        kind: 'pull_request',
        installationId: '98765',
        repositoryId: '123',
        headRepositoryId: '123',
        baseRepositoryId: '123',
        headSha,
        baseSha,
        before: 'c'.repeat(40),
      });
    });
    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', payload),
      'standard'
    );
    expect(response.status).toBe(200);
    expect(mockObserveWatchPrWebhook).toHaveBeenCalledWith(expect.objectContaining({ payload }));
  });

  it('continues legacy handling when durable watch projection fails', async () => {
    mockObserveWatchPrWebhook.mockRejectedValueOnce(new Error('projection database unavailable'));
    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'lite'
    );
    expect(response.status).toBe(200);
    expect(mockFindIntegrationByInstallationId).toHaveBeenCalled();
    expect(mockLogWebhookEvent).toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ source: 'github_lite_watch_pr_observation' }),
      })
    );
  });

  it('does not admit watch events before signature validation', async () => {
    mockVerifyGitHubWebhookSignature.mockReturnValue('invalid');
    expect(
      (
        await handleGitHubWebhook(
          signedGitHubRequest('pull_request', pullRequestPayload()),
          'standard'
        )
      ).status
    ).toBe(401);
    expect(mockObserveWatchPrWebhook).not.toHaveBeenCalled();
    expect(mockObservePrWebhook).not.toHaveBeenCalled();
  });

  it('still projects redelivered observations before a legacy duplicate short circuit', async () => {
    mockLogWebhookEvent.mockResolvedValue({ isDuplicate: true });
    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'standard'
    );
    expect(response.status).toBe(200);
    expect(mockObserveWatchPrWebhook).toHaveBeenCalledTimes(1);
    expect(mockHandlePullRequest).not.toHaveBeenCalled();
  });

  it('routes operational events to the selected workflow association despite shared installation state', async () => {
    mockIsSharedGitHubInstallation.mockResolvedValue(true);

    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: 'review queued',
    });
    expect(mockFindIntegrationByInstallationId).toHaveBeenCalled();
    expect(mockLogWebhookEvent).toHaveBeenCalled();
    expect(mockHandlePullRequest).toHaveBeenCalledTimes(1);
  });

  it('must not route an active sibling installation webhook to a disconnected tenant', async () => {
    const disconnected = {
      ...integration,
      integration_status: 'suspended',
      github_disconnected_at: '2026-09-14T00:00:00.000Z',
      suspended_by: 'local_disconnect',
    };
    mockFindIntegrationByInstallationId.mockResolvedValue(disconnected);
    mockGetIntegrationForOrganization.mockResolvedValue(disconnected);
    // The real unscoped runtime resolver succeeds on the remaining active sibling.
    mockAssertGitHubInstallationRuntimeAuthorized.mockResolvedValue(undefined);

    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'standard'
    );

    expect(response.status).toBe(200);
    expect({
      logged: mockLogWebhookEvent.mock.calls.length,
      dispatched: mockHandlePullRequest.mock.calls.length,
    }).toEqual({ logged: 0, dispatched: 0 });
    expect(mockAssertGitHubInstallationRuntimeAuthorized).not.toHaveBeenCalled();
  });

  it('validates deferred dispatch against the exact routed association', async () => {
    mockAssertGitHubInstallationRuntimeAuthorized.mockResolvedValue(undefined);

    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'standard'
    );

    expect(response.status).toBe(200);
    await waitForAfterTask();
    expect(mockAssertGitHubInstallationRuntimeAuthorized).toHaveBeenCalledTimes(1);
    expect(mockAssertGitHubInstallationRuntimeAuthorized).toHaveBeenCalledWith(
      '98765',
      'standard',
      'pi_github',
      'workflow',
      undefined
    );
    expect(mockRevalidateGitHubInstallationRuntimeAuthorized).toHaveBeenCalledTimes(1);
    expect(mockRevalidateGitHubInstallationRuntimeAuthorized).toHaveBeenCalledWith(
      '98765',
      'standard',
      'pi_github',
      'workflow',
      undefined
    );
  });

  it('revalidates deferred PR upserts and skips them when the association disconnects after receipt', async () => {
    mockAssertGitHubInstallationRuntimeAuthorized.mockResolvedValue(undefined);
    mockRevalidateGitHubInstallationRuntimeAuthorized.mockRejectedValueOnce(
      new GitHubRuntimeAuthorizationError()
    );

    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'standard'
    );

    expect(response.status).toBe(200);
    await waitForAfterTask();
    expect(mockAssertGitHubInstallationRuntimeAuthorized).toHaveBeenCalledTimes(1);
    expect(mockRevalidateGitHubInstallationRuntimeAuthorized).toHaveBeenCalledTimes(1);
    expect(mockRevalidateGitHubInstallationRuntimeAuthorized).toHaveBeenCalledWith(
      '98765',
      'standard',
      'pi_github',
      'workflow',
      undefined
    );
    expect(mockUpsertCliSessionPullRequestsFromWebhook).not.toHaveBeenCalled();
    expect(mockLinkStackedPullRequestsFromWebhook).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'code-review pull_request',
      request: () => signedGitHubRequest('pull_request', pullRequestPayload()),
      expectedAfterCallbacks: 3,
      deferredProbes: [
        'observeWatchPrWebhook',
        'observePrWebhook',
        'upsertPullRequests',
        'linkStackedPullRequests',
        'revalidateRuntimeAuthorized',
      ],
      syncProbes: ['assertRuntimeAuthorized', 'handlePullRequest'],
    },
    {
      name: 'upsert-only pull_request',
      request: () => signedGitHubRequest('pull_request', pullRequestPayload({ action: 'edited' })),
      expectedAfterCallbacks: 2,
      deferredProbes: [
        'observeWatchPrWebhook',
        'observePrWebhook',
        'upsertPullRequests',
        'linkStackedPullRequests',
        'revalidateRuntimeAuthorized',
      ],
      syncProbes: ['assertRuntimeAuthorized'],
    },
    {
      name: 'pull_request_review',
      request: () => signedGitHubRequest('pull_request_review', pullRequestReviewPayload()),
      expectedAfterCallbacks: 2,
      deferredProbes: [
        'observeWatchPrWebhook',
        'observePrWebhook',
        'upsertPullRequestReview',
        'revalidateRuntimeAuthorized',
      ],
      syncProbes: ['assertRuntimeAuthorized'],
    },
    {
      name: 'pull_request_review_comment reply',
      request: () => signedGitHubRequest('pull_request_review_comment', reviewCommentPayload()),
      expectedAfterCallbacks: 2,
      deferredProbes: [
        'observeWatchPrWebhook',
        'observePrWebhook',
        'handleReviewCommentReply',
        'revalidateRuntimeAuthorized',
      ],
      syncProbes: ['assertRuntimeAuthorized'],
    },
    {
      name: 'push',
      request: () =>
        signedGitHubRequest('push', {
          installation: { id: 98765 },
          ref: 'refs/heads/main',
          deleted: false,
          repository: { full_name: 'acme/widgets' },
        }),
      expectedAfterCallbacks: 1,
      deferredProbes: ['observeWatchPrWebhook', 'observePrWebhook'],
      syncProbes: [],
    },
  ])(
    'executes deferred $name callbacks inside the request authorization scope after the response settles',
    async ({ request, expectedAfterCallbacks, deferredProbes, syncProbes }) => {
      mockAssertGitHubInstallationRuntimeAuthorized.mockResolvedValue(undefined);
      const requestScopeRef: { current?: GitHubRuntimeAuthorizationScope } = {};
      const probes: Record<string, jest.Mock> = {
        observeWatchPrWebhook: mockObserveWatchPrWebhook,
        observePrWebhook: mockObservePrWebhook,
        handlePullRequest: mockHandlePullRequest,
        upsertPullRequests: mockUpsertCliSessionPullRequestsFromWebhook,
        linkStackedPullRequests: mockLinkStackedPullRequestsFromWebhook,
        upsertPullRequestReview: mockUpsertCliSessionPullRequestReviewFromWebhook,
        handleReviewCommentReply: mockHandleGitHubReviewCommentReply,
        assertRuntimeAuthorized: mockAssertGitHubInstallationRuntimeAuthorized,
        revalidateRuntimeAuthorized: mockRevalidateGitHubInstallationRuntimeAuthorized,
      };

      const originalFindIntegration = mockFindIntegrationByInstallationId.getMockImplementation();
      mockFindIntegrationByInstallationId.mockImplementation((...args: unknown[]) => {
        requestScopeRef.current = getGitHubRuntimeAuthorizationScope();
        return originalFindIntegration?.(...args);
      });
      const originalFindRoutability =
        mockFindIntegrationRoutabilityByInstallationId.getMockImplementation();
      mockFindIntegrationRoutabilityByInstallationId.mockImplementation((...args: unknown[]) => {
        requestScopeRef.current = getGitHubRuntimeAuthorizationScope();
        return originalFindRoutability?.(...args);
      });
      const scopeCalls: Record<string, Array<GitHubRuntimeAuthorizationScope | undefined>> = {};
      for (const [name, mock] of Object.entries(probes)) {
        const original = mock.getMockImplementation();
        mock.mockImplementation((...args: unknown[]) => {
          (scopeCalls[name] ??= []).push(getGitHubRuntimeAuthorizationScope());
          return original?.(...args);
        });
      }

      const afterCallbacks: Array<() => unknown> = [];
      jest.mocked(after).mockImplementation(task => {
        afterCallbacks.push(typeof task === 'function' ? task : () => task);
      });

      const response = await handleGitHubWebhook(request(), 'standard');
      expect(response.status).toBe(200);
      expect(requestScopeRef.current).toBeDefined();
      expect(getGitHubRuntimeAuthorizationScope()).toBeUndefined();
      expect(afterCallbacks).toHaveLength(expectedAfterCallbacks);

      for (const probe of syncProbes) {
        expect(scopeCalls[probe]?.length ?? 0).toBeGreaterThan(0);
      }
      for (const scope of Object.values(scopeCalls).flat()) {
        expect(scope).toBe(requestScopeRef.current);
      }

      const callsBeforeCallbacks = Object.fromEntries(
        Object.entries(probes).map(([name, mock]) => [name, mock.mock.calls.length])
      );
      for (const callback of afterCallbacks) {
        await callback();
      }

      for (const scope of Object.values(scopeCalls).flat()) {
        expect(scope).toBe(requestScopeRef.current);
      }
      for (const probe of deferredProbes) {
        expect(probes[probe].mock.calls.length).toBeGreaterThan(callsBeforeCallbacks[probe]);
      }
      expect(getGitHubRuntimeAuthorizationScope()).toBeUndefined();
    }
  );

  it('runs the PR cache upsert and stack linking after a stacked delivery', async () => {
    const payload = pullRequestPayload({
      action: 'stacked',
      stack: { number: 3, position: 2, size: 2 },
    });

    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', payload),
      'standard'
    );

    expect(response.status).toBe(200);
    await waitForAfterTask();
    expect(mockUpsertCliSessionPullRequestsFromWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'stacked' }),
      { kind: 'organization', organizationId: 'org_1' }
    );
    expect(mockLinkStackedPullRequestsFromWebhook).toHaveBeenCalledWith({
      payload: expect.objectContaining({ action: 'stacked' }),
      owner: { kind: 'organization', organizationId: 'org_1' },
      installationId: '98765',
      appType: 'standard',
    });
  });

  it('routes installation_target renamed events through authoritative login synchronization', async () => {
    const payload = {
      action: 'renamed',
      installation: { id: 98765 },
      account: { id: 123, login: 'renamed-owner' },
      changes: { login: { from: 'old-owner' } },
      target_type: 'User',
    };

    const response = await handleGitHubWebhook(
      signedGitHubRequest('installation_target', payload),
      'lite'
    );

    expect(response.status).toBe(200);
    expect(mockHandleInstallationTargetRenamed).toHaveBeenCalledWith(
      expect.objectContaining(payload),
      'lite'
    );
    expect(mockUpdateWebhookEvent).toHaveBeenCalledWith(
      STORED_WEBHOOK_EVENT,
      expect.objectContaining({ handlers_triggered: ['installation_target_renamed'] })
    );
  });

  it('retries installation_target synchronization after a transient handler failure', async () => {
    const payload = {
      action: 'renamed',
      installation: { id: 98765 },
      account: { id: 123, login: 'renamed-owner' },
      changes: { login: { from: 'old-owner' } },
      target_type: 'User',
    };
    mockHandleInstallationTargetRenamed
      .mockRejectedValueOnce(new Error('temporary GitHub failure'))
      .mockResolvedValueOnce(Response.json({ message: 'Installation target updated' }));

    const firstResponse = await handleGitHubWebhook(
      signedGitHubRequest('installation_target', payload),
      'standard'
    );
    const retriedResponse = await handleGitHubWebhook(
      signedGitHubRequest('installation_target', payload),
      'standard'
    );

    expect(firstResponse.status).toBe(500);
    expect(retriedResponse.status).toBe(200);
    expect(mockHandleInstallationTargetRenamed).toHaveBeenCalledTimes(2);
    expect(mockLogWebhookEvent).toHaveBeenCalledTimes(1);
  });

  it('safely revalidates identity before acknowledging duplicate rename deliveries', async () => {
    mockLogWebhookEvent.mockResolvedValue({ isDuplicate: true });

    const response = await handleGitHubWebhook(
      signedGitHubRequest('installation_target', {
        action: 'renamed',
        installation: { id: 98765 },
        account: { id: 123, login: 'renamed-owner' },
        changes: { login: { from: 'old-owner' } },
        target_type: 'User',
      }),
      'standard'
    );

    expect(await response.json()).toEqual({ message: 'Duplicate event' });
    expect(mockHandleInstallationTargetRenamed).toHaveBeenCalledTimes(1);
  });

  it('revokes user authorization without requiring an installation payload', async () => {
    const response = await handleGitHubWebhook(
      signedGitHubRequest('github_app_authorization', {
        action: 'revoked',
        sender: { id: 123, login: 'octocat' },
      }),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(mockRevokeStoredGitHubUserAuthorization).toHaveBeenCalledWith(
      '123',
      'standard',
      'revoked'
    );
    expect(mockFindIntegrationByInstallationId).not.toHaveBeenCalled();
  });

  it('scopes the integration lookup to the webhook app type', async () => {
    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'lite'
    );

    expect(response.status).toBe(200);
    expect(mockFindIntegrationByInstallationId).toHaveBeenCalledWith('github', '98765', 'lite');
  });

  it('routes an assigned repository review to the sub-organization once', async () => {
    const workflow = { ...integration, github_installation_id: 'canonical-installation' };
    const child = {
      ...integration,
      id: 'pi_child',
      owned_by_organization_id: 'org_child',
      github_installation_id: 'canonical-installation',
      github_connection_role: 'agent_only',
    };
    mockFindIntegrationByInstallationId.mockResolvedValue(workflow);
    mockGetIntegrationForOrganization.mockResolvedValue(workflow);
    mockResolveReviewRoutingIntegration.mockResolvedValue({
      status: 'assigned',
      integration: child,
    });
    mockAssertGitHubInstallationRuntimeAuthorized.mockResolvedValue(undefined);

    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(mockResolveReviewRoutingIntegration).toHaveBeenCalledWith(workflow, 123);
    expect(mockAssertGitHubInstallationRuntimeAuthorized).toHaveBeenCalledWith(
      '98765',
      'standard',
      'pi_child',
      'code_review',
      123
    );
    expect(mockHandlePullRequest).toHaveBeenCalledTimes(1);
    expect(mockHandlePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'opened' }),
      child
    );
  });

  it('skips an assigned repository review when the assigned organization has no connection', async () => {
    const workflow = { ...integration, github_installation_id: 'canonical-installation' };
    mockFindIntegrationByInstallationId.mockResolvedValue(workflow);
    mockGetIntegrationForOrganization.mockResolvedValue(workflow);
    mockResolveReviewRoutingIntegration.mockResolvedValue({ status: 'unavailable' });

    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(mockHandlePullRequest).not.toHaveBeenCalled();
  });

  it.each(['labeled', 'unlabeled', 'review_requested', 'assigned'])(
    'skips no-op pull_request %s deliveries without logging or dispatching',
    async action => {
      const payload = pullRequestPayload({ action });

      const response = await handleGitHubWebhook(
        signedGitHubRequest('pull_request', payload),
        'standard'
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ message: 'Event received' });
      expect(mockObserveWatchPrWebhook).toHaveBeenCalledWith({
        eventType: 'pull_request',
        payload,
        deliveryId: 'delivery-pull_request',
        appType: 'standard',
      });
      expect(mockObservePrWebhook).toHaveBeenCalledWith({
        eventType: 'pull_request',
        payload,
        appType: 'standard',
      });
      expect(mockLogWebhookEvent).not.toHaveBeenCalled();
      expect(after).toHaveBeenCalledTimes(1);
      expect(mockGetIntegrationForOrganization).not.toHaveBeenCalled();
      expect(mockResolveReviewRoutingIntegration).not.toHaveBeenCalled();
      expect(mockHandlePullRequest).not.toHaveBeenCalled();
      expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
    }
  );

  it('still rejects malformed pull_request payloads without logging or dispatching', async () => {
    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload({ pull_request: { number: 42 } })),
      'standard'
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid payload' });
    expect(mockObserveWatchPrWebhook).toHaveBeenCalledTimes(1);
    expect(mockObservePrWebhook).toHaveBeenCalledTimes(1);
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledTimes(1);
    expect(mockGetIntegrationForOrganization).not.toHaveBeenCalled();
    expect(mockResolveReviewRoutingIntegration).not.toHaveBeenCalled();
    expect(mockHandlePullRequest).not.toHaveBeenCalled();
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
    expect(captureMessage).toHaveBeenCalledWith(
      'Invalid GitHub webhook payload structure',
      expect.objectContaining({
        level: 'error',
        tags: { source: 'github_webhook_validation', event: 'pull_request' },
      })
    );
  });

  it.each([
    { action: 'edited', linksStack: true },
    { action: 'converted_to_draft', linksStack: true },
    { action: 'stacked', linksStack: true },
    { action: 'closed', linksStack: false },
  ])(
    'runs only the deferred upsert for handled non-review pull_request $action',
    async ({ action, linksStack }) => {
      const payload = pullRequestPayload({
        action,
        ...(action === 'stacked' ? { stack: { number: 3, position: 2, size: 2 } } : {}),
      });

      const response = await handleGitHubWebhook(
        signedGitHubRequest('pull_request', payload),
        'standard'
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ message: 'Event received' });
      await waitForAfterTask();
      expect(mockLogWebhookEvent).toHaveBeenCalledTimes(1);
      expect(mockResolveReviewRoutingIntegration).not.toHaveBeenCalled();
      expect(mockHandlePullRequest).not.toHaveBeenCalled();
      expect(mockUpsertCliSessionPullRequestsFromWebhook).toHaveBeenCalledWith(
        expect.objectContaining({ action }),
        { kind: 'organization', organizationId: 'org_1' }
      );
      if (linksStack) {
        expect(mockLinkStackedPullRequestsFromWebhook).toHaveBeenCalledWith({
          payload: expect.objectContaining({ action }),
          owner: { kind: 'organization', organizationId: 'org_1' },
          installationId: '98765',
          appType: 'standard',
        });
      } else {
        expect(mockLinkStackedPullRequestsFromWebhook).not.toHaveBeenCalled();
      }
      expect(mockUpdateWebhookEvent).toHaveBeenCalledWith(
        STORED_WEBHOOK_EVENT,
        expect.objectContaining({
          processed: true,
          handlers_triggered: ['cli_session_pr_upsert'],
          errors: null,
        })
      );
    }
  );

  it.each(['edited', 'closed'])(
    'skips logging and deferred dispatch for a secondary installation on pull_request %s',
    async action => {
      mockGetIntegrationForOrganization.mockResolvedValue({ ...integration, id: 'primary' });

      const response = await handleGitHubWebhook(
        signedGitHubRequest('pull_request', pullRequestPayload({ action })),
        'standard'
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ message: 'Event received' });
      await waitForAfterTask();
      expect(mockLogWebhookEvent).not.toHaveBeenCalled();
      expect(after).toHaveBeenCalledTimes(1);
      expect(mockUpsertCliSessionPullRequestsFromWebhook).not.toHaveBeenCalled();
      expect(mockLinkStackedPullRequestsFromWebhook).not.toHaveBeenCalled();
      expect(mockResolveReviewRoutingIntegration).not.toHaveBeenCalled();
      expect(mockHandlePullRequest).not.toHaveBeenCalled();
      expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
    }
  );

  it('keeps pull_request webhooks on the code review path', async () => {
    const payload = pullRequestPayload();
    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', payload),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(mockHandlePullRequest).toHaveBeenCalledWith(
      expect.objectContaining(payload),
      integration
    );
    await waitForAfterTask();
    expect(mockUpdateWebhookEvent).toHaveBeenCalledWith(
      STORED_WEBHOOK_EVENT,
      expect.objectContaining({ handlers_triggered: ['code_review', 'cli_session_pr_upsert'] })
    );
  });

  it('defers marking a code-review pull_request webhook processed until after the response', async () => {
    const payload = pullRequestPayload();
    const afterCallbacks: Array<() => unknown> = [];
    jest.mocked(after).mockImplementation(task => {
      afterCallbacks.push(typeof task === 'function' ? task : () => task);
    });

    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', payload),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: 'review queued' });
    expect(mockHandlePullRequest).toHaveBeenCalledTimes(1);
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
    expect(afterCallbacks).toHaveLength(3);

    for (const callback of afterCallbacks) {
      await callback();
    }

    expect(mockUpdateWebhookEvent).toHaveBeenCalledWith(
      STORED_WEBHOOK_EVENT,
      expect.objectContaining({
        processed: true,
        handlers_triggered: ['code_review', 'cli_session_pr_upsert'],
        errors: null,
      })
    );
  });

  it('looks up the primary organization integration while runtime authorization is pending for review events', async () => {
    const authorization = Promise.withResolvers<void>();
    const lookupStarted = Promise.withResolvers<void>();
    mockAssertGitHubInstallationRuntimeAuthorized.mockImplementationOnce(
      () => authorization.promise
    );
    mockGetIntegrationForOrganization.mockImplementationOnce(() => {
      lookupStarted.resolve();
      return Promise.resolve(integration);
    });

    const pending = handleGitHubWebhook(
      signedGitHubRequest('pull_request_review', pullRequestReviewPayload()),
      'standard'
    );
    await lookupStarted.promise;
    authorization.resolve();

    const response = await pending;
    expect(response.status).toBe(200);
    expect(mockGetIntegrationForOrganization).toHaveBeenCalledWith('org_1', 'github');
    await waitForAfterTask();
  });

  it.each([
    { ref: 'refs/heads/main', deleted: false },
    { ref: 'refs/heads/feature', deleted: false },
    { ref: 'refs/tags/v1', deleted: false },
    { ref: 'refs/heads/main', deleted: true },
  ])('acknowledges push $ref (deleted=$deleted) without scheduling builds', async push => {
    const response = await handleGitHubWebhook(
      signedGitHubRequest('push', {
        ...push,
        installation: { id: 98765 },
        repository: { full_name: 'acme/widgets' },
      }),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: 'Event received' });
    expect(after).toHaveBeenCalledTimes(1);
    expect(mockHandlePullRequest).not.toHaveBeenCalled();
    expect(mockFindIntegrationRoutabilityByInstallationId).toHaveBeenCalledWith(
      'github',
      '98765',
      'standard'
    );
    expect(mockFindIntegrationByInstallationId).not.toHaveBeenCalled();
    expect(mockAssertGitHubInstallationRuntimeAuthorized).not.toHaveBeenCalled();
  });

  it('still rejects malformed push payloads after full lookup and runtime authorization', async () => {
    const response = await handleGitHubWebhook(
      signedGitHubRequest('push', { installation: { id: 98765 }, ref: 'refs/heads/main' }),
      'standard'
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid push event payload' });
    expect(after).toHaveBeenCalledTimes(1);
    expect(mockFindIntegrationByInstallationId).toHaveBeenCalledWith('github', '98765', 'standard');
    expect(mockFindIntegrationRoutabilityByInstallationId).not.toHaveBeenCalled();
    expect(mockAssertGitHubInstallationRuntimeAuthorized).toHaveBeenCalledTimes(1);
  });

  it('still rejects unauthenticated pushes without scheduling work', async () => {
    mockVerifyGitHubWebhookSignature.mockReturnValue('invalid');

    const response = await handleGitHubWebhook(
      signedGitHubRequest('push', {
        installation: { id: 98765 },
        ref: 'refs/heads/main',
        repository: { full_name: 'acme/widgets' },
      }),
      'standard'
    );

    expect(response.status).toBe(401);
    expect(after).not.toHaveBeenCalled();
    expect(mockFindIntegrationByInstallationId).not.toHaveBeenCalled();
    expect(mockFindIntegrationRoutabilityByInstallationId).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'branch push',
      payload: {
        installation: { id: 98765 },
        ref: 'refs/heads/main',
        deleted: false,
        repository: { full_name: 'acme/widgets' },
      },
    },
    {
      name: 'tag push',
      payload: {
        installation: { id: 98765 },
        ref: 'refs/tags/v1',
        deleted: false,
        repository: { full_name: 'acme/widgets' },
      },
    },
    {
      name: 'deleted push',
      payload: {
        installation: { id: 98765 },
        ref: 'refs/heads/main',
        deleted: true,
        repository: { full_name: 'acme/widgets' },
      },
    },
  ])(
    'acknowledges $name without runtime authorization, a primary organization lookup, or a full integration fetch',
    async ({ payload }) => {
      mockGetIntegrationForOrganization.mockRejectedValue(
        new Error('primary organization lookup must not run')
      );
      mockAssertGitHubInstallationRuntimeAuthorized.mockRejectedValue(
        new Error('runtime authorization must not run')
      );

      const result = await handleGitHubWebhookWithContext(
        signedGitHubRequest('push', payload),
        'standard'
      );

      expect(result.response.status).toBe(200);
      expect(await result.response.json()).toEqual({ message: 'Event received' });
      expect(result.runtimeAuthorization).toBe('unchecked');
      expect(mockAssertGitHubInstallationRuntimeAuthorized).not.toHaveBeenCalled();
      expect(mockGetIntegrationForOrganization).not.toHaveBeenCalled();
      expect(mockFindIntegrationRoutabilityByInstallationId).toHaveBeenCalledWith(
        'github',
        '98765',
        'standard'
      );
      expect(mockFindIntegrationByInstallationId).not.toHaveBeenCalled();
    }
  );

  it('acknowledges issue_comment without a primary organization lookup after runtime authorization', async () => {
    mockGetIntegrationForOrganization.mockRejectedValue(
      new Error('primary organization lookup must not run')
    );

    const result = await handleGitHubWebhookWithContext(
      signedGitHubRequest('issue_comment', issueCommentPayload()),
      'standard'
    );

    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({ message: 'Event received' });
    expect(result.runtimeAuthorization).toBe('authorized');
    expect(mockAssertGitHubInstallationRuntimeAuthorized).toHaveBeenCalledTimes(1);
    expect(mockAssertGitHubInstallationRuntimeAuthorized).toHaveBeenCalledWith(
      '98765',
      'standard',
      'pi_github',
      'workflow',
      undefined
    );
    expect(mockGetIntegrationForOrganization).not.toHaveBeenCalled();
    expect(mockFindIntegrationByInstallationId).toHaveBeenCalledWith('github', '98765', 'standard');
    expect(mockFindIntegrationRoutabilityByInstallationId).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'check_run', eventType: 'check_run', payload: { installation: { id: 98765 } } },
    { name: 'status', eventType: 'status', payload: { installation: { id: 98765 } } },
    {
      name: 'pull_request_review_thread',
      eventType: 'pull_request_review_thread',
      payload: { installation: { id: 98765 } },
    },
    {
      name: 'deployment_status',
      eventType: 'deployment_status',
      payload: { installation: { id: 98765 } },
    },
  ])(
    'acknowledges non-dispatching $name without runtime authorization or a primary organization lookup',
    async ({ eventType, payload }) => {
      mockGetIntegrationForOrganization.mockRejectedValue(
        new Error('primary organization lookup must not run')
      );

      const result = await handleGitHubWebhookWithContext(
        signedGitHubRequest(eventType, payload),
        'standard'
      );

      expect(result.response.status).toBe(200);
      expect(await result.response.json()).toEqual({ message: 'Event received' });
      expect(result.runtimeAuthorization).toBe('unchecked');
      expect(mockAssertGitHubInstallationRuntimeAuthorized).not.toHaveBeenCalled();
      expect(mockGetIntegrationForOrganization).not.toHaveBeenCalled();
      expect(mockFindIntegrationRoutabilityByInstallationId).toHaveBeenCalledWith(
        'github',
        '98765',
        'standard'
      );
      expect(mockFindIntegrationByInstallationId).not.toHaveBeenCalled();
    }
  );

  it('rejects a malformed push for a primary installation and suppresses one for a secondary', async () => {
    const payload = { installation: { id: 98765 }, ref: 'refs/heads/main' };

    const primary = await handleGitHubWebhookWithContext(
      signedGitHubRequest('push', payload),
      'standard'
    );
    expect(primary.response.status).toBe(400);
    expect(await primary.response.json()).toEqual({ error: 'Invalid push event payload' });
    expect(primary.runtimeAuthorization).toBe('authorized');
    expect(mockGetIntegrationForOrganization).toHaveBeenCalledTimes(1);
    expect(mockFindIntegrationByInstallationId).toHaveBeenCalledWith('github', '98765', 'standard');
    expect(mockFindIntegrationRoutabilityByInstallationId).not.toHaveBeenCalled();

    mockGetIntegrationForOrganization.mockClear();
    mockGetIntegrationForOrganization.mockResolvedValue({ ...integration, id: 'primary' });
    const secondary = await handleGitHubWebhookWithContext(
      signedGitHubRequest('push', payload),
      'standard'
    );
    expect(secondary.response.status).toBe(200);
    expect(await secondary.response.json()).toEqual({ message: 'Event received' });
    expect(secondary.runtimeAuthorization).toBe('authorized');
    expect(mockGetIntegrationForOrganization).toHaveBeenCalledTimes(1);
  });

  it('acknowledges a valid push without running synchronous runtime authorization', async () => {
    mockAssertGitHubInstallationRuntimeAuthorized.mockRejectedValueOnce(
      new GitHubRuntimeAuthorizationError('disconnected')
    );
    const result = await handleGitHubWebhookWithContext(
      signedGitHubRequest('push', {
        installation: { id: 98765 },
        ref: 'refs/heads/main',
        deleted: false,
        repository: { full_name: 'acme/widgets' },
      }),
      'standard'
    );

    expect(result.response.status).toBe(200);
    expect(result.runtimeAuthorization).toBe('unchecked');
    expect(await result.response.json()).toEqual({ message: 'Event received' });
    expect(mockAssertGitHubInstallationRuntimeAuthorized).not.toHaveBeenCalled();
    expect(mockGetIntegrationForOrganization).not.toHaveBeenCalled();
  });

  it('returns 200 for a missing integration and 200 unavailable for an unhealthy integration on acknowledge-only events', async () => {
    mockFindIntegrationRoutabilityByInstallationId.mockResolvedValueOnce(null);
    const missing = await handleGitHubWebhookWithContext(
      signedGitHubRequest('push', {
        installation: { id: 98765 },
        ref: 'refs/heads/main',
        deleted: false,
        repository: { full_name: 'acme/widgets' },
      }),
      'standard'
    );
    expect(missing.response.status).toBe(200);
    expect(await missing.response.json()).toEqual({ message: 'Integration not found' });

    mockFindIntegrationRoutabilityByInstallationId.mockResolvedValueOnce({
      ...integration,
      integration_status: 'suspended',
      suspended_at: '2026-01-01T00:00:00.000Z',
    });
    const unhealthy = await handleGitHubWebhookWithContext(
      signedGitHubRequest('check_run', { installation: { id: 98765 } }),
      'standard'
    );
    expect(unhealthy.response.status).toBe(200);
    expect(await unhealthy.response.json()).toEqual({ message: 'Integration unavailable' });
    expect(unhealthy.runtimeAuthorization).toBe('unchecked');
    expect(mockAssertGitHubInstallationRuntimeAuthorized).not.toHaveBeenCalled();
    expect(mockFindIntegrationByInstallationId).not.toHaveBeenCalled();
  });

  it('returns 200 for an unknown uninstalled installation on authorized events', async () => {
    mockFindIntegrationByInstallationId.mockResolvedValueOnce(null);
    const result = await handleGitHubWebhookWithContext(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'standard'
    );
    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({ message: 'Integration not found' });
    expect(mockFindIntegrationByInstallationId).toHaveBeenCalledWith('github', '98765', 'standard');
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(mockAssertGitHubInstallationRuntimeAuthorized).not.toHaveBeenCalled();
  });

  it('rejects an unknown installation when the webhook signature is invalid', async () => {
    mockVerifyGitHubWebhookSignature.mockReturnValue('invalid');
    const result = await handleGitHubWebhookWithContext(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'standard'
    );
    expect(result.response.status).toBe(401);
    expect(await result.response.text()).toBe('Unauthorized');
    expect(mockFindIntegrationByInstallationId).not.toHaveBeenCalled();
    expect(mockFindIntegrationRoutabilityByInstallationId).not.toHaveBeenCalled();
  });

  it('returns 500 when runtime authorization errors for a malformed push', async () => {
    mockAssertGitHubInstallationRuntimeAuthorized.mockRejectedValueOnce(
      new Error('database unavailable')
    );
    const result = await handleGitHubWebhookWithContext(
      signedGitHubRequest('push', { installation: { id: 98765 }, ref: 'refs/heads/main' }),
      'standard'
    );

    expect(result.response.status).toBe(500);
    expect(mockGetIntegrationForOrganization).not.toHaveBeenCalled();
  });

  it('refuses every delivery and reports the configuration error when the app secret is absent', async () => {
    mockVerifyGitHubWebhookSignature.mockReturnValue('unconfigured');

    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'lite'
    );

    expect(response.status).toBe(401);
    expect(await response.text()).toBe('Unauthorized');
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: 'github_lite_webhook_signature', app: 'lite' },
    });
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(mockFindIntegrationByInstallationId).not.toHaveBeenCalled();
    expect(mockHandlePullRequest).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
  });

  it('returns the same refusal for a missing secret and a bad signature', async () => {
    mockVerifyGitHubWebhookSignature.mockReturnValue('unconfigured');
    const unconfigured = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'standard'
    );

    mockVerifyGitHubWebhookSignature.mockReturnValue('invalid');
    const invalid = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'standard'
    );

    expect(unconfigured.status).toBe(invalid.status);
    expect(await unconfigured.text()).toBe(await invalid.text());
  });

  it('reports the absent app secret once a minute while refusing every delivery', async () => {
    mockVerifyGitHubWebhookSignature.mockReturnValue('unconfigured');

    const first = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'standard'
    );
    const second = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'standard'
    );

    expect(first.status).toBe(401);
    expect(second.status).toBe(401);
    expect(captureException).toHaveBeenCalledTimes(1);

    now += 60_000;
    const third = await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'standard'
    );

    expect(third.status).toBe(401);
    expect(captureException).toHaveBeenCalledTimes(2);
  });

  it('keeps a separate alarm window per app type', async () => {
    mockVerifyGitHubWebhookSignature.mockReturnValue('unconfigured');

    await handleGitHubWebhook(signedGitHubRequest('pull_request', pullRequestPayload()), 'lite');
    await handleGitHubWebhook(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'standard'
    );

    expect(captureException).toHaveBeenCalledTimes(2);
    expect(captureException).toHaveBeenNthCalledWith(1, expect.any(Error), {
      tags: { source: 'github_lite_webhook_signature', app: 'lite' },
    });
    expect(captureException).toHaveBeenNthCalledWith(2, expect.any(Error), {
      tags: { source: 'github_webhook_signature', app: 'standard' },
    });
  });

  it.each([
    { name: 'top-level comment', in_reply_to_id: null },
    { name: 'comment with no reply target', in_reply_to_id: undefined },
  ])(
    'skips logging and dispatch for a non-reply pull_request_review_comment ($name)',
    async ({ in_reply_to_id }) => {
      const base = reviewCommentPayload();
      const payload = {
        ...base,
        comment: { ...base.comment, in_reply_to_id },
      };

      const result = await handleGitHubWebhookWithContext(
        signedGitHubRequest('pull_request_review_comment', payload),
        'standard'
      );

      expect(result.response.status).toBe(200);
      expect(await result.response.json()).toEqual({ message: 'Event received' });
      expect(result.runtimeAuthorization).toBe('authorized');
      expect(mockLogWebhookEvent).not.toHaveBeenCalled();
      expect(after).toHaveBeenCalledTimes(1);
      expect(mockResolveReviewRoutingIntegration).not.toHaveBeenCalled();
      expect(mockHandleGitHubReviewCommentReply).not.toHaveBeenCalled();
      expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
    }
  );

  it('skips logging and dispatch for a Kilo bot pull_request_review_comment reply', async () => {
    const base = reviewCommentPayload();
    const payload = {
      ...base,
      comment: { ...base.comment, user: { login: 'kilo-code-bot[bot]' } },
    };

    const result = await handleGitHubWebhookWithContext(
      signedGitHubRequest('pull_request_review_comment', payload),
      'standard'
    );

    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({ message: 'Event received' });
    expect(result.runtimeAuthorization).toBe('authorized');
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledTimes(1);
    expect(mockResolveReviewRoutingIntegration).not.toHaveBeenCalled();
    expect(mockHandleGitHubReviewCommentReply).not.toHaveBeenCalled();
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
  });

  it('routes pull_request_review_comment created events to review memory feedback', async () => {
    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request_review_comment', reviewCommentPayload()),
      'standard'
    );

    expect(response.status).toBe(200);
    await waitForAfterTask();
    expect(mockHandlePullRequest).not.toHaveBeenCalled();
    expect(mockHandleGitHubReviewCommentReply).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ action: 'created' }),
        integration,
      })
    );
    expect(mockUpdateWebhookEvent).toHaveBeenCalledWith(
      STORED_WEBHOOK_EVENT,
      expect.objectContaining({ handlers_triggered: [] })
    );
  });

  it('skips deferred GitHub work when the association disconnects after receipt', async () => {
    mockAssertGitHubInstallationRuntimeAuthorized.mockResolvedValue(undefined);
    mockRevalidateGitHubInstallationRuntimeAuthorized.mockRejectedValueOnce(
      new GitHubRuntimeAuthorizationError()
    );

    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request_review_comment', reviewCommentPayload()),
      'standard'
    );

    expect(response.status).toBe(200);
    await waitForAfterTask();
    expect(mockAssertGitHubInstallationRuntimeAuthorized).toHaveBeenCalledTimes(1);
    expect(mockRevalidateGitHubInstallationRuntimeAuthorized).toHaveBeenCalledTimes(1);
    expect(mockHandleGitHubReviewCommentReply).not.toHaveBeenCalled();
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
  });

  it('returns 500 when the runtime availability query fails unexpectedly', async () => {
    mockAssertGitHubInstallationRuntimeAuthorized.mockRejectedValueOnce(
      new Error('database unavailable')
    );
    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request_review_comment', reviewCommentPayload()),
      'standard'
    );
    expect(response.status).toBe(500);
  });

  it('captures the 500 path with safe delivery tags and no payload or secret', async () => {
    mockAssertGitHubInstallationRuntimeAuthorized.mockRejectedValueOnce(
      new Error('database unavailable')
    );
    const payload = reviewCommentPayload({
      comment: {
        id: 456,
        body: 'secret-payload-marker',
        diff_hunk: '@@ -1 +1 @@ secret-payload-marker',
      },
    });

    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request_review_comment', payload),
      'standard'
    );

    expect(response.status).toBe(500);
    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({
          source: 'github_webhook_handler',
          event: 'pull_request_review_comment',
          delivery: 'delivery-pull_request_review_comment',
          installation: '98765',
          action: 'created',
        }),
      })
    );

    const captured = JSON.stringify(jest.mocked(captureException).mock.calls);
    expect(captured).not.toContain('secret-payload-marker');
    expect(captured).not.toContain('sha256=test');
    expect(captured).not.toContain('x-hub-signature-256');
    expect(captured).not.toContain('x-github-delivery');
  });

  it('logs review memory feedback only when it records feedback', async () => {
    mockHandleGitHubReviewCommentReply.mockResolvedValueOnce({ recorded: true, eventId: 'evt_1' });

    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request_review_comment', reviewCommentPayload()),
      'standard'
    );

    expect(response.status).toBe(200);
    await waitForAfterTask();
    expect(mockUpdateWebhookEvent).toHaveBeenCalledWith(
      STORED_WEBHOOK_EVENT,
      expect.objectContaining({
        handlers_triggered: ['review_memory_feedback'],
      })
    );
  });

  it('logs a review memory GitHub IP allow-list denial without reporting it as an error', async () => {
    const denial = Object.assign(
      new Error(
        'Although you appear to have the correct authorization credentials, the `acme` organization has an IP allow list enabled, and 192.0.2.1 is not permitted.'
      ),
      { status: 403 }
    );
    mockHandleGitHubReviewCommentReply.mockRejectedValueOnce(denial);

    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request_review_comment', reviewCommentPayload()),
      'standard'
    );

    expect(response.status).toBe(200);
    await waitForAfterTask();
    expect(captureException).not.toHaveBeenCalled();
    expect(mockLogExceptInTest.mock.calls).toEqual([
      [
        '{"event":"github.review_memory_feedback_ip_allow_list_denied","reason":"github_ip_allow_list"}',
      ],
    ]);
    expect(mockUpdateWebhookEvent).toHaveBeenCalledWith(
      STORED_WEBHOOK_EVENT,
      expect.objectContaining({ handlers_triggered: [] })
    );
  });

  it('still reports other review memory failures as errors', async () => {
    const failure = Object.assign(new Error('Resource not accessible by integration'), {
      status: 403,
    });
    mockHandleGitHubReviewCommentReply.mockRejectedValueOnce(failure);

    const response = await handleGitHubWebhook(
      signedGitHubRequest('pull_request_review_comment', reviewCommentPayload()),
      'standard'
    );

    expect(response.status).toBe(200);
    await waitForAfterTask();
    expect(captureException).toHaveBeenCalledWith(failure, {
      tags: { source: 'github_webhook_review_memory_feedback' },
    });
    expect(mockLogExceptInTest.mock.calls).toEqual([
      ['Error handling review memory feedback:', failure],
    ]);
  });

  it('acknowledges issue_comment events without invoking legacy handlers', async () => {
    const response = await handleGitHubWebhook(
      signedGitHubRequest('issue_comment', issueCommentPayload()),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: 'Event received' });
    expect(mockHandlePullRequest).not.toHaveBeenCalled();
  });

  it('acknowledges non-created issue_comment events without invoking the bot', async () => {
    const response = await handleGitHubWebhook(
      signedGitHubRequest('issue_comment', issueCommentPayload({ action: 'edited' })),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: 'Event received' });
    expect(mockHandlePullRequest).not.toHaveBeenCalled();
  });

  it.each(['standard', 'lite'] as const)(
    'ignores installation.deleted with a null installation for the %s app',
    async appType => {
      const request = signedGitHubRequest('installation', {
        action: 'deleted',
        installation: null,
        sender: { id: 111, login: 'alice' },
        organization: { id: 222, login: 'acme' },
        repositories: [{ id: 333, full_name: 'acme/widgets' }],
      });
      request.headers.set('x-github-hook-id', '444');
      request.headers.set('x-github-hook-installation-target-id', '555');
      request.headers.set('x-github-hook-installation-target-type', 'integration');

      const response = await handleGitHubWebhook(request, appType);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        message: 'Event ignored: missing installation ID',
      });
      expect(mockVerifyGitHubWebhookSignature).toHaveBeenCalledWith(
        expect.any(String),
        'sha256=test',
        appType
      );
      expect(mockFindIntegrationByInstallationId).not.toHaveBeenCalled();
      expect(mockHandleInstallationDeleted).not.toHaveBeenCalled();
      expect(mockLogWebhookEvent).not.toHaveBeenCalled();
      expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
      expect(captureMessage).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    }
  );

  it('rejects installation.deleted with a null installation when signature verification fails', async () => {
    mockVerifyGitHubWebhookSignature.mockReturnValue('invalid');

    const response = await handleGitHubWebhook(
      signedGitHubRequest('installation', { action: 'deleted', installation: null }),
      'standard'
    );

    expect(response.status).toBe(401);
    expect(mockFindIntegrationByInstallationId).not.toHaveBeenCalled();
    expect(mockHandleInstallationDeleted).not.toHaveBeenCalled();
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
  });

  it.each([undefined, {}, { id: '98765' }])(
    'still rejects malformed installation.deleted installation %j',
    async installation => {
      const response = await handleGitHubWebhook(
        signedGitHubRequest('installation', { action: 'deleted', installation }),
        'standard'
      );

      expect(response.status).toBe(400);
      expect(mockFindIntegrationByInstallationId).not.toHaveBeenCalled();
      expect(mockHandleInstallationDeleted).not.toHaveBeenCalled();
      expect(captureMessage).toHaveBeenCalledWith(
        'Invalid GitHub webhook payload structure',
        expect.objectContaining({
          level: 'error',
          tags: { source: 'github_webhook_validation', event: 'installation.deleted' },
        })
      );
    }
  );

  it('preserves duplicate installation.deleted handling', async () => {
    mockClaimSharedGitHubInstallationDelivery.mockResolvedValue({ status: 'completed' });

    const response = await handleGitHubWebhook(
      signedGitHubRequest('installation', { action: 'deleted', installation: { id: 98765 } }),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: 'Duplicate event' });
    expect(mockFindIntegrationByInstallationId).not.toHaveBeenCalled();
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(mockHandleInstallationDeleted).not.toHaveBeenCalled();
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
  });

  it('dispatches a duplicate shared delivery exactly once while a claim is held', async () => {
    mockIsSharedGitHubInstallation.mockResolvedValue(true);
    mockClaimSharedGitHubInstallationDelivery
      .mockResolvedValueOnce({ status: 'claimed', githubInstallationId: 'canonical-installation' })
      .mockResolvedValueOnce({ status: 'processing' });
    mockHandleInstallationDeleted.mockResolvedValue(
      Response.json({ message: 'Installation removed' })
    );
    const payload = { action: 'deleted', installation: { id: 98765 } };

    const first = await handleGitHubWebhook(
      signedGitHubRequest('installation', payload),
      'standard'
    );
    const duplicate = await handleGitHubWebhook(
      signedGitHubRequest('installation', payload),
      'standard'
    );

    expect(await first.json()).toEqual({ message: 'Installation removed' });
    expect(await duplicate.json()).toEqual({ message: 'Duplicate event' });
    expect(mockHandleInstallationDeleted).toHaveBeenCalledTimes(1);
    expect(mockCompleteSharedGitHubInstallationDelivery).toHaveBeenCalledTimes(1);
    expect(mockClaimSharedGitHubInstallationDelivery).toHaveBeenCalledWith({
      installationId: '98765',
      appType: 'standard',
      deliveryId: 'delivery-installation',
      eventType: 'installation.deleted',
    });
  });

  it('leaves no completed receipt when required cleanup fails before manual redelivery', async () => {
    mockIsSharedGitHubInstallation.mockResolvedValue(true);
    mockHandleInstallationDeleted.mockRejectedValueOnce(new Error('transient'));
    const payload = { action: 'deleted', installation: { id: 98765 } };

    const failed = await handleGitHubWebhook(
      signedGitHubRequest('installation', payload),
      'standard'
    );
    const retried = await handleGitHubWebhook(
      signedGitHubRequest('installation', payload),
      'standard'
    );

    expect(failed.status).toBe(500);
    expect(await retried.json()).toEqual({ message: 'Installation removed' });
    expect(mockHandleInstallationDeleted).toHaveBeenCalledTimes(2);
    expect(mockCompleteSharedGitHubInstallationDelivery).toHaveBeenCalledTimes(1);
    expect(mockReleaseSharedGitHubInstallationDelivery).toHaveBeenCalledTimes(1);
  });

  it('does not record a completion receipt when the dispatched response is not ok', async () => {
    mockIsSharedGitHubInstallation.mockResolvedValue(true);
    mockHandleInstallationDeleted.mockResolvedValueOnce(
      Response.json({ error: 'upstream failure' }, { status: 502 })
    );
    const payload = { action: 'deleted', installation: { id: 98765 } };

    const failed = await handleGitHubWebhook(
      signedGitHubRequest('installation', payload),
      'standard'
    );
    const retried = await handleGitHubWebhook(
      signedGitHubRequest('installation', payload),
      'standard'
    );

    expect(failed.status).toBe(502);
    expect(await retried.json()).toEqual({ message: 'Installation removed' });
    expect(mockHandleInstallationDeleted).toHaveBeenCalledTimes(2);
    expect(mockCompleteSharedGitHubInstallationDelivery).toHaveBeenCalledTimes(1);
    expect(mockReleaseSharedGitHubInstallationDelivery).toHaveBeenCalledTimes(1);
  });

  it('records a completion receipt when the dispatched response is ok', async () => {
    mockIsSharedGitHubInstallation.mockResolvedValue(true);
    mockHandleInstallationDeleted.mockResolvedValueOnce(
      Response.json({ message: 'Installation removed' }, { status: 200 })
    );
    const payload = { action: 'deleted', installation: { id: 98765 } };

    const response = await handleGitHubWebhook(
      signedGitHubRequest('installation', payload),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(mockCompleteSharedGitHubInstallationDelivery).toHaveBeenCalledTimes(1);
  });

  it('dispatches lifecycle when a canonical receipt cannot be resolved', async () => {
    mockIsSharedGitHubInstallation.mockResolvedValue(true);
    mockClaimSharedGitHubInstallationDelivery.mockResolvedValue({ status: 'missing_canonical' });
    const payload = { action: 'deleted', installation: { id: 98765 } };

    const response = await handleGitHubWebhook(
      signedGitHubRequest('installation', payload),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(mockHandleInstallationDeleted).toHaveBeenCalledTimes(1);
  });

  it('routes installation.deleted with a known ID even when no integration is found', async () => {
    const payload = { action: 'deleted', installation: { id: 98765 } };
    mockFindIntegrationByInstallationId.mockResolvedValue(null);

    const response = await handleGitHubWebhook(
      signedGitHubRequest('installation', payload),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(mockHandleInstallationDeleted).toHaveBeenCalledWith(payload, 'standard');
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
  });

  it('routes installation.deleted to the handler with the webhook app type', async () => {
    const payload = { action: 'deleted', installation: { id: 98765 } };

    const response = await handleGitHubWebhook(
      signedGitHubRequest('installation', payload),
      'lite'
    );

    expect(response.status).toBe(200);
    expect(mockMaterializeGitHubInstallationIdentity).toHaveBeenCalledWith({
      installationId: '98765',
      appType: 'lite',
    });
    expect(mockMaterializeGitHubInstallationIdentity.mock.invocationCallOrder[0]).toBeLessThan(
      mockClaimSharedGitHubInstallationDelivery.mock.invocationCallOrder[0]!
    );
    expect(mockFindIntegrationByInstallationId).not.toHaveBeenCalled();
    expect(mockHandleInstallationDeleted).toHaveBeenCalledWith(
      expect.objectContaining(payload),
      'lite'
    );
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
    expect(mockCompleteSharedGitHubInstallationDelivery).toHaveBeenCalledWith({
      githubInstallationId: 'canonical-installation',
      deliveryId: 'delivery-installation',
    });
  });

  it('routes installation.suspend to the handler with the webhook app type', async () => {
    const payload = { action: 'suspend', installation: { id: 98765 } };

    const response = await handleGitHubWebhook(
      signedGitHubRequest('installation', payload),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(mockFindConnectedIntegrationByInstallationId).toHaveBeenCalledWith(
      'github',
      '98765',
      'standard'
    );
    expect(mockHandleInstallationSuspend).toHaveBeenCalledWith(
      expect.objectContaining(payload),
      'standard'
    );
  });

  it('dispatches installation.suspend for the connected tenant when a disconnected former tenant exists', async () => {
    // The unfiltered lookup would return the retained disconnected row; the
    // route must not use it (and must not drop the delivery), so the handler
    // still runs and canonical state is reconciled.
    mockFindIntegrationByInstallationId.mockResolvedValue({
      ...integration,
      github_disconnected_at: '2026-09-15T00:00:00.000Z',
    });

    const payload = { action: 'suspend', installation: { id: 98765 } };
    const response = await handleGitHubWebhook(
      signedGitHubRequest('installation', payload),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(mockFindIntegrationByInstallationId).not.toHaveBeenCalled();
    expect(mockLogWebhookEvent).toHaveBeenCalledTimes(1);
    expect(mockHandleInstallationSuspend).toHaveBeenCalledWith(
      expect.objectContaining(payload),
      'standard'
    );
  });

  it('still dispatches installation.suspend when only a disconnected former tenant remains', async () => {
    mockFindConnectedIntegrationByInstallationId.mockResolvedValue(null);

    const payload = { action: 'suspend', installation: { id: 98765 } };
    const response = await handleGitHubWebhook(
      signedGitHubRequest('installation', payload),
      'standard'
    );

    expect(response.status).toBe(200);
    // Canonical state is still reconciled by the handler; nothing is logged
    // against the disconnected tenant.
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(mockHandleInstallationSuspend).toHaveBeenCalledWith(
      expect.objectContaining(payload),
      'standard'
    );
  });

  it('routes installation.unsuspend to the handler with the webhook app type', async () => {
    const payload = { action: 'unsuspend', installation: { id: 98765 } };

    const response = await handleGitHubWebhook(
      signedGitHubRequest('installation', payload),
      'lite'
    );

    expect(response.status).toBe(200);
    expect(mockFindConnectedIntegrationByInstallationId).toHaveBeenCalledWith(
      'github',
      '98765',
      'lite'
    );
    expect(mockHandleInstallationUnsuspend).toHaveBeenCalledWith(
      expect.objectContaining(payload),
      'lite'
    );
  });

  it('processes installation.unsuspend for a suspended association instead of dropping it', async () => {
    mockFindConnectedIntegrationByInstallationId.mockResolvedValue({
      ...integration,
      integration_status: 'suspended',
      suspended_at: '2026-09-15T00:00:00.000Z',
      suspended_by: 'github_suspend',
    });

    const payload = { action: 'unsuspend', installation: { id: 98765 } };
    const response = await handleGitHubWebhook(
      signedGitHubRequest('installation', payload),
      'standard'
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ message: 'Installation unsuspended' });
    expect(mockHandleInstallationUnsuspend).toHaveBeenCalledWith(
      expect.objectContaining(payload),
      'standard'
    );
  });

  it('does not log installation.unsuspend when only a disconnected former tenant remains', async () => {
    // The connected-tenant lookup ignores retained disconnected rows, so the
    // delivery is not recorded against a tenant that no longer owns the
    // installation. Canonical state is still reconciled by the handler.
    mockFindConnectedIntegrationByInstallationId.mockResolvedValue(null);

    const payload = { action: 'unsuspend', installation: { id: 98765 } };
    const response = await handleGitHubWebhook(
      signedGitHubRequest('installation', payload),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
  });

  it('routes installation_repositories to the handler with the webhook app type', async () => {
    const payload = {
      action: 'added',
      installation: { id: 98765 },
      repositories_added: [{ id: 1, name: 'widgets', full_name: 'acme/widgets', private: false }],
    };

    const response = await handleGitHubWebhook(
      signedGitHubRequest('installation_repositories', payload),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(mockFindIntegrationByInstallationId).toHaveBeenCalledWith('github', '98765', 'standard');
    expect(mockHandleInstallationRepositories).toHaveBeenCalledWith(
      expect.objectContaining(payload),
      'standard'
    );
  });

  it('routes repository.renamed webhooks to handleRepositoryRenamed', async () => {
    mockHandleRepositoryRenamed.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'Repository renamed' }), { status: 200 })
    );
    const payload = {
      action: 'renamed',
      installation: { id: 98765 },
      repository: {
        id: 1250230415,
        name: 'hq',
        full_name: 'acme/hq',
        private: true,
      },
    };

    const response = await handleGitHubWebhook(
      signedGitHubRequest('repository', payload),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(mockFindIntegrationByInstallationId).toHaveBeenCalledWith(
      'github',
      '98765',
      'standard',
      {
        includeEligibleRolelessOrganizationWorkflow: true,
      }
    );
    expect(mockHandleRepositoryRenamed).toHaveBeenCalledWith(
      expect.objectContaining(payload),
      'standard'
    );
  });

  it('returns 400 for malformed repository.renamed webhook payloads', async () => {
    const response = await handleGitHubWebhook(
      signedGitHubRequest('repository', {
        action: 'renamed',
        installation: { id: 98765 },
        repository: { id: 'not-a-number' },
      }),
      'standard'
    );

    expect(response.status).toBe(400);
    expect(mockHandleRepositoryRenamed).not.toHaveBeenCalled();
  });

  it('ignores non-renamed repository webhook actions', async () => {
    const response = await handleGitHubWebhook(
      signedGitHubRequest('repository', {
        action: 'edited',
        installation: { id: 98765 },
        repository: { id: 1250230415, name: 'hq', full_name: 'acme/hq' },
      }),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(mockHandleRepositoryRenamed).not.toHaveBeenCalled();
  });

  it('deduplicates repository.renamed redeliveries before mutating cached repository names', async () => {
    mockLogWebhookEvent.mockResolvedValueOnce({ webhookEvent: null, isDuplicate: true });
    const response = await handleGitHubWebhook(
      signedGitHubRequest('repository', {
        action: 'renamed',
        installation: { id: 98765 },
        repository: { id: 1250230415, name: 'old-name', full_name: 'acme/old-name', private: true },
      }),
      'standard'
    );

    expect(response.status).toBe(200);
    expect(mockHandleRepositoryRenamed).not.toHaveBeenCalled();
  });

  it('handleGitHubWebhookWithContext reads the body once and reports the synchronous runtime authorization', async () => {
    const payload = pullRequestPayload();
    const rawBody = JSON.stringify(payload);
    const request = signedGitHubRequest('pull_request', payload);
    const parseSpy = jest.spyOn(JSON, 'parse');
    mockAssertGitHubInstallationRuntimeAuthorized.mockResolvedValue(undefined);
    try {
      const result = await handleGitHubWebhookWithContext(request, 'standard');

      expect(result.response.status).toBe(200);
      expect(result.rawBody).toBe(rawBody);
      expect(result.installationId).toBe('98765');
      expect(result.runtimeAuthorization).toBe('authorized');
      expect(parseSpy.mock.calls.filter(([value]) => value === rawBody)).toHaveLength(1);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('refuses an oversized body with 413 before the signature check', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let pulled = 0;
    const request = new Request('https://app.example.com/api/webhooks/github', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          controller.enqueue(chunk);
        },
      }),
      // @ts-expect-error duplex is required by the stream body type in Node's fetch
      duplex: 'half',
    }) as NextRequest;
    mockVerifyGitHubWebhookSignature.mockClear();

    const result = await handleGitHubWebhookWithContext(request, 'standard');

    expect(result.response.status).toBe(413);
    expect(pulled).toBeLessThan(10);
    expect(mockVerifyGitHubWebhookSignature).not.toHaveBeenCalled();
  });

  it('handleGitHubWebhookWithContext rejects an invalid signature before parsing the body', async () => {
    mockVerifyGitHubWebhookSignature.mockReturnValueOnce('invalid');
    const payload = { installation: { id: 98765 } };
    const rawBody = JSON.stringify(payload);
    const request = signedGitHubRequest('push', payload);
    const parseSpy = jest.spyOn(JSON, 'parse');
    try {
      const result = await handleGitHubWebhookWithContext(request, 'standard');

      expect(result.response.status).toBe(401);
      expect(result.rawBody).toBe(rawBody);
      expect(result.installationId).toBeNull();
      expect(result.runtimeAuthorization).toBe('unchecked');
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('handleGitHubWebhookWithContext reports unauthorized when runtime authorization rejects', async () => {
    mockAssertGitHubInstallationRuntimeAuthorized.mockRejectedValueOnce(
      new GitHubRuntimeAuthorizationError('disconnected')
    );

    const result = await handleGitHubWebhookWithContext(
      signedGitHubRequest('pull_request', pullRequestPayload()),
      'standard'
    );

    expect(result.response.status).toBe(200);
    expect(result.installationId).toBe('98765');
    expect(result.runtimeAuthorization).toBe('unauthorized');
  });

  it('treats every code review action as a pull request upsert action', () => {
    for (const action of PULL_REQUEST_CODE_REVIEW_ACTIONS) {
      expect(PULL_REQUEST_UPSERT_ACTIONS.has(action)).toBe(true);
    }
  });
});
