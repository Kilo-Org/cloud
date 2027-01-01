const mockCancelReview = jest.fn();
const mockTryDispatchPendingReviews = jest.fn();
const mockSyncWebhooksForRepositories = jest.fn();
const mockGetValidGitLabToken = jest.fn();
const mockIsGitLabCredentialConnected = jest.fn();
const mockGetBlobContent = jest.fn();
const mockFetchSessionSnapshot = jest.fn();
const mockFetchSessionMessagesPage = jest.fn();
const mockEnsureBitbucketCodeReviewWorkspaceWebhook = jest.fn();
const mockRepairGitLabForgeGrantEnrollment = jest.fn();
const mockEnrollBitbucketCodeReviewGrant = jest.fn();
const mockEnrollSelectedGitLabProjects = jest.fn();
const mockDeleteBitbucketCodeReviewWorkspaceWebhooksBestEffort = jest.fn();
const mockEnsureBotUserForOrg = jest.fn();
const mockFetchBitbucketPullRequest = jest.fn();
const mockLogExceptInTest = jest.fn();

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/utils.server'),
  logExceptInTest: (...args: unknown[]) => mockLogExceptInTest(...args),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => {
  const actual = jest.requireActual<typeof browserSessions>(
    '@kilocode/web-shared/lib/uts-bff/browser-session'
  );
  const setup = jest.fn(actual.browserSessionSetup);
  return {
    ...actual,
    browserSessionSetup: setup,
    existingBrowserSessionSetup: (
      runtime?: Parameters<typeof actual.browserSessionSetup>[0],
      fetchImpl?: Parameters<typeof actual.browserSessionSetup>[1]
    ) => setup(runtime, fetchImpl, 'existing'),
  };
});

jest.mock('@/lib/code-reviews/client/code-review-worker-client', () => ({
  codeReviewWorkerClient: {
    cancelReview: (...args: unknown[]) => mockCancelReview(...args),
  },
}));

jest.mock('@/lib/code-reviews/dispatch/dispatch-pending-reviews', () => ({
  tryDispatchPendingReviews: (...args: unknown[]) => mockTryDispatchPendingReviews(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/webhook-sync', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@/lib/integrations/platforms/gitlab/webhook-sync'
  ),
  syncWebhooksForRepositories: (...args: unknown[]) => mockSyncWebhooksForRepositories(...args),
}));

jest.mock('@/lib/integrations/platforms/bitbucket/code-review-grant', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@/lib/integrations/platforms/bitbucket/code-review-grant'
  );
  return {
    ...actual,
    enrollBitbucketCodeReviewGrant: (...args: unknown[]) =>
      mockEnrollBitbucketCodeReviewGrant(...args),
    revokeBitbucketCodeReviewGrants: jest.fn(async () => undefined),
  };
});

jest.mock('@/lib/integrations/platforms/bitbucket/code-review-webhooks', () => {
  class BitbucketCodeReviewWebhookConfigurationError extends Error {
    constructor(readonly code: 'signing_configuration_invalid' | 'callback_origin_invalid') {
      super(code);
      this.name = 'BitbucketCodeReviewWebhookConfigurationError';
    }
  }

  return {
    BitbucketCodeReviewWebhookConfigurationError,
    ensureBitbucketCodeReviewWorkspaceWebhook: (...args: unknown[]) =>
      mockEnsureBitbucketCodeReviewWorkspaceWebhook(...args),
    deleteBitbucketCodeReviewWorkspaceWebhooksBestEffort: (...args: unknown[]) =>
      mockDeleteBitbucketCodeReviewWorkspaceWebhooksBestEffort(...args),
  };
});

jest.mock('@/lib/integrations/platforms/bitbucket/token-service-client', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '@/lib/integrations/platforms/bitbucket/token-service-client'
  );
  return {
    ...actual,
    fetchBitbucketPullRequestFromTokenService: (...args: unknown[]) =>
      mockFetchBitbucketPullRequest(...args),
  };
});

jest.mock('@/lib/bot-users/bot-user-service', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@/lib/bot-users/bot-user-service');
  return {
    ...actual,
    ensureBotUserForOrg: (...args: unknown[]) => mockEnsureBotUserForOrg(...args),
  };
});

jest.mock('@/lib/integrations/gitlab-service', () => ({
  getValidGitLabToken: (...args: unknown[]) => mockGetValidGitLabToken(...args),
  isGitLabCredentialConnected: (...args: unknown[]) => mockIsGitLabCredentialConnected(...args),
  enrollSelectedGitLabProjects: (...args: unknown[]) => mockEnrollSelectedGitLabProjects(...args),
  repairGitLabForgeGrantEnrollment: (...args: unknown[]) =>
    mockRepairGitLabForgeGrantEnrollment(...args),
}));

jest.mock('@/lib/r2/cli-sessions', () => ({
  getBlobContent: (...args: unknown[]) => mockGetBlobContent(...args),
}));

// The router reads the transcript through the shared display reader: the export
// snapshot and the paged history stay mocks; the rest of the module keeps its
// real implementation via `requireActual`.
jest.mock('@/lib/session-ingest-client', () => {
  const actual: Record<string, unknown> = jest.requireActual('@/lib/session-ingest-client');
  return {
    ...actual,
    fetchSessionSnapshot: (...args: unknown[]) => mockFetchSessionSnapshot(...args),
    fetchSessionMessagesPage: (...args: unknown[]) => mockFetchSessionMessagesPage(...args),
  };
});

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  createCheckRun: jest.fn(),
  updateCheckRun: jest.fn(),
}));

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@/lib/integrations/platforms/gitlab/adapter'
  );
  return {
    ...actual,
    setCommitStatus: jest.fn(),
  };
});

import { TRPCError } from '@trpc/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import * as browserSessions from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { browserSessionPepperBinding } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  createBrowserBinding,
  publishBrowserAuthority,
  readBrowserAuthority,
  reserveBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { verifyOrgOwnsSessionV2ByCloudAgentId } from '@/lib/cloud-agent/session-ownership';
import type { SessionSnapshot } from '@/lib/session-ingest-client';
import type { SuccessResult } from '@kilocode/web-shared/lib/maybe-result';
import type * as BotUserService from '@/lib/bot-users/bot-user-service';
import { generateBotUserId } from '@/lib/bot-users/types';
import { BitbucketCodeReviewWebhookConfigurationError } from '@/lib/integrations/platforms/bitbucket/code-review-webhooks';
import { updateCheckRun } from '@/lib/integrations/platforms/github/adapter';
import {
  GitLabAuthenticationError,
  GitLabProjectAccessTokenRequestError,
} from '@/lib/integrations/platforms/gitlab/adapter';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createCallerForRouter,
  createSessionCallerForRouter,
  createUtsBearerCallerForRouter,
  type CallerForRouterOptions,
  type SessionCallerForRouterOptions,
  type UtsBearerCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { codeReviewRouter } from './code-reviews/code-reviews-router';
import { personalReviewAgentRouter } from './code-reviews-router';
import { organizationReviewAgentRouter } from './organizations/organization-code-reviews-router';
import { gitlabRouter } from './gitlab-router';
import { resetAdminNetworkConfigForTest } from '@kilocode/web-shared/lib/admin/admin-network';
import { createOrEnableAgentConfigForOwner } from '@/lib/agent-config/db/agent-configs';
import { runWithConcurrentAgentConfigWrite } from '@/lib/agent-config/db/agent-config-lock-waiter';
import { createDefaultCodeReviewConfig } from '@/lib/code-reviews/core/default-config';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  agent_configs,
  cloud_agent_code_review_attempts,
  cloud_agent_code_reviews,
  cliSessions,
  cli_sessions_v2,
  github_app_installations,
  kilocode_users,
  microdollar_usage,
  microdollar_usage_metadata,
  organization_audit_logs,
  organization_memberships,
  organizations,
  platform_access_token_credentials,
  platform_integrations,
  web_browser_authorities,
  work_grant_root_retirements,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { and, eq, inArray, or } from 'drizzle-orm';

const testRouter = createTRPCRouter({
  codeReviews: codeReviewRouter,
  personalReviewAgent: personalReviewAgentRouter,
  organizations: createTRPCRouter({ reviewAgent: organizationReviewAgentRouter }),
  gitlab: gitlabRouter,
});

const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);
const createUtsBearerCallerForUser = (userId: string, opts?: UtsBearerCallerForRouterOptions) =>
  createUtsBearerCallerForRouter(testRouter, userId, opts);

const REPO = `test-org/code-reviews-cancel-${Date.now()}`;
const BITBUCKET_WORKSPACE_UUID = '11111111-1111-4111-8111-111111111111';
const BITBUCKET_REPOSITORY_UUID = '22222222-2222-4222-8222-222222222222';
const BITBUCKET_REQUIRED_SCOPES = [
  'account',
  'repository',
  'repository:write',
  'pullrequest',
  'webhook',
];
type ReviewStatus = 'pending' | 'queued' | 'running' | 'completed' | 'failed';
type CodeReviewInsert = typeof cloud_agent_code_reviews.$inferInsert;
const mockUpdateCheckRun = jest.mocked(updateCheckRun);

function reviewValues(
  userId: string,
  status: ReviewStatus,
  overrides: Partial<CodeReviewInsert> = {}
) {
  const idSuffix = crypto.randomUUID();
  return {
    owned_by_user_id: userId,
    owned_by_organization_id: null,
    platform_integration_id: null,
    check_run_id: null,
    repo_full_name: REPO,
    pr_number: 1,
    pr_url: `https://github.com/${REPO}/pull/1`,
    pr_title: 'Test PR',
    pr_author: 'octocat',
    base_ref: 'main',
    head_ref: `feature/${idSuffix}`,
    head_sha: `sha-${idSuffix}`,
    status,
    agent_version: 'v2',
    ...overrides,
  } satisfies CodeReviewInsert;
}

function providerBitbucketPullRequest(
  overrides: {
    id?: number;
    state?: 'OPEN' | 'MERGED' | 'DECLINED' | 'SUPERSEDED';
    draft?: boolean;
    headSha?: string;
  } = {}
) {
  const pullRequestId = overrides.id ?? 42;
  const headSha = overrides.headSha ?? 'a'.repeat(40);
  return {
    success: true as const,
    pullRequest: {
      id: pullRequestId,
      state: overrides.state ?? 'OPEN',
      draft: overrides.draft ?? false,
      updatedOn: '2026-06-24T13:30:45.123Z',
      title: 'Manual review target',
      author: {
        uuid: '44444444-4444-4444-8444-444444444444',
        displayName: 'Ada Reviewer',
      },
      source: {
        repositoryUuid: BITBUCKET_REPOSITORY_UUID,
        repositoryFullName: 'acme/api',
        branch: 'feature/manual-review',
        sha: headSha,
      },
      destination: {
        repositoryUuid: BITBUCKET_REPOSITORY_UUID,
        repositoryFullName: 'acme/api',
        branch: 'main',
        sha: 'b'.repeat(40),
      },
      url: `https://bitbucket.org/acme/api/pull-requests/${pullRequestId}`,
    },
  };
}

beforeEach(() => {
  mockEnsureBitbucketCodeReviewWorkspaceWebhook.mockResolvedValue({
    success: true,
    webhook: {
      uuid: '55555555-5555-4555-8555-555555555555',
      callbackUrl: 'https://app.kilo.ai/api/webhooks/bitbucket/test',
      active: true,
      events: ['pullrequest:created'],
      secretSet: true,
    },
  });
  mockDeleteBitbucketCodeReviewWorkspaceWebhooksBestEffort.mockResolvedValue(undefined);
  mockEnsureBotUserForOrg.mockResolvedValue({ id: 'code-review-bot' });
  // UTS-only: the Bitbucket enable path always enrols the caller's git-forge grant.
  mockEnrollBitbucketCodeReviewGrant.mockResolvedValue('enrolled');
  mockFetchSessionMessagesPage.mockResolvedValue({ kiloSessionId: 'unused', history: null });
});

async function insertGitHubIntegration(userId: string, githubAppType: 'standard' | 'lite') {
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_user_id: userId,
      platform: 'github',
      integration_type: 'app',
      platform_installation_id: `inst-${crypto.randomUUID()}`,
      github_app_type: githubAppType,
    })
    .returning();

  return integration;
}

describe('codeReviewRouter.cancel', () => {
  let testUser: User;

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  beforeEach(() => {
    mockCancelReview.mockResolvedValue({ success: true, reviewId: 'unused' });
    mockTryDispatchPendingReviews.mockResolvedValue(undefined);
    mockUpdateCheckRun.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, REPO));
    await db.delete(cliSessions).where(eq(cliSessions.kilo_user_id, testUser.id));
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_user_id, testUser.id));
    mockCancelReview.mockReset();
    mockTryDispatchPendingReviews.mockReset();
    mockGetBlobContent.mockReset();
    mockUpdateCheckRun.mockReset();
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  it('locally cancels a queued review without a session when the Worker returns false', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(reviewValues(testUser.id, 'queued'))
      .returning({ id: cloud_agent_code_reviews.id });
    mockCancelReview.mockResolvedValue({ success: false, reviewId: review.id });

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.codeReviews.cancel({ reviewId: review.id });

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(result.success).toBe(true);
    expect(mockCancelReview).toHaveBeenCalledWith(
      review.id,
      'Cancelled by user',
      undefined,
      'user_cancelled'
    );
    expect(storedReview?.status).toBe('cancelled');
    expect(storedReview?.completed_at).toBeTruthy();
  });

  it('reports that nothing changed when the review finished before the local cancel', async () => {
    const integration = await insertGitHubIntegration(testUser.id, 'lite');
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues(testUser.id, 'queued', {
          platform_integration_id: integration.id,
          check_run_id: 777,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });
    // The status read that precedes the cancel saw a queued review; by the time
    // the guarded cancel runs, the worker path has finished it.
    mockCancelReview.mockImplementation(async () => {
      await db
        .update(cloud_agent_code_reviews)
        .set({ status: 'completed', completed_at: new Date().toISOString() })
        .where(eq(cloud_agent_code_reviews.id, review.id));
      return { success: false, reviewId: review.id };
    });

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.codeReviews.cancel({ reviewId: review.id });

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(result).toEqual({ success: false, error: 'Code review is no longer running' });
    expect(storedReview?.status).toBe('completed');
    expect(storedReview?.error_message).toBeNull();
    expect(mockUpdateCheckRun).not.toHaveBeenCalled();
  });

  it('cancels pending reviews locally without calling the Worker', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(reviewValues(testUser.id, 'pending'))
      .returning({ id: cloud_agent_code_reviews.id });

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.codeReviews.cancel({ reviewId: review.id });

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(result.success).toBe(true);
    expect(mockCancelReview).not.toHaveBeenCalled();
    expect(storedReview?.status).toBe('cancelled');
    expect(storedReview?.completed_at).toBeTruthy();
  });

  it('locally cancels a queued review without a session when the Worker throws', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(reviewValues(testUser.id, 'queued'))
      .returning({ id: cloud_agent_code_reviews.id });
    mockCancelReview.mockRejectedValue(new Error('Request timeout after 10000ms'));

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.codeReviews.cancel({ reviewId: review.id });

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(result.success).toBe(true);
    expect(mockCancelReview).toHaveBeenCalledWith(
      review.id,
      'Cancelled by user',
      undefined,
      'user_cancelled'
    );
    expect(storedReview?.status).toBe('cancelled');
    expect(storedReview?.completed_at).toBeTruthy();
  });

  it('does not claim success for queued reviews with a session when the Worker returns false', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(reviewValues(testUser.id, 'queued', { session_id: 'agent-session-1' }))
      .returning({ id: cloud_agent_code_reviews.id });
    mockCancelReview.mockResolvedValue({ success: false, reviewId: review.id });

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.codeReviews.cancel({ reviewId: review.id });

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(result).toEqual({ success: false, error: 'Worker could not cancel code review' });
    expect(storedReview?.status).toBe('queued');
    expect(storedReview?.completed_at).toBeNull();
  });

  it('does not locally cancel queued reviews with a session when the Worker throws', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(reviewValues(testUser.id, 'queued', { session_id: 'agent-session-1' }))
      .returning({ id: cloud_agent_code_reviews.id });
    mockCancelReview.mockRejectedValue(new Error('Request timeout after 10000ms'));

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.codeReviews.cancel({ reviewId: review.id });

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(result).toEqual({ success: false, error: 'Worker could not cancel code review' });
    expect(storedReview?.status).toBe('queued');
    expect(storedReview?.completed_at).toBeNull();
  });

  it('does not locally cancel running reviews when the Worker throws', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(reviewValues(testUser.id, 'running', { session_id: 'agent-session-1' }))
      .returning({ id: cloud_agent_code_reviews.id });
    mockCancelReview.mockRejectedValue(new Error('Request timeout after 10000ms'));

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.codeReviews.cancel({ reviewId: review.id });

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(result).toEqual({ success: false, error: 'Worker could not cancel code review' });
    expect(storedReview?.status).toBe('running');
    expect(storedReview?.completed_at).toBeNull();
  });

  it('passes the integration GitHub app type when cancelling a pending check run', async () => {
    const integration = await insertGitHubIntegration(testUser.id, 'lite');
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues(testUser.id, 'pending', {
          platform_integration_id: integration.id,
          check_run_id: 12345,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });
    const [repoOwner, repoName] = REPO.split('/');

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.codeReviews.cancel({ reviewId: review.id });

    expect(result.success).toBe(true);
    expect(mockUpdateCheckRun).toHaveBeenCalledWith(
      integration.platform_installation_id,
      repoOwner,
      repoName,
      12345,
      expect.objectContaining({ status: 'completed', conclusion: 'cancelled' }),
      'lite'
    );
  });
});

describe('codeReviewRouter.listForOrganization role-gated ids', () => {
  let ownerUser: User;
  let memberUser: User;
  let organization: Organization;

  beforeAll(async () => {
    ownerUser = await insertTestUser({
      google_user_email: 'list-ids-owner@example.com',
      google_user_name: 'List Ids Owner',
      is_admin: false,
    });
    memberUser = await insertTestUser({
      google_user_email: 'list-ids-member@example.com',
      google_user_name: 'List Ids Member',
      is_admin: false,
    });
    organization = await createTestOrganization('List Ids Org', ownerUser.id, 0, {}, false);
    await addUserToOrganization(organization.id, memberUser.id, 'member');
  });

  afterAll(async () => {
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.owned_by_organization_id, organization.id));
    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, organization.id));
    await db.delete(organizations).where(eq(organizations.id, organization.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, memberUser.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, ownerUser.id));
  });

  it('nulls raw ledger/transaction ids for members and keeps them for owners', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_organization_id: organization.id,
        owned_by_user_id: null,
        platform_integration_id: null,
        repo_full_name: 'test-org/list-ids-repo',
        pr_number: 1,
        pr_url: 'https://github.com/test-org/list-ids-repo/pull/1',
        pr_title: 'List ids PR',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/list-ids',
        head_sha: 'sha-list-ids',
        status: 'completed',
        session_id: 'agent-session-list-ids',
        cli_session_id: 'ses-list-ids',
        dispatch_reservation_id: 'reservation-list-ids',
        check_run_id: 12345,
        total_cost_musd: 500,
      })
      .returning({ id: cloud_agent_code_reviews.id });

    try {
      const memberCaller = await createCallerForUser(memberUser.id);
      const memberResult = await memberCaller.codeReviews.listForOrganization({
        organizationId: organization.id,
      });
      expect(memberResult.success).toBe(true);
      if (!memberResult.success) throw new Error('expected member list success');
      const memberReview = memberResult.reviews.find(r => r.id === review.id);
      expect(memberReview).toBeDefined();
      expect(memberReview?.session_id).toBeNull();
      expect(memberReview?.cli_session_id).toBeNull();
      expect(memberReview?.dispatch_reservation_id).toBeNull();
      expect(memberReview?.check_run_id).toBeNull();
      expect(memberReview?.total_cost_musd).toBe(500);

      const ownerCaller = await createCallerForUser(ownerUser.id);
      const ownerResult = await ownerCaller.codeReviews.listForOrganization({
        organizationId: organization.id,
      });
      expect(ownerResult.success).toBe(true);
      if (!ownerResult.success) throw new Error('expected owner list success');
      const ownerReview = ownerResult.reviews.find(r => r.id === review.id);
      expect(ownerReview).toBeDefined();
      expect(ownerReview?.session_id).toBe('agent-session-list-ids');
      expect(ownerReview?.cli_session_id).toBe('ses-list-ids');
      expect(ownerReview?.dispatch_reservation_id).toBe('reservation-list-ids');
      expect(ownerReview?.check_run_id).toBe(12345);
      expect(ownerReview?.total_cost_musd).toBe(500);
    } finally {
      await db.delete(cloud_agent_code_reviews).where(eq(cloud_agent_code_reviews.id, review.id));
    }
  });
});

describe('codeReviewRouter.listForUser budget', () => {
  it('answers a spent mobile budget retryably instead of an empty list', async () => {
    const user = await insertTestUser({
      google_user_email: 'list-for-user-budget@example.com',
      google_user_name: 'List For User Budget',
      is_admin: false,
    });

    try {
      const caller = await createCallerForUser(user.id, {
        controlPlaneStartedAt: performance.now() - 9_900,
      });

      await expect(caller.codeReviews.listForUser({})).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Your code reviews took too long to load. Try again.',
      });
    } finally {
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  });
});

describe('codeReviewRouter.listForUser organization scope enforcement', () => {
  it('rejects organization-bound credentials from listing personal code reviews while allowing personal credentials', async () => {
    const user = await insertTestUser({
      google_user_email: 'list-for-user-org-scope@example.com',
      google_user_name: 'List For User Org Scope',
      is_admin: false,
    });
    const org = await createTestOrganization('List For User Scope Org', user.id, 0, {}, false);
    const [personalReview] = await db
      .insert(cloud_agent_code_reviews)
      .values(reviewValues(user.id, 'completed'))
      .returning();

    try {
      const orgScopedCaller = await createUtsBearerCallerForUser(user.id, {
        signedOrganizationId: org.id,
      });

      await expect(orgScopedCaller.codeReviews.listForUser({})).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });

      const personalCaller = await createCallerForUser(user.id);
      const result = await personalCaller.codeReviews.listForUser({});
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.reviews.map(review => review.id)).toContain(personalReview.id);
      }
    } finally {
      await db
        .delete(cloud_agent_code_reviews)
        .where(eq(cloud_agent_code_reviews.id, personalReview.id));
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, org.id));
      await db.delete(organizations).where(eq(organizations.id, org.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  });
});

describe('codeReviewRouter.get role-gated ids', () => {
  let ownerUser: User;
  let memberUser: User;
  let organization: Organization;

  beforeAll(async () => {
    ownerUser = await insertTestUser({
      google_user_email: 'get-ids-owner@example.com',
      google_user_name: 'Get Ids Owner',
      is_admin: false,
    });
    memberUser = await insertTestUser({
      google_user_email: 'get-ids-member@example.com',
      google_user_name: 'Get Ids Member',
      is_admin: false,
    });
    organization = await createTestOrganization('Get Ids Org', ownerUser.id, 0, {}, false);
    await addUserToOrganization(organization.id, memberUser.id, 'member');
  });

  afterAll(async () => {
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.owned_by_organization_id, organization.id));
    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, organization.id));
    await db.delete(organizations).where(eq(organizations.id, organization.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, memberUser.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, ownerUser.id));
  });

  it('nulls raw identifiers for members and keeps them for owners', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_organization_id: organization.id,
        owned_by_user_id: null,
        platform_integration_id: null,
        repo_full_name: 'test-org/get-ids-repo',
        pr_number: 1,
        pr_url: 'https://github.com/test-org/get-ids-repo/pull/1',
        pr_title: 'Get ids PR',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/get-ids',
        head_sha: 'sha-get-ids',
        status: 'completed',
        session_id: 'agent-session-get-ids',
        cli_session_id: 'ses-get-ids',
        dispatch_reservation_id: 'reservation-get-ids',
        check_run_id: 12345,
        total_cost_musd: 500,
      })
      .returning({ id: cloud_agent_code_reviews.id });

    await db.insert(cloud_agent_code_review_attempts).values({
      code_review_id: review.id,
      attempt_number: 1,
      status: 'completed',
      session_id: 'agent-attempt-get-ids',
      cli_session_id: 'ses-attempt-get-ids',
      execution_id: 'exec-attempt-get-ids',
    });

    try {
      const memberCaller = await createCallerForUser(memberUser.id);
      const memberResult = await memberCaller.codeReviews.get({ reviewId: review.id });
      expect(memberResult.success).toBe(true);
      if (!memberResult.success) throw new Error('expected member get success');
      expect(memberResult.review.session_id).toBeNull();
      expect(memberResult.review.cli_session_id).toBeNull();
      expect(memberResult.review.dispatch_reservation_id).toBeNull();
      expect(memberResult.review.check_run_id).toBeNull();
      expect(memberResult.review.rawIdsRedacted).toBe(true);
      expect(memberResult.review.total_cost_musd).toBe(500);
      expect(memberResult.attempts).toHaveLength(1);
      expect(memberResult.attempts[0]?.session_id).toBeNull();
      expect(memberResult.attempts[0]?.cli_session_id).toBeNull();
      expect(memberResult.attempts[0]?.execution_id).toBeNull();
      expect(memberResult.streamInfo).toEqual({
        success: true,
        cloudAgentSessionId: 'agent-attempt-get-ids',
        organizationId: organization.id,
        status: 'completed',
        agentVersion: 'v1',
      });

      const ownerCaller = await createCallerForUser(ownerUser.id);
      const ownerResult = await ownerCaller.codeReviews.get({ reviewId: review.id });
      expect(ownerResult.success).toBe(true);
      if (!ownerResult.success) throw new Error('expected owner get success');
      expect(ownerResult.review.session_id).toBe('agent-session-get-ids');
      expect(ownerResult.review.cli_session_id).toBe('ses-get-ids');
      expect(ownerResult.review.dispatch_reservation_id).toBe('reservation-get-ids');
      expect(ownerResult.review.check_run_id).toBe(12345);
      expect(ownerResult.review.rawIdsRedacted).toBe(false);
      expect(ownerResult.review.total_cost_musd).toBe(500);
      expect(ownerResult.attempts).toHaveLength(1);
      expect(ownerResult.attempts[0]?.session_id).toBe('agent-attempt-get-ids');
      expect(ownerResult.attempts[0]?.cli_session_id).toBe('ses-attempt-get-ids');
      expect(ownerResult.attempts[0]?.execution_id).toBe('exec-attempt-get-ids');
      expect(ownerResult.streamInfo).toEqual(memberResult.streamInfo);
    } finally {
      await db.delete(cloud_agent_code_reviews).where(eq(cloud_agent_code_reviews.id, review.id));
    }
  });

  it('returns the billing-derived session cost for a terminal review', async () => {
    const sessionId = `ses_get_cost_${crypto.randomUUID()}`;
    const usageId = crypto.randomUUID();
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_organization_id: null,
        owned_by_user_id: ownerUser.id,
        platform_integration_id: null,
        repo_full_name: 'test-org/get-cost-repo',
        pr_number: 2,
        pr_url: 'https://github.com/test-org/get-cost-repo/pull/2',
        pr_title: 'Get cost PR',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/get-cost',
        head_sha: 'sha-get-cost',
        status: 'completed',
        session_id: `agent_${crypto.randomUUID()}`,
        cli_session_id: sessionId,
        // The orchestrator never accumulated usage for this review, so the review's
        // own total is 0 and the billing aggregate is the only cost available.
        total_cost_musd: 0,
        created_at: '2026-06-18T09:00:00.000Z',
        completed_at: '2026-06-18T11:00:00.000Z',
      })
      .returning({ id: cloud_agent_code_reviews.id });

    await db.insert(microdollar_usage).values({
      id: usageId,
      kilo_user_id: ownerUser.id,
      cost: 1234,
      input_tokens: 1000,
      output_tokens: 100,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      created_at: '2026-06-18T10:00:00.000Z',
      model: 'anthropic/claude-sonnet-4.6',
    });
    await db.insert(microdollar_usage_metadata).values({
      id: usageId,
      session_id: sessionId,
      created_at: '2026-06-18T10:00:00.000Z',
    });

    try {
      const ownerCaller = await createCallerForUser(ownerUser.id);
      const ownerResult = await ownerCaller.codeReviews.get({ reviewId: review.id });
      expect(ownerResult.success).toBe(true);
      if (!ownerResult.success) throw new Error('expected owner get success');
      expect(ownerResult.sessionCostMusd).toBe(1234);
      expect(ownerResult.review.total_cost_musd).toBe(0);
    } finally {
      await db.delete(microdollar_usage_metadata).where(eq(microdollar_usage_metadata.id, usageId));
      await db.delete(microdollar_usage).where(eq(microdollar_usage.id, usageId));
      await db.delete(cloud_agent_code_reviews).where(eq(cloud_agent_code_reviews.id, review.id));
    }
  });
});

describe('personalReviewAgent.createManualReviewJob', () => {
  let testUser: User;
  let fetchSpy: jest.SpiedFunction<typeof fetch> | null = null;
  let previousDebugShowDevUi: string | undefined;
  let previousVercelEnv: string | undefined;
  const repo = `${REPO}-manual-job`;
  const prUrl = `https://github.com/${repo}/pull/1`;

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  beforeEach(() => {
    previousDebugShowDevUi = process.env.DEBUG_SHOW_DEV_UI;
    previousVercelEnv = process.env.VERCEL_ENV;
    process.env.DEBUG_SHOW_DEV_UI = 'true';
    delete process.env.VERCEL_ENV;

    mockTryDispatchPendingReviews.mockResolvedValue(undefined);
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          number: 1,
          html_url: prUrl,
          title: 'Manual PR',
          state: 'open',
          draft: false,
          user: { login: 'octocat', id: 583231 },
          base: { ref: 'main', repo: { id: 123, full_name: repo } },
          head: { ref: 'feature/manual', sha: 'a'.repeat(40) },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
  });

  afterEach(async () => {
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, repo));
    fetchSpy?.mockRestore();
    fetchSpy = null;
    mockTryDispatchPendingReviews.mockReset();

    if (previousDebugShowDevUi === undefined) {
      delete process.env.DEBUG_SHOW_DEV_UI;
    } else {
      process.env.DEBUG_SHOW_DEV_UI = previousDebugShowDevUi;
    }
    if (previousVercelEnv === undefined) {
      delete process.env.VERCEL_ENV;
    } else {
      process.env.VERCEL_ENV = previousVercelEnv;
    }
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  it('creates a fresh local manual review after the previous same-SHA job is cancelled', async () => {
    const caller = await createCallerForUser(testUser.id);

    const first = await caller.personalReviewAgent.createManualReviewJob({
      platform: 'github',
      url: prUrl,
      modelSlug: 'test-model',
    });
    await caller.codeReviews.cancel({ reviewId: first.reviewId });
    mockTryDispatchPendingReviews.mockClear();

    const second = await caller.personalReviewAgent.createManualReviewJob({
      platform: 'github',
      url: prUrl,
      modelSlug: 'test-model',
    });

    const rows = await db
      .select({
        id: cloud_agent_code_reviews.id,
        status: cloud_agent_code_reviews.status,
        manualConfig: cloud_agent_code_reviews.manual_config,
      })
      .from(cloud_agent_code_reviews)
      .where(inArray(cloud_agent_code_reviews.id, [first.reviewId, second.reviewId]));
    const firstRow = rows.find(row => row.id === first.reviewId);
    const secondRow = rows.find(row => row.id === second.reviewId);

    expect(second.reviewId).not.toBe(first.reviewId);
    expect(first).toEqual({ reviewId: first.reviewId, outputMode: 'kilo' });
    expect(second).toEqual({ reviewId: second.reviewId, outputMode: 'kilo' });
    expect(firstRow?.status).toBe('cancelled');
    expect(secondRow?.status).toBe('pending');
    expect(secondRow?.manualConfig?.outputMode).toBe('kilo');
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledWith({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });
  });

  it('replays the review an accepted start created when a retry carries the same operation key', async () => {
    const caller = await createCallerForUser(testUser.id);
    const operationKey = '0f7b7d0e-9d43-4d8f-9a11-2b0c3d4e5f60';

    const first = await caller.personalReviewAgent.createManualReviewJob({
      platform: 'github',
      url: prUrl,
      modelSlug: 'test-model',
      operationKey,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // The retry a stalled start sends: the first attempt was already accepted,
    // its response lost, so the same key must resolve to the same review.
    const retry = await caller.personalReviewAgent.createManualReviewJob({
      platform: 'github',
      url: prUrl,
      modelSlug: 'test-model',
      operationKey,
    });

    expect(retry).toEqual(first);
    // The replay repeats no provider read and creates no second row.
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const rows = await db
      .select({
        id: cloud_agent_code_reviews.id,
        manualOperationKey: cloud_agent_code_reviews.manual_operation_key,
      })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, repo));

    expect(rows).toEqual([{ id: first.reviewId, manualOperationKey: operationKey }]);
  });

  it('refuses an operation key that already produced a review for another change', async () => {
    const caller = await createCallerForUser(testUser.id);
    const operationKey = '4b2b6b0f-1234-4c9a-8f1d-0a1b2c3d4e5f';

    await caller.personalReviewAgent.createManualReviewJob({
      platform: 'github',
      url: prUrl,
      modelSlug: 'test-model',
      operationKey,
    });

    const rejection = await caller.personalReviewAgent
      .createManualReviewJob({
        platform: 'github',
        url: `https://github.com/${repo}/pull/2`,
        modelSlug: 'test-model',
        operationKey,
      })
      .then(
        () => {
          throw new Error('Expected createManualReviewJob to reject');
        },
        error => error as { code?: string; message?: string }
      );

    expect(rejection.code).toBe('CONFLICT');
    expect(rejection.message).toBe('operation_key_reuse_mismatch');
  });

  // The local (DEBUG_SHOW_DEV_UI) path reads the pull request from the provider's
  // public API. A provider failure there used to escape as a raw Error, so tRPC
  // answered 500 and the client showed a generic failure. Each case below must
  // resolve to an actionable client error code instead of INTERNAL_SERVER_ERROR.
  it.each([
    { status: 404, expectedCode: 'NOT_FOUND', expectedMessage: 'could not find that pull request' },
    {
      status: 403,
      expectedCode: 'TOO_MANY_REQUESTS',
      expectedMessage: 'rate-limited the request',
    },
    { status: 500, expectedCode: 'BAD_GATEWAY', expectedMessage: 'unexpected response' },
  ])(
    'maps a public GitHub pull request fetch that fails with $status to $expectedCode',
    async ({ status, expectedCode, expectedMessage }) => {
      fetchSpy?.mockImplementation(async () => new Response('provider failure', { status }));
      const caller = await createCallerForUser(testUser.id);

      const rejection = await caller.personalReviewAgent
        .createManualReviewJob({
          platform: 'github',
          url: prUrl,
          modelSlug: 'test-model',
        })
        .then(
          () => {
            throw new Error('Expected createManualReviewJob to reject');
          },
          error => error as { code?: string; message?: string }
        );

      expect(rejection.code).toBe(expectedCode);
      expect(rejection.code).not.toBe('INTERNAL_SERVER_ERROR');
      expect(rejection.message).toContain(expectedMessage);
    }
  );

  it('maps a missing public GitLab merge request to an actionable GitLab error', async () => {
    fetchSpy?.mockImplementation(async () => new Response('Not Found', { status: 404 }));
    const caller = await createCallerForUser(testUser.id);

    const rejection = await caller.personalReviewAgent
      .createManualReviewJob({
        platform: 'gitlab',
        url: 'https://gitlab.com/group/project/-/merge_requests/1',
        modelSlug: 'test-model',
      })
      .then(
        () => {
          throw new Error('Expected createManualReviewJob to reject');
        },
        error => error as { code?: string; message?: string }
      );

    expect(rejection.code).toBe('NOT_FOUND');
    expect(rejection.message).toContain('GitLab');
    expect(rejection.message).toContain('merge request');
    expect(rejection.message).not.toContain('pull request');
  });

  it('maps a public GitLab rate limit to TOO_MANY_REQUESTS', async () => {
    fetchSpy?.mockImplementation(async () => new Response('Too Many Requests', { status: 429 }));
    const caller = await createCallerForUser(testUser.id);

    const rejection = await caller.personalReviewAgent
      .createManualReviewJob({
        platform: 'gitlab',
        url: 'https://gitlab.com/group/project/-/merge_requests/1',
        modelSlug: 'test-model',
      })
      .then(
        () => {
          throw new Error('Expected createManualReviewJob to reject');
        },
        error => error as { code?: string; message?: string }
      );

    expect(rejection.code).toBe('TOO_MANY_REQUESTS');
    expect(rejection.message).toContain('rate-limited the request');
  });

  // GitLab returns 429 for rate limits; a 403 is a permission error and must not
  // be reported to the user as a rate limit.
  it('does not map a public GitLab 403 to a rate-limit error', async () => {
    fetchSpy?.mockImplementation(async () => new Response('Forbidden', { status: 403 }));
    const caller = await createCallerForUser(testUser.id);

    const rejection = await caller.personalReviewAgent
      .createManualReviewJob({
        platform: 'gitlab',
        url: 'https://gitlab.com/group/project/-/merge_requests/1',
        modelSlug: 'test-model',
      })
      .then(
        () => {
          throw new Error('Expected createManualReviewJob to reject');
        },
        error => error as { code?: string; message?: string }
      );

    expect(rejection.code).toBe('BAD_GATEWAY');
    expect(rejection.message).toContain('unexpected response');
    expect(rejection.message).not.toContain('rate-limited');
  });

  // A provider that answers with an unparseable body was reached; the error must
  // say so rather than claiming the provider was unreachable, and keep the cause.
  it('reports an unparseable provider response as unexpected, not unreachable', async () => {
    fetchSpy?.mockImplementation(
      async () =>
        new Response('not json', { status: 200, headers: { 'Content-Type': 'application/json' } })
    );
    const caller = await createCallerForUser(testUser.id);

    const rejection = await caller.personalReviewAgent
      .createManualReviewJob({
        platform: 'github',
        url: prUrl,
        modelSlug: 'test-model',
      })
      .then(
        () => {
          throw new Error('Expected createManualReviewJob to reject');
        },
        error => error as { code?: string; message?: string; cause?: unknown }
      );

    expect(rejection.code).toBe('BAD_GATEWAY');
    expect(rejection.message).toContain('unexpected response');
    expect(rejection.message).not.toContain('Could not reach');
    // The original parse error is kept as the cause rather than dropped.
    expect((rejection.cause as Error | undefined)?.message).toContain('JSON');
  });

  // A well-formed JSON body that does not match the provider's documented shape
  // is also a reached-but-unusable response, not an unreachable provider.
  it('reports a provider response that fails schema validation as unexpected', async () => {
    fetchSpy?.mockImplementation(
      async () =>
        new Response(JSON.stringify({ unexpected: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const caller = await createCallerForUser(testUser.id);

    const rejection = await caller.personalReviewAgent
      .createManualReviewJob({
        platform: 'github',
        url: prUrl,
        modelSlug: 'test-model',
      })
      .then(
        () => {
          throw new Error('Expected createManualReviewJob to reject');
        },
        error => error as { code?: string; message?: string; cause?: unknown }
      );

    expect(rejection.code).toBe('BAD_GATEWAY');
    expect(rejection.message).toContain('unexpected response');
    expect(rejection.message).not.toContain('Could not reach');
    expect(rejection.cause).toBeDefined();
  });

  it('maps a provider network failure to a client error instead of a 500', async () => {
    const networkError = new TypeError('fetch failed');
    fetchSpy?.mockImplementation(async () => {
      throw networkError;
    });
    const caller = await createCallerForUser(testUser.id);

    const rejection = await caller.personalReviewAgent
      .createManualReviewJob({
        platform: 'github',
        url: prUrl,
        modelSlug: 'test-model',
      })
      .then(
        () => {
          throw new Error('Expected createManualReviewJob to reject');
        },
        error => error as { code?: string; message?: string; cause?: unknown }
      );

    expect(rejection.code).toBe('BAD_GATEWAY');
    expect(rejection.message).toContain('Could not reach GitHub');
    expect(rejection.cause).toBe(networkError);
  });
});

describe('review agent config REVIEW.md setting', () => {
  let testUser: User;
  let adminUser: User;
  let organization: Organization;

  beforeAll(async () => {
    testUser = await insertTestUser();
    adminUser = await insertTestUser({
      google_user_email: 'code-review-admin@example.com',
      is_admin: true,
    });
    organization = await createTestOrganization('Review Config Org', testUser.id, 0, {}, false);
  });

  beforeEach(() => {
    mockFetchBitbucketPullRequest.mockResolvedValue(providerBitbucketPullRequest());
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    mockSyncWebhooksForRepositories.mockResolvedValue({
      result: { created: [], updated: [], deleted: [], errors: [] },
      updatedWebhooks: {},
    });
  });

  async function insertBitbucketIntegration(providerScopes = BITBUCKET_REQUIRED_SCOPES) {
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_organization_id: organization.id,
        owned_by_user_id: null,
        created_by_user_id: testUser.id,
        platform: 'bitbucket',
        integration_type: 'workspace_access_token',
        platform_account_id: BITBUCKET_WORKSPACE_UUID,
        platform_account_login: 'acme',
        platform_installation_id: null,
        repository_access: 'all',
        repositories: [
          {
            id: BITBUCKET_REPOSITORY_UUID,
            name: 'API',
            full_name: 'acme/api',
            private: true,
            default_branch: 'main',
          },
        ],
        repositories_synced_at: '2026-06-24T08:00:00.000Z',
        integration_status: 'active',
        metadata: { displayName: 'Acme Workspace' },
      })
      .returning();
    if (!integration) throw new Error('Expected Bitbucket integration');

    await db.insert(platform_access_token_credentials).values({
      platform_integration_id: integration.id,
      token_encrypted: 'encrypted-token',
      provider_credential_type: 'workspace_access_token',
      provider_scopes: providerScopes,
      provider_verified_at: '2026-06-24T08:00:00.000Z',
      credential_version: 1,
      last_validated_at: '2026-06-24T08:00:00.000Z',
    });

    return integration;
  }

  async function insertBitbucketConfig(input: {
    enabled: boolean;
    repositoryIds?: Array<number | string>;
    overrides?: Record<string, unknown>;
  }) {
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'bitbucket',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: input.repositoryIds ?? [BITBUCKET_REPOSITORY_UUID],
        gate_threshold: 'off',
        disable_review_md: true,
        review_memory_enabled: false,
        review_analytics_enabled: false,
        ...input.overrides,
      },
      is_enabled: input.enabled,
      created_by: testUser.id,
    });
  }

  async function expectEnablementRaceRejected(
    mutateAfterEnsure: (integrationId: string) => Promise<void>,
    expectedCode: string
  ) {
    const integration = await insertBitbucketIntegration();
    await insertBitbucketConfig({ enabled: false });
    mockEnsureBitbucketCodeReviewWorkspaceWebhook.mockImplementationOnce(async () => {
      await mutateAfterEnsure(integration.id);
      return {
        success: true,
        webhook: {
          uuid: '55555555-5555-4555-8555-555555555555',
          callbackUrl: 'https://app.kilo.ai/api/webhooks/bitbucket/test',
          active: true,
          events: ['pullrequest:created'],
          secretSet: true,
        },
      };
    });
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.organizations.reviewAgent.toggleReviewAgent({
        organizationId: organization.id,
        platform: 'bitbucket',
        isEnabled: true,
      })
    ).rejects.toMatchObject({ code: expectedCode });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.owned_by_organization_id, organization.id),
        eq(agent_configs.platform, 'bitbucket')
      ),
    });
    expect(stored?.is_enabled).toBe(false);
    expect(mockEnsureBitbucketCodeReviewWorkspaceWebhook).toHaveBeenCalledTimes(1);
  }

  afterEach(async () => {
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.owned_by_organization_id, organization.id));
    await db
      .delete(agent_configs)
      .where(
        and(
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.owned_by_user_id, testUser.id)
        )
      );
    await db
      .delete(agent_configs)
      .where(
        and(
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.owned_by_organization_id, organization.id)
        )
      );
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_user_id, testUser.id));
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, organization.id));
    await db
      .delete(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organization.id));
    mockGetValidGitLabToken.mockReset();
    mockSyncWebhooksForRepositories.mockReset();
    mockEnsureBitbucketCodeReviewWorkspaceWebhook.mockReset();
    mockDeleteBitbucketCodeReviewWorkspaceWebhooksBestEffort.mockReset();
    mockEnsureBotUserForOrg.mockReset();
    mockFetchBitbucketPullRequest.mockReset();
    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organization.id),
          eq(
            organization_memberships.kilo_user_id,
            generateBotUserId(organization.id, 'code-review')
          )
        )
      );
    await db
      .delete(kilocode_users)
      .where(eq(kilocode_users.id, generateBotUserId(organization.id, 'code-review')));
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, organization.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, adminUser.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  it('returns disableReviewMd true for personal default config', async () => {
    const caller = await createCallerForUser(testUser.id);

    const config = await caller.personalReviewAgent.getReviewConfig({ platform: 'github' });

    expect(config.disableReviewMd).toBe(true);
    expect(config.actionRequired).toBeNull();
  });

  it('returns disableReviewMd true for organization default config', async () => {
    const caller = await createCallerForUser(testUser.id);

    const config = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'github',
    });

    expect(config.disableReviewMd).toBe(true);
    expect(config.actionRequired).toBeNull();
  });

  it('returns UI-safe Bitbucket Code Reviewer readiness from stored scopes and cache', async () => {
    const integration = await insertBitbucketIntegration();
    const caller = await createCallerForUser(testUser.id);

    const readiness = await caller.organizations.reviewAgent.getBitbucketReadiness({
      organizationId: organization.id,
    });

    expect(readiness).toEqual({
      connected: true,
      ready: true,
      integrationId: integration.id,
      workspace: {
        uuid: BITBUCKET_WORKSPACE_UUID,
        slug: 'acme',
        displayName: 'Acme Workspace',
      },
      missingRequiredScopes: [],
      repositoryCache: {
        status: 'available',
        repositories: [
          expect.objectContaining({
            id: BITBUCKET_REPOSITORY_UUID,
            fullName: 'acme/api',
          }),
        ],
        syncedAt: '2026-06-24T08:00:00.000Z',
      },
      canManage: true,
      canTriggerManualReview: false,
    });
    expect(JSON.stringify(readiness)).not.toContain('encrypted-token');
    expect(readiness).not.toHaveProperty('providerScopes');
  });

  it('refuses a grantless platform admin starting a Bitbucket Code Reviewer job', async () => {
    await insertBitbucketIntegration();
    await insertBitbucketConfig({ enabled: true });
    const caller = await createSessionCallerForUser(adminUser.id);

    await expect(
      caller.organizations.reviewAgent.triggerBitbucketCodeReview({
        organizationId: organization.id,
        pullRequestUrl: 'https://bitbucket.org/acme/api/pull-requests/42',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(mockFetchBitbucketPullRequest).not.toHaveBeenCalled();
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
    const reviews = await db
      .select()
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.owned_by_organization_id, organization.id));
    expect(reviews).toEqual([]);
  });

  it('rejects manual Bitbucket Code Reviewer triggers from non-admin organization owners', async () => {
    await insertBitbucketIntegration();
    await insertBitbucketConfig({ enabled: true });
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.organizations.reviewAgent.triggerBitbucketCodeReview({
        organizationId: organization.id,
        pullRequestUrl: 'https://bitbucket.org/acme/api/pull-requests/42',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockFetchBitbucketPullRequest).not.toHaveBeenCalled();
  });

  it('refuses a platform admin off the admin network before starting a Bitbucket review', async () => {
    await insertBitbucketIntegration();
    await insertBitbucketConfig({ enabled: true });
    const env: Record<string, string | undefined> = process.env;
    const original = { VERCEL: env.VERCEL, ADMIN_ALLOWED_NETWORKS: env.ADMIN_ALLOWED_NETWORKS };
    env.VERCEL = '1';
    env.ADMIN_ALLOWED_NETWORKS = '203.0.113.0/24';
    resetAdminNetworkConfigForTest();
    try {
      // A staff browser session, so the network check is the only refusal.
      const offNetwork = await createSessionCallerForUser(adminUser.id, {
        headers: { 'x-vercel-forwarded-for': '198.51.100.1' },
      });

      await expect(
        offNetwork.organizations.reviewAgent.triggerBitbucketCodeReview({
          organizationId: organization.id,
          pullRequestUrl: 'https://bitbucket.org/acme/api/pull-requests/42',
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringContaining('Cloudflare WARP'),
      });
      expect(mockFetchBitbucketPullRequest).not.toHaveBeenCalled();
      const reviews = await db
        .select()
        .from(cloud_agent_code_reviews)
        .where(eq(cloud_agent_code_reviews.owned_by_organization_id, organization.id));
      expect(reviews).toEqual([]);
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete env[key];
        else env[key] = value;
      }
      resetAdminNetworkConfigForTest();
    }
  });

  it('saves a new Bitbucket config disabled without hook work and round-trips UUIDs', async () => {
    await insertBitbucketIntegration();
    const caller = await createCallerForUser(testUser.id);

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      platform: 'bitbucket',
      reviewStyle: 'strict',
      focusAreas: ['correctness'],
      modelSlug: 'test-model',
      repositorySelectionMode: 'selected',
      selectedRepositoryIds: [BITBUCKET_REPOSITORY_UUID],
      manuallyAddedRepositories: [
        { id: 99, name: 'Manual', full_name: 'manual/repo', private: true },
      ],
      gateThreshold: 'critical',
      disableReviewMd: false,
      autoResolveFixedThreads: true,
      skipBotPullRequests: false,
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.owned_by_organization_id, organization.id),
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'bitbucket')
      ),
    });
    const returned = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'bitbucket',
    });

    expect(mockEnsureBitbucketCodeReviewWorkspaceWebhook).not.toHaveBeenCalled();
    expect(stored?.is_enabled).toBe(false);
    expect(stored?.config).toEqual(
      expect.objectContaining({
        selected_repository_ids: [BITBUCKET_REPOSITORY_UUID],
        repository_selection_mode: 'selected',
        manually_added_repositories: [],
        gate_threshold: 'off',
        disable_review_md: true,
        auto_resolve_fixed_threads: false,
        skip_bot_pull_requests: true,
        review_memory_enabled: false,
        review_analytics_enabled: false,
      })
    );
    expect(returned.selectedRepositoryIds).toEqual([BITBUCKET_REPOSITORY_UUID]);
    expect(returned).toEqual(
      expect.objectContaining({
        gateThreshold: 'off',
        disableReviewMd: true,
        reviewMemoryEnabled: false,
        manuallyAddedRepositories: [],
      })
    );
  });

  it.each(['github', 'gitlab'] as const)(
    'keeps %s config reads numeric when stored data contains a string ID',
    async platform => {
      await db.insert(agent_configs).values({
        owned_by_organization_id: organization.id,
        agent_type: 'code_review',
        platform,
        config: {
          review_style: 'balanced',
          focus_areas: [],
          model_slug: 'test-model',
          selected_repository_ids: [101, BITBUCKET_REPOSITORY_UUID],
        },
        is_enabled: false,
        created_by: testUser.id,
      });
      const caller = await createCallerForUser(testUser.id);

      const config = await caller.organizations.reviewAgent.getReviewConfig({
        organizationId: organization.id,
        platform,
      });

      expect(config.selectedRepositoryIds).toEqual([101]);
    }
  );

  it.each(['github', 'gitlab'] as const)(
    'accepts only numeric repository IDs when saving %s organization config',
    async platform => {
      if (platform === 'gitlab') {
        await db.insert(platform_integrations).values({
          owned_by_organization_id: organization.id,
          platform: 'gitlab',
          integration_type: 'oauth',
          integration_status: 'active',
          repositories: [
            { id: 101, name: 'one', full_name: 'group/one', private: true },
            { id: 202, name: 'two', full_name: 'group/two', private: true },
          ],
          repositories_synced_at: new Date().toISOString(),
          metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
        });
      }
      const caller = await createCallerForUser(testUser.id);
      const input = {
        organizationId: organization.id,
        platform,
        reviewStyle: 'balanced' as const,
        focusAreas: [],
        modelSlug: 'test-model',
        repositorySelectionMode: 'selected' as const,
        autoConfigureWebhooks: false,
      };

      await caller.organizations.reviewAgent.saveReviewConfig({
        ...input,
        selectedRepositoryIds: [101, 202],
      });
      await expect(
        caller.organizations.reviewAgent.saveReviewConfig({
          ...input,
          selectedRepositoryIds: [101, BITBUCKET_REPOSITORY_UUID],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      const stored = await db.query.agent_configs.findFirst({
        where: and(
          eq(agent_configs.owned_by_organization_id, organization.id),
          eq(agent_configs.platform, platform)
        ),
      });
      expect(stored?.config).toEqual(
        expect.objectContaining({ selected_repository_ids: [101, 202] })
      );
    }
  );

  it('rejects non-selected, empty, and non-cached Bitbucket repository selections', async () => {
    await insertBitbucketIntegration();
    const caller = await createCallerForUser(testUser.id);
    const baseInput = {
      organizationId: organization.id,
      platform: 'bitbucket' as const,
      reviewStyle: 'balanced' as const,
      focusAreas: [],
      modelSlug: 'test-model',
    };

    await expect(
      caller.organizations.reviewAgent.saveReviewConfig({
        ...baseInput,
        repositorySelectionMode: 'all',
        selectedRepositoryIds: [BITBUCKET_REPOSITORY_UUID],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.organizations.reviewAgent.saveReviewConfig({
        ...baseInput,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.organizations.reviewAgent.saveReviewConfig({
        ...baseInput,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [101],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.organizations.reviewAgent.saveReviewConfig({
        ...baseInput,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: ['33333333-3333-4333-8333-333333333333'],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('ensures the Bitbucket workspace hook before persisting an enabled config save', async () => {
    await insertBitbucketIntegration();
    await insertBitbucketConfig({ enabled: true });
    mockEnsureBitbucketCodeReviewWorkspaceWebhook.mockImplementationOnce(async () => {
      const current = await db.query.agent_configs.findFirst({
        where: and(
          eq(agent_configs.owned_by_organization_id, organization.id),
          eq(agent_configs.platform, 'bitbucket')
        ),
      });
      expect(current?.config).toEqual(expect.objectContaining({ review_style: 'balanced' }));
      return {
        success: true,
        webhook: {
          uuid: '55555555-5555-4555-8555-555555555555',
          callbackUrl: 'https://app.kilo.ai/api/webhooks/bitbucket/test',
          active: true,
          events: ['pullrequest:created'],
          secretSet: true,
        },
      };
    });
    const caller = await createCallerForUser(testUser.id);

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      platform: 'bitbucket',
      reviewStyle: 'strict',
      focusAreas: [],
      modelSlug: 'test-model',
      repositorySelectionMode: 'selected',
      selectedRepositoryIds: [BITBUCKET_REPOSITORY_UUID],
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.owned_by_organization_id, organization.id),
        eq(agent_configs.platform, 'bitbucket')
      ),
    });
    expect(mockEnsureBitbucketCodeReviewWorkspaceWebhook).toHaveBeenCalledTimes(1);
    expect(stored?.config).toEqual(expect.objectContaining({ review_style: 'strict' }));
    expect(stored?.is_enabled).toBe(true);
  });

  it('preserves the old enabled Bitbucket config when hook ensure fails', async () => {
    await insertBitbucketIntegration();
    await insertBitbucketConfig({ enabled: true });
    mockEnsureBitbucketCodeReviewWorkspaceWebhook.mockResolvedValueOnce({
      success: false,
      reason: 'temporarily_unavailable',
    });
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.organizations.reviewAgent.saveReviewConfig({
        organizationId: organization.id,
        platform: 'bitbucket',
        reviewStyle: 'strict',
        focusAreas: [],
        modelSlug: 'test-model',
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: [BITBUCKET_REPOSITORY_UUID],
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.owned_by_organization_id, organization.id),
        eq(agent_configs.platform, 'bitbucket')
      ),
    });
    expect(stored?.config).toEqual(expect.objectContaining({ review_style: 'balanced' }));
    expect(stored?.is_enabled).toBe(true);
  });

  it('rejects Bitbucket enable when connection scopes are incomplete', async () => {
    await insertBitbucketIntegration(['account', 'repository', 'repository:write']);
    await insertBitbucketConfig({ enabled: false });
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.organizations.reviewAgent.toggleReviewAgent({
        organizationId: organization.id,
        platform: 'bitbucket',
        isEnabled: true,
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.owned_by_organization_id, organization.id),
        eq(agent_configs.platform, 'bitbucket')
      ),
    });
    expect(stored?.is_enabled).toBe(false);
    expect(mockEnsureBotUserForOrg).not.toHaveBeenCalled();
    expect(mockEnsureBitbucketCodeReviewWorkspaceWebhook).not.toHaveBeenCalled();
  });

  it('rejects Bitbucket enable without a saved configuration', async () => {
    await insertBitbucketIntegration();
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.organizations.reviewAgent.toggleReviewAgent({
        organizationId: organization.id,
        platform: 'bitbucket',
        isEnabled: true,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockEnsureBotUserForOrg).not.toHaveBeenCalled();
    expect(mockEnsureBitbucketCodeReviewWorkspaceWebhook).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'blocked_at',
      blockedAt: '2026-06-24T12:00:00.000Z',
      blockedReason: null,
    },
    {
      name: 'blocked_reason',
      blockedAt: null,
      blockedReason: 'policy_violation',
    },
  ])('rejects Bitbucket enable when the existing Code Reviewer bot has $name', async testCase => {
    await insertBitbucketIntegration();
    await insertBitbucketConfig({ enabled: false });
    const botId = generateBotUserId(organization.id, 'code-review');
    await insertTestUser({
      id: botId,
      is_bot: true,
      blocked_at: testCase.blockedAt,
      blocked_reason: testCase.blockedReason,
    });
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: botId,
      role: 'member',
    });
    const actualBotUserService = jest.requireActual<typeof BotUserService>(
      '@/lib/bot-users/bot-user-service'
    );
    mockEnsureBotUserForOrg.mockImplementationOnce(actualBotUserService.ensureBotUserForOrg);
    const caller = await createCallerForUser(testUser.id);

    try {
      await expect(
        caller.organizations.reviewAgent.toggleReviewAgent({
          organizationId: organization.id,
          platform: 'bitbucket',
          isEnabled: true,
        })
      ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
      expect(mockEnsureBitbucketCodeReviewWorkspaceWebhook).not.toHaveBeenCalled();
    } finally {
      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, organization.id),
            eq(organization_memberships.kilo_user_id, botId)
          )
        );
      await db.delete(kilocode_users).where(eq(kilocode_users.id, botId));
    }
  });

  it('keeps Bitbucket locally disabled when enable hook setup fails', async () => {
    await insertBitbucketIntegration();
    await insertBitbucketConfig({ enabled: false });
    mockEnsureBitbucketCodeReviewWorkspaceWebhook.mockResolvedValueOnce({
      success: false,
      reason: 'temporarily_unavailable',
    });
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.organizations.reviewAgent.toggleReviewAgent({
        organizationId: organization.id,
        platform: 'bitbucket',
        isEnabled: true,
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.owned_by_organization_id, organization.id),
        eq(agent_configs.platform, 'bitbucket')
      ),
    });
    expect(stored?.is_enabled).toBe(false);
    expect(mockEnsureBotUserForOrg).toHaveBeenCalledWith(organization.id, 'code-review');
  });

  it('keeps Bitbucket locally disabled and explains invalid callback origin setup', async () => {
    await insertBitbucketIntegration();
    await insertBitbucketConfig({ enabled: false });
    mockEnsureBitbucketCodeReviewWorkspaceWebhook.mockRejectedValueOnce(
      new BitbucketCodeReviewWebhookConfigurationError('callback_origin_invalid')
    );
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.organizations.reviewAgent.toggleReviewAgent({
        organizationId: organization.id,
        platform: 'bitbucket',
        isEnabled: true,
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining('BITBUCKET_CODE_REVIEW_WEBHOOK_BASE_URL'),
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.owned_by_organization_id, organization.id),
        eq(agent_configs.platform, 'bitbucket')
      ),
    });
    expect(stored?.is_enabled).toBe(false);
    expect(mockEnsureBotUserForOrg).toHaveBeenCalledWith(organization.id, 'code-review');
  });

  it('enables Bitbucket locally only after bot and workspace hook setup succeed', async () => {
    await insertBitbucketIntegration();
    await insertBitbucketConfig({ enabled: false });
    mockEnsureBitbucketCodeReviewWorkspaceWebhook.mockImplementationOnce(async () => {
      const current = await db.query.agent_configs.findFirst({
        where: and(
          eq(agent_configs.owned_by_organization_id, organization.id),
          eq(agent_configs.platform, 'bitbucket')
        ),
      });
      expect(current?.is_enabled).toBe(false);
      return {
        success: true,
        webhook: {
          uuid: '55555555-5555-4555-8555-555555555555',
          callbackUrl: 'https://app.kilo.ai/api/webhooks/bitbucket/test',
          active: true,
          events: ['pullrequest:created'],
          secretSet: true,
        },
      };
    });
    const caller = await createCallerForUser(testUser.id);

    await caller.organizations.reviewAgent.toggleReviewAgent({
      organizationId: organization.id,
      platform: 'bitbucket',
      isEnabled: true,
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.owned_by_organization_id, organization.id),
        eq(agent_configs.platform, 'bitbucket')
      ),
    });
    expect(stored?.is_enabled).toBe(true);
    expect(mockEnsureBotUserForOrg.mock.invocationCallOrder[0]).toBeLessThan(
      mockEnsureBitbucketCodeReviewWorkspaceWebhook.mock.invocationCallOrder[0]
    );
  });

  it('rejects enable when the Bitbucket integration identity changes after hook ensure', async () => {
    await expectEnablementRaceRejected(async integrationId => {
      await db
        .update(platform_integrations)
        .set({ platform_account_id: '33333333-3333-4333-8333-333333333333' })
        .where(eq(platform_integrations.id, integrationId));
    }, 'CONFLICT');
  });

  it('rejects enable when connection scopes change after hook ensure', async () => {
    await expectEnablementRaceRejected(async integrationId => {
      await db
        .update(platform_access_token_credentials)
        .set({ provider_scopes: ['account', 'repository', 'repository:write'] })
        .where(eq(platform_access_token_credentials.platform_integration_id, integrationId));
    }, 'PRECONDITION_FAILED');
  });

  it('rejects enable when selected repositories become invalid after hook ensure', async () => {
    await expectEnablementRaceRejected(async () => {
      await db
        .update(agent_configs)
        .set({
          config: {
            review_style: 'balanced',
            focus_areas: [],
            model_slug: 'test-model',
            repository_selection_mode: 'selected',
            selected_repository_ids: ['44444444-4444-4444-8444-444444444444'],
          },
        })
        .where(
          and(
            eq(agent_configs.owned_by_organization_id, organization.id),
            eq(agent_configs.platform, 'bitbucket')
          )
        );
    }, 'BAD_REQUEST');
  });

  it('disables Bitbucket locally before best-effort hook deletion', async () => {
    await insertBitbucketIntegration();
    await insertBitbucketConfig({ enabled: true });
    mockDeleteBitbucketCodeReviewWorkspaceWebhooksBestEffort.mockImplementationOnce(async () => {
      const current = await db.query.agent_configs.findFirst({
        where: and(
          eq(agent_configs.owned_by_organization_id, organization.id),
          eq(agent_configs.platform, 'bitbucket')
        ),
      });
      expect(current?.is_enabled).toBe(false);
    });
    const caller = await createCallerForUser(testUser.id);

    await caller.organizations.reviewAgent.toggleReviewAgent({
      organizationId: organization.id,
      platform: 'bitbucket',
      isEnabled: false,
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.owned_by_organization_id, organization.id),
        eq(agent_configs.platform, 'bitbucket')
      ),
    });
    expect(stored?.is_enabled).toBe(false);
    expect(stored?.config).toEqual(
      expect.objectContaining({ selected_repository_ids: [BITBUCKET_REPOSITORY_UUID] })
    );
    expect(mockDeleteBitbucketCodeReviewWorkspaceWebhooksBestEffort).toHaveBeenCalledTimes(1);
  });

  it('rejects personal Bitbucket Code Reviewer config and toggle procedures', async () => {
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.personalReviewAgent.getReviewConfig({ platform: 'bitbucket' as 'github' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.personalReviewAgent.saveReviewConfig({
        platform: 'bitbucket' as 'github',
        reviewStyle: 'balanced',
        focusAreas: [],
        modelSlug: 'test-model',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.personalReviewAgent.toggleReviewAgent({
        platform: 'bitbucket' as 'github',
        isEnabled: true,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('returns actionRequired runtime state for personal config', async () => {
    const caller = await createCallerForUser(testUser.id);
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'github',
      config: { disable_review_md: true },
      is_enabled: false,
      created_by: testUser.id,
      runtime_state: {
        code_review_action_required: {
          reason: 'byok_invalid_key',
          detectedAt: '2026-05-28T00:00:00.000Z',
          lastSeenAt: '2026-05-28T00:00:00.000Z',
          lastErrorMessage:
            'Code Reviewer was disabled because the selected BYOK API key is invalid or has been revoked. Update the key or choose another model, then enable Code Reviewer again.',
        },
      },
    });

    const config = await caller.personalReviewAgent.getReviewConfig({ platform: 'github' });

    expect(config.isEnabled).toBe(false);
    expect(config.actionRequired).toEqual(expect.objectContaining({ reason: 'byok_invalid_key' }));
  });

  it('preserves disabled state when saving an existing personal config', async () => {
    const caller = await createCallerForUser(testUser.id);
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'github',
      config: { disable_review_md: true },
      is_enabled: false,
      created_by: testUser.id,
    });

    await caller.personalReviewAgent.saveReviewConfig({
      platform: 'github',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
      disableReviewMd: true,
    });

    const config = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });

    expect(config?.is_enabled).toBe(false);
  });

  it('does not enable Code Reviewer when a fresh personal config is saved without isEnabled', async () => {
    const caller = await createCallerForUser(testUser.id);

    // No pre-existing agent_configs row: this sub-setting save creates it.
    // Regression guard — the insert default used to be `?? true`, which
    // silently turned on auto-reviews the moment a user edited any setting.
    await caller.personalReviewAgent.saveReviewConfig({
      platform: 'github',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
      disableReviewMd: true,
    });

    const config = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });

    expect(config?.is_enabled).toBe(false);
  });

  it('creates an enabled personal config when enabling with no stored config', async () => {
    const caller = await createCallerForUser(testUser.id);

    // No pre-existing agent_configs row: enabling must create one. The toggle
    // used to update zero rows, report success, and leave the switch enabled
    // locally, so the next save stored the row as disabled.
    const result = await caller.personalReviewAgent.toggleReviewAgent({
      platform: 'github',
      isEnabled: true,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        isEnabled: true,
        config: expect.objectContaining({ isEnabled: true }),
      })
    );
    const config = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });

    expect(config?.is_enabled).toBe(true);
    expect(config?.config).toEqual(
      expect.objectContaining({
        review_style: 'balanced',
        repository_selection_mode: 'all',
        disable_review_md: true,
        review_guideline_source_repositories: [],
      })
    );
  });

  it('keeps a saved config when a first enable conflicts with an existing row', async () => {
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'github',
      config: { review_style: 'strict', model_slug: 'saved-model' },
      is_enabled: false,
      created_by: testUser.id,
    });

    // Simulate the insert branch of a first enable whose earlier read saw no row.
    await createOrEnableAgentConfigForOwner({
      owner: { type: 'user', id: testUser.id },
      agentType: 'code_review',
      platform: 'github',
      createdBy: testUser.id,
      config: createDefaultCodeReviewConfig(),
    });

    const config = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });

    expect(config?.is_enabled).toBe(true);
    expect(config?.config).toEqual(
      expect.objectContaining({ review_style: 'strict', model_slug: 'saved-model' })
    );
  });

  it('stores the selected repository mode when a personal GitLab agent is enabled for the first time', async () => {
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.toggleReviewAgent({ platform: 'gitlab', isEnabled: true });

    const config = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'gitlab'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });

    expect(config?.is_enabled).toBe(true);
    expect(config?.config).toEqual(
      expect.objectContaining({
        repository_selection_mode: 'selected',
        selected_repository_ids: [],
      })
    );
  });

  it('does not create a personal config when disabling with no stored config', async () => {
    const caller = await createCallerForUser(testUser.id);

    const result = await caller.personalReviewAgent.toggleReviewAgent({
      platform: 'github',
      isEnabled: false,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        isEnabled: false,
        config: expect.objectContaining({ isEnabled: false }),
      })
    );
    const config = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });

    expect(config).toBeUndefined();
  });

  it('preserves personal review feature settings during a full config save', async () => {
    const caller = await createCallerForUser(testUser.id);
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'github',
      config: {
        review_memory_enabled: true,
        review_analytics_enabled: true,
      },
      is_enabled: false,
      created_by: testUser.id,
    });

    await caller.personalReviewAgent.saveReviewConfig({
      platform: 'github',
      reviewStyle: 'strict',
      focusAreas: ['correctness'],
      modelSlug: 'test-model',
      repositorySelectionMode: 'selected',
      selectedRepositoryIds: [101, 202],
    });

    const config = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });

    expect(config?.config).toEqual(
      expect.objectContaining({
        review_style: 'strict',
        selected_repository_ids: [101, 202],
        review_memory_enabled: true,
        review_analytics_enabled: true,
      })
    );
  });

  it('keeps previous GitLab repository ids for webhook synchronization', async () => {
    const caller = await createCallerForUser(testUser.id);
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        selected_repository_ids: [101, 202],
        review_memory_enabled: true,
        review_analytics_enabled: true,
      },
      is_enabled: false,
      created_by: testUser.id,
    });
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: true },
        { id: 202, name: 'two', full_name: 'group/two', private: true },
        { id: 303, name: 'three', full_name: 'group/three', private: true },
      ],
      repositories_synced_at: new Date().toISOString(),
      metadata: {
        webhook_secret: 'webhook-secret',
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: {},
      },
    });

    await caller.personalReviewAgent.saveReviewConfig({
      platform: 'gitlab',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
      repositorySelectionMode: 'selected',
      selectedRepositoryIds: [202, 303],
    });

    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-token',
      { secret: 'webhook-secret', integrationId: expect.any(String) },
      [202, 303],
      [101, 202],
      {},
      'https://gitlab.example.com'
    );
  });

  it('preserves organization review feature settings during a full config save', async () => {
    const caller = await createCallerForUser(testUser.id);
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'github',
      config: {
        review_memory_enabled: true,
        review_analytics_enabled: true,
      },
      is_enabled: false,
      created_by: testUser.id,
    });

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      reviewStyle: 'lenient',
      focusAreas: ['maintainability'],
      modelSlug: 'test-model',
    });

    const config = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.owned_by_organization_id, organization.id)
      ),
    });

    expect(config?.config).toEqual(
      expect.objectContaining({
        review_style: 'lenient',
        review_memory_enabled: true,
        review_analytics_enabled: true,
      })
    );
  });

  it('clears actionRequired state when toggling personal Code Reviewer', async () => {
    const caller = await createCallerForUser(testUser.id);
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'github',
      config: { disable_review_md: true },
      is_enabled: false,
      created_by: testUser.id,
      runtime_state: {
        code_review_action_required: {
          reason: 'github_installation_required',
          detectedAt: '2026-05-28T00:00:00.000Z',
          lastSeenAt: '2026-05-28T00:00:00.000Z',
          lastErrorMessage:
            'Code Reviewer was disabled because Kilo cannot access this repository with an active GitHub App installation. Update the GitHub App installation, then enable Code Reviewer again.',
        },
      },
    });

    await caller.personalReviewAgent.toggleReviewAgent({ platform: 'github', isEnabled: true });

    const config = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });

    expect(config?.is_enabled).toBe(true);
    expect(JSON.stringify(config?.runtime_state)).not.toContain('code_review_action_required');
  });

  it('persists personal disableReviewMd true as disable_review_md true', async () => {
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.saveReviewConfig({
      platform: 'github',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
      disableReviewMd: true,
    });

    const config = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });

    expect(config?.config).toEqual(
      expect.objectContaining({
        disable_review_md: true,
        review_memory_enabled: false,
        review_analytics_enabled: false,
      })
    );
    expect(config?.config).not.toHaveProperty('max_review_time_minutes');

    const refetched = await caller.personalReviewAgent.getReviewConfig({ platform: 'github' });
    expect(refetched.disableReviewMd).toBe(true);
    expect(refetched).not.toHaveProperty('maxReviewTimeMinutes');
  });

  it.each(['personal', 'organization'] as const)(
    'persists, patches, preserves, and clears the %s guideline allowlist',
    async scope => {
      const caller = await createCallerForUser(testUser.id);
      const input = {
        platform: 'github' as const,
        reviewStyle: 'balanced' as const,
        focusAreas: [],
        modelSlug: 'test-model',
        reviewGuidelineSourceRepositories: ['acme/guidelines'],
      };
      if (scope === 'personal') await caller.personalReviewAgent.saveReviewConfig(input);
      else
        await caller.organizations.reviewAgent.saveReviewConfig({
          ...input,
          organizationId: organization.id,
        });
      const get = () =>
        scope === 'personal'
          ? caller.personalReviewAgent.getReviewConfig({ platform: 'github' })
          : caller.organizations.reviewAgent.getReviewConfig({
              platform: 'github',
              organizationId: organization.id,
            });
      const patch = (value: {
        reviewStyle?: 'strict';
        reviewGuidelineSourceRepositories?: string[];
      }) =>
        scope === 'personal'
          ? caller.personalReviewAgent.patchReviewConfig({ platform: 'github', ...value })
          : caller.organizations.reviewAgent.patchReviewConfig({
              platform: 'github',
              organizationId: organization.id,
              ...value,
            });
      expect((await get()).reviewGuidelineSourceRepositories).toEqual(['acme/guidelines']);
      await patch({ reviewStyle: 'strict' });
      expect((await get()).reviewGuidelineSourceRepositories).toEqual(['acme/guidelines']);
      await patch({ reviewGuidelineSourceRepositories: ['acme/other'] });
      expect((await get()).reviewGuidelineSourceRepositories).toEqual(['acme/other']);
      const saved = await db.query.agent_configs.findFirst({
        where: and(
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.platform, 'github'),
          scope === 'personal'
            ? eq(agent_configs.owned_by_user_id, testUser.id)
            : eq(agent_configs.owned_by_organization_id, organization.id)
        ),
      });
      expect(saved?.config).toEqual(
        expect.objectContaining({ review_guideline_source_repositories: ['acme/other'] })
      );
      await patch({ reviewGuidelineSourceRepositories: [] });
      expect((await get()).reviewGuidelineSourceRepositories).toEqual([]);
      await expect(
        patch({ reviewGuidelineSourceRepositories: ['https://example.com/policy'] })
      ).rejects.toThrow();
      await expect(
        patch({ reviewGuidelineSourceRepositories: Array(101).fill('acme/guidelines') })
      ).rejects.toThrow();
    }
  );

  it.each(['personal', 'organization'] as const)(
    'persists, preserves, and clears the %s auto-resolve setting',
    async scope => {
      const caller = await createCallerForUser(testUser.id);
      const base = {
        platform: 'github' as const,
        reviewStyle: 'balanced' as const,
        focusAreas: [],
        modelSlug: 'test-model',
      };
      const save = (value: { autoResolveFixedThreads?: boolean }) =>
        scope === 'personal'
          ? caller.personalReviewAgent.saveReviewConfig({ ...base, ...value })
          : caller.organizations.reviewAgent.saveReviewConfig({
              ...base,
              organizationId: organization.id,
              ...value,
            });
      const get = () =>
        scope === 'personal'
          ? caller.personalReviewAgent.getReviewConfig({ platform: 'github' })
          : caller.organizations.reviewAgent.getReviewConfig({
              platform: 'github',
              organizationId: organization.id,
            });
      const patch = (value: { reviewStyle?: 'strict'; autoResolveFixedThreads?: boolean }) =>
        scope === 'personal'
          ? caller.personalReviewAgent.patchReviewConfig({ platform: 'github', ...value })
          : caller.organizations.reviewAgent.patchReviewConfig({
              platform: 'github',
              organizationId: organization.id,
              ...value,
            });

      expect((await get()).autoResolveFixedThreads).toBe(false);
      await save({ autoResolveFixedThreads: true });
      expect((await get()).autoResolveFixedThreads).toBe(true);

      // An unrelated patch keeps the value (field-merge).
      await patch({ reviewStyle: 'strict' });
      expect((await get()).autoResolveFixedThreads).toBe(true);

      // A save from a client that does not know the key keeps the value.
      await save({});
      expect((await get()).autoResolveFixedThreads).toBe(true);

      const saved = await db.query.agent_configs.findFirst({
        where: and(
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.platform, 'github'),
          scope === 'personal'
            ? eq(agent_configs.owned_by_user_id, testUser.id)
            : eq(agent_configs.owned_by_organization_id, organization.id)
        ),
      });
      expect(saved?.config).toEqual(expect.objectContaining({ auto_resolve_fixed_threads: true }));

      await patch({ autoResolveFixedThreads: false });
      expect((await get()).autoResolveFixedThreads).toBe(false);
    }
  );

  it.each(['personal', 'organization'] as const)(
    'reads a non-boolean %s auto-resolve value as off',
    async scope => {
      const caller = await createCallerForUser(testUser.id);
      await db.insert(agent_configs).values({
        agent_type: 'code_review',
        platform: 'github',
        is_enabled: true,
        created_by: testUser.id,
        ...(scope === 'personal'
          ? { owned_by_user_id: testUser.id }
          : { owned_by_organization_id: organization.id }),
        config: {
          review_style: 'balanced',
          focus_areas: [],
          model_slug: 'test-model',
          auto_resolve_fixed_threads: 'yes',
        },
      });

      const config =
        scope === 'personal'
          ? await caller.personalReviewAgent.getReviewConfig({ platform: 'github' })
          : await caller.organizations.reviewAgent.getReviewConfig({
              platform: 'github',
              organizationId: organization.id,
            });

      expect(config.autoResolveFixedThreads).toBe(false);
    }
  );

  it('persists organization disableReviewMd true as disable_review_md true', async () => {
    const caller = await createCallerForUser(testUser.id);

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
      disableReviewMd: true,
    });

    const config = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.owned_by_organization_id, organization.id)
      ),
    });

    expect(config?.config).toEqual(
      expect.objectContaining({
        disable_review_md: true,
        review_memory_enabled: false,
        review_analytics_enabled: false,
      })
    );
    expect(config?.config).not.toHaveProperty('max_review_time_minutes');

    const refetched = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'github',
    });
    expect(refetched.disableReviewMd).toBe(true);
    expect(refetched).not.toHaveProperty('maxReviewTimeMinutes');
  });

  it('persists omitted personal disableReviewMd as true by default', async () => {
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.saveReviewConfig({
      platform: 'github',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
    });

    const config = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });

    expect(config?.config).toEqual(expect.objectContaining({ disable_review_md: true }));
    expect(config?.config).not.toHaveProperty('max_review_time_minutes');
  });

  it('persists omitted organization disableReviewMd as true by default', async () => {
    const caller = await createCallerForUser(testUser.id);

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
    });

    const config = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.owned_by_organization_id, organization.id)
      ),
    });

    expect(config?.config).toEqual(expect.objectContaining({ disable_review_md: true }));
    expect(config?.config).not.toHaveProperty('max_review_time_minutes');
  });

  it('forces GitLab repository_selection_mode to selected on a full save with the mode omitted', async () => {
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.com' },
    });
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.saveReviewConfig({
      platform: 'gitlab',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
      selectedRepositoryIds: [101],
      autoConfigureWebhooks: false,
    });

    const config = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'gitlab'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(config?.config).toEqual(
      expect.objectContaining({
        repository_selection_mode: 'selected',
        selected_repository_ids: [101],
      })
    );
  });

  it('forces GitLab repository_selection_mode to selected on a full save with the mode "all"', async () => {
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 202, name: 'two', full_name: 'group/two', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: { webhook_secret: 'webhook-secret' },
    });
    const caller = await createCallerForUser(testUser.id);

    const result = await caller.personalReviewAgent.saveReviewConfig({
      platform: 'gitlab',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
      repositorySelectionMode: 'all',
      selectedRepositoryIds: [202],
    });

    const config = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'gitlab'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(config?.config).toEqual(
      expect.objectContaining({
        repository_selection_mode: 'selected',
        selected_repository_ids: [202],
      })
    );
    // The clamp resolves the saved mode to 'selected', so the GitLab webhook
    // sync runs for the selection the client sent.
    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-token',
      { secret: 'webhook-secret', integrationId: expect.any(String) },
      [202],
      [],
      {},
      'https://gitlab.com'
    );
    expect(result.webhookSync).toEqual({ created: 0, updated: 0, deleted: 0, errors: [] });
  });

  it('clamps GitLab capability settings on personal read and patch writes', async () => {
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.com' },
    });
    await db.insert(agent_configs).values({
      agent_type: 'code_review',
      platform: 'gitlab',
      owned_by_user_id: testUser.id,
      is_enabled: false,
      created_by: testUser.id,
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'all',
        selected_repository_ids: [101],
        skip_bot_pull_requests: false,
      },
    });
    const caller = await createCallerForUser(testUser.id);

    const read = await caller.personalReviewAgent.getReviewConfig({ platform: 'gitlab' });
    expect(read.repositorySelectionMode).toBe('selected');
    expect(read.skipBotPullRequests).toBe(true);

    await caller.personalReviewAgent.patchReviewConfig({
      platform: 'gitlab',
      skipBotPullRequests: false,
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'gitlab'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored?.config).toEqual(
      expect.objectContaining({
        repository_selection_mode: 'selected',
        skip_bot_pull_requests: true,
      })
    );
  });

  it('retires preflighted grants and preserves the failure when a combined GitLab patch fails', async () => {
    const webSessionPepper = 'fixture-browser-pepper';
    const cookie = (await createBrowserBinding(true)).split(';')[0];
    const initial = await readBrowserAuthority(cookie, true);
    if (initial.kind !== 'initial') throw new Error('Missing test browser binding');
    const operation = crypto.randomUUID();
    await reserveBrowserAuthority(
      initial.authority.binding_hash,
      initial.authority.generation,
      operation,
      'issue'
    );
    const publication = await publishBrowserAuthority(
      initial.authority,
      operation,
      {
        generation: crypto.randomUUID(),
        family: 'uts',
        userId: testUser.id,
        credential: `${Buffer.alloc(32, 7).toString('base64url')}.${browserSessionPepperBinding(webSessionPepper)}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      true,
      cookie
    );
    if (!publication) throw new Error('Could not publish test browser authority');
    const headers = {
      cookie: publication.map(value => value.split(';')[0]).join('; '),
      'sec-fetch-site': 'same-origin',
    };
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
    });
    const setupMock = jest.mocked(browserSessions.browserSessionSetup);
    const originalSetup = setupMock.getMockImplementation();
    let grantId = '';
    const grantTargets: string[] = [];
    setupMock.mockImplementation(
      () =>
        ({
          appOrigin: 'https://example.test',
          environment: 'development',
          issuer: 'https://example.test',
          client: {
            createWorkflowGrant: async (_handle: string, request: { target: string }) => {
              grantId = crypto.randomUUID();
              grantTargets.push(request.target);
              return { kind: 'ok' as const, value: grantId };
            },
          },
        }) as unknown as ReturnType<typeof browserSessions.browserSessionSetup>
    );
    try {
      const [integration] = await db
        .insert(platform_integrations)
        .values({
          owned_by_user_id: testUser.id,
          platform: 'gitlab',
          integration_type: 'oauth',
          integration_status: 'active',
          repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
          repositories_synced_at: new Date().toISOString(),
          metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
        })
        .returning();
      if (!integration) throw new Error('Missing GitLab integration fixture');
      const target = `review-installation:${integration.id}`;
      mockEnrollSelectedGitLabProjects.mockRejectedValueOnce(
        new TRPCError({
          code: 'CONFLICT',
          message: 'GitLab authorization changed. Reload the integration and try again.',
        })
      );
      const caller = await createSessionCallerForUser(testUser.id, {
        browserSessionFamily: 'uts',
        interactiveUtsBrowser: true,
        webSessionPepper,
        headers,
      });

      await expect(
        caller.personalReviewAgent.patchReviewConfig({
          platform: 'gitlab',
          selectedRepositoryIds: [101],
          isEnabled: true,
        })
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'GitLab authorization changed. Reload the integration and try again.',
      });

      expect(grantTargets).toEqual([target]);
      const retirements = await db
        .select({ target: work_grant_root_retirements.target })
        .from(work_grant_root_retirements)
        .where(eq(work_grant_root_retirements.grant_id, grantId));
      expect(retirements).toEqual([{ target }]);
      const stored = await db.query.agent_configs.findFirst({
        where: and(
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.platform, 'gitlab'),
          eq(agent_configs.owned_by_user_id, testUser.id)
        ),
      });
      expect(stored).toBeUndefined();
    } finally {
      env.restore();
      setupMock.mockImplementation(originalSetup ?? (() => null));
      if (grantId) {
        await db
          .delete(work_grant_root_retirements)
          .where(eq(work_grant_root_retirements.grant_id, grantId));
      }
      await db
        .delete(web_browser_authorities)
        .where(eq(web_browser_authorities.binding_hash, initial.authority.binding_hash));
    }
  });

  it('saves ordinary settings without resuming an enabled reviewer whose grant is missing', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
    });
    const seed = {
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories_synced_at: new Date().toISOString(),
      repositories: [{ id: 101, name: 'first', full_name: 'fixture/first', private: true }],
    } as const;
    try {
      await db
        .insert(platform_integrations)
        .values({ ...seed, repositories: [...seed.repositories] });
      const [config] = await db
        .insert(agent_configs)
        .values({
          agent_type: 'code_review',
          platform: 'gitlab',
          owned_by_user_id: testUser.id,
          is_enabled: true,
          created_by: testUser.id,
          config: { repository_selection_mode: 'selected', selected_repository_ids: [101] },
        })
        .returning();
      const caller = await createCallerForUser(testUser.id);
      await caller.personalReviewAgent.patchReviewConfig({
        platform: 'gitlab',
        customInstructions: 'Check tests',
      });
      const saved = await db.query.agent_configs.findFirst({
        where: eq(agent_configs.id, config.id),
      });
      expect(saved?.config).toMatchObject({
        custom_instructions: 'Check tests',
        selected_repository_ids: [101],
      });
      expect(saved?.runtime_state?.uts_work_grants).toBeUndefined();
    } finally {
      env.restore();
    }
  });

  it('still removes the GitLab project webhook after immediate root publication fails', async () => {
    const deployment = jest.mocked(browserSessions.browserSessionSetup).mockReturnValueOnce(null);
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: testUser.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        repositories: [
          { id: 101, name: 'one', full_name: 'group/one', private: true },
          { id: 202, name: 'two', full_name: 'group/two', private: true },
        ],
        repositories_synced_at: new Date().toISOString(),
        metadata: { webhook_secret: 'fixture-webhook' },
      })
      .returning();
    const grant = crypto.randomUUID();
    const target = `review-installation:${integration.id}`;
    await db.insert(agent_configs).values({
      agent_type: 'code_review',
      platform: 'gitlab',
      owned_by_user_id: testUser.id,
      is_enabled: true,
      created_by: testUser.id,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [101, 202] },
      runtime_state: {
        uts_work_grants: { [target]: grant },
        uts_work_grant_integrations: { [target]: integration.id },
      },
    });
    const retirement = eq(work_grant_root_retirements.grant_id, grant);
    try {
      const caller = await createCallerForUser(testUser.id);
      await caller.personalReviewAgent.saveReviewConfig({
        platform: 'gitlab',
        reviewStyle: 'balanced',
        focusAreas: [],
        modelSlug: 'test-model',
        selectedRepositoryIds: [101],
      });
      expect(mockSyncWebhooksForRepositories).toHaveBeenLastCalledWith(
        'gitlab-token',
        { secret: 'fixture-webhook', integrationId: integration.id },
        [101],
        [101, 202],
        {},
        'https://gitlab.com'
      );
      const queued = await db.query.work_grant_root_retirements.findFirst({ where: retirement });
      expect(queued).toMatchObject({ grant_id: grant, target });
      expect(Date.parse(queued?.due_at ?? '')).toBeGreaterThan(Date.now());
    } finally {
      deployment.mockClear();
      await db.delete(work_grant_root_retirements).where(retirement);
    }
  });
});

describe('review agent config repository_selection_mode reads', () => {
  let testUser: User;
  let organization: Organization;

  beforeAll(async () => {
    testUser = await insertTestUser();
    organization = await createTestOrganization('Selection Mode Org', testUser.id, 0, {}, false);
  });

  afterEach(async () => {
    await db
      .delete(agent_configs)
      .where(
        or(
          eq(agent_configs.owned_by_user_id, testUser.id),
          eq(agent_configs.owned_by_organization_id, organization.id)
        )
      );
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, organization.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  it('reports selected for a personal GitLab config stored with the mode "all"', async () => {
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'all',
        selected_repository_ids: [101],
      },
      is_enabled: true,
      created_by: testUser.id,
    });
    const caller = await createCallerForUser(testUser.id);

    const returned = await caller.personalReviewAgent.getReviewConfig({ platform: 'gitlab' });

    expect(returned.repositorySelectionMode).toBe('selected');
    expect(returned.selectedRepositoryIds).toEqual([101]);
  });

  it('reports selected for the personal GitLab default config', async () => {
    const caller = await createCallerForUser(testUser.id);

    const returned = await caller.personalReviewAgent.getReviewConfig({ platform: 'gitlab' });

    expect(returned.repositorySelectionMode).toBe('selected');
    expect(returned.selectedRepositoryIds).toEqual([]);
  });

  it('reports all for the personal GitHub default config', async () => {
    const caller = await createCallerForUser(testUser.id);

    const returned = await caller.personalReviewAgent.getReviewConfig({ platform: 'github' });

    expect(returned.repositorySelectionMode).toBe('all');
  });

  it('reports selected for an organization GitLab config stored with the mode "all"', async () => {
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'all',
        selected_repository_ids: [303],
      },
      is_enabled: true,
      created_by: testUser.id,
    });
    const caller = await createCallerForUser(testUser.id);

    const returned = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'gitlab',
    });

    expect(returned.repositorySelectionMode).toBe('selected');
    expect(returned.selectedRepositoryIds).toEqual([303]);
  });

  it('reports selected for the organization GitLab default config', async () => {
    const caller = await createCallerForUser(testUser.id);

    const returned = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'gitlab',
    });

    expect(returned.repositorySelectionMode).toBe('selected');
  });

  it('keeps the organization Bitbucket default selected', async () => {
    const caller = await createCallerForUser(testUser.id);

    const returned = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'bitbucket',
    });

    expect(returned.repositorySelectionMode).toBe('selected');
  });
});

describe('codeReviewRouter attempts', () => {
  let testUser: User;
  let organization: Organization;
  const usageIds: string[] = [];

  beforeAll(async () => {
    testUser = await insertTestUser();
    organization = await createTestOrganization('Review Retry Org', testUser.id, 0, {}, false);
  });

  afterEach(async () => {
    if (usageIds.length > 0) {
      await db
        .delete(microdollar_usage_metadata)
        .where(inArray(microdollar_usage_metadata.id, usageIds));
      await db.delete(microdollar_usage).where(inArray(microdollar_usage.id, usageIds));
      usageIds.length = 0;
    }
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, REPO));
    await db.delete(cliSessions).where(eq(cliSessions.kilo_user_id, testUser.id));
    await db
      .delete(agent_configs)
      .where(
        or(
          eq(agent_configs.owned_by_user_id, testUser.id),
          eq(agent_configs.owned_by_organization_id, organization.id)
        )
      );
    mockCancelReview.mockReset();
    mockTryDispatchPendingReviews.mockReset();
    mockGetBlobContent.mockReset();
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, organization.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function insertEnabledAgentConfig(runtimeState: Record<string, unknown> = {}) {
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'github',
      config: { disable_review_md: true },
      is_enabled: true,
      runtime_state: runtimeState,
      created_by: testUser.id,
    });
  }

  async function insertEnabledBitbucketOrganizationConfig() {
    await db.insert(agent_configs).values({
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'bitbucket',
      config: { disable_review_md: true },
      is_enabled: true,
      runtime_state: {},
      created_by: testUser.id,
    });
  }

  it('returns attempts from get and preserves history during retrigger', async () => {
    await insertEnabledAgentConfig();
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues(testUser.id, 'running', {
          session_id: 'agent-first',
          cli_session_id: 'ses_first',
          status: 'failed',
          error_message: 'Container shutdown: SIGTERM',
          terminal_reason: 'sandbox_error',
          total_tokens_in: 1200,
          total_tokens_out: 300,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const caller = await createCallerForUser(testUser.id);
    const before = await caller.codeReviews.get({ reviewId: review.id });
    expect(before).toEqual(
      expect.objectContaining({
        success: true,
        attempts: [],
        tokenUsage: { input: 1200, output: 300, cached: 0 },
      })
    );

    await caller.codeReviews.retrigger({ reviewId: review.id });

    const after = await caller.codeReviews.get({ reviewId: review.id });
    expect(after).toEqual(
      expect.objectContaining({
        success: true,
        attempts: [
          expect.objectContaining({ session_id: 'agent-first', retry_reason: null }),
          expect.objectContaining({ retry_reason: 'manual_retrigger' }),
        ],
      })
    );

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });
    expect(storedReview?.status).toBe('pending');
    expect(storedReview?.session_id).toBeNull();
  });

  it('returns billing-derived display token usage from get', async () => {
    const sessionId = `ses_router_usage_${crypto.randomUUID()}`;
    const usageId = crypto.randomUUID();
    usageIds.push(usageId);

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues(testUser.id, 'completed', {
          cli_session_id: sessionId,
          created_at: '2026-06-18T09:00:00.000Z',
          started_at: '2026-06-18T09:10:00.000Z',
          completed_at: '2026-06-18T11:00:00.000Z',
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await db.insert(microdollar_usage).values({
      id: usageId,
      kilo_user_id: testUser.id,
      cost: 100,
      input_tokens: 1000,
      output_tokens: 200,
      cache_write_tokens: 100,
      cache_hit_tokens: 600,
      created_at: '2026-06-18T10:00:00.000Z',
      model: 'anthropic/claude-sonnet-4.6',
    });
    await db.insert(microdollar_usage_metadata).values({
      id: usageId,
      session_id: sessionId,
      created_at: '2026-06-18T10:00:00.000Z',
    });

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.codeReviews.get({ reviewId: review.id });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        tokenUsage: { input: 300, output: 200, cached: 700 },
      })
    );
  });

  it('returns the selected model for an in-flight review before usage is persisted', async () => {
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'github',
      config: { model_slug: 'openai/gpt-5' },
      is_enabled: true,
      runtime_state: {},
      created_by: testUser.id,
    });
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues(testUser.id, 'running', {
          session_id: 'agent-running',
          cli_session_id: 'ses_running',
          model: null,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.codeReviews.get({ reviewId: review.id });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        review: expect.objectContaining({
          model: 'openai/gpt-5',
          session_id: 'agent-running',
        }),
      })
    );
  });

  it('does not replace a historical review model with the current config', async () => {
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'github',
      config: { model_slug: 'openai/gpt-5' },
      is_enabled: true,
      runtime_state: {},
      created_by: testUser.id,
    });
    const sessionId = `ses_router_model_${crypto.randomUUID()}`;
    const usageId = crypto.randomUUID();
    usageIds.push(usageId);
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues(testUser.id, 'completed', {
          cli_session_id: sessionId,
          model: null,
          created_at: '2026-06-18T09:00:00.000Z',
          started_at: '2026-06-18T09:10:00.000Z',
          completed_at: '2026-06-18T11:00:00.000Z',
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await db.insert(microdollar_usage).values({
      id: usageId,
      kilo_user_id: testUser.id,
      cost: 100,
      input_tokens: 1000,
      output_tokens: 200,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      created_at: '2026-06-18T10:00:00.000Z',
      model: 'anthropic/claude-sonnet-4.6',
    });
    await db.insert(microdollar_usage_metadata).values({
      id: usageId,
      session_id: sessionId,
      created_at: '2026-06-18T10:00:00.000Z',
    });

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.codeReviews.get({ reviewId: review.id });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        review: expect.objectContaining({
          model: 'anthropic/claude-sonnet-4.6',
        }),
      })
    );
  });

  it('retrigger dispatches using the newly created attempt id', async () => {
    await insertEnabledAgentConfig();
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues(testUser.id, 'failed', {
          session_id: 'agent-first',
          cli_session_id: 'ses_first',
          error_message: 'Container shutdown: SIGTERM',
          terminal_reason: 'sandbox_error',
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const caller = await createCallerForUser(testUser.id);
    await caller.codeReviews.retrigger({ reviewId: review.id });

    const attempts = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, review.id));
    const latestAttempt = attempts.sort((a, b) => b.attempt_number - a.attempt_number)[0];

    expect(latestAttempt?.retry_reason).toBe('manual_retrigger');
    expect(mockTryDispatchPendingReviews).toHaveBeenCalled();
  });

  it('reports a retry whose dispatch left the review failed again', async () => {
    await insertEnabledAgentConfig();
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues(testUser.id, 'failed', {
          session_id: 'agent-first',
          cli_session_id: 'ses_first',
          error_message: 'Container shutdown: SIGTERM',
          terminal_reason: 'sandbox_error',
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const dispatchError =
      'Dispatch failed: could not reach the code review service. ' +
      'It may be offline — retry the review once it is running.';
    mockTryDispatchPendingReviews.mockImplementationOnce(async () => {
      // Real dispatch marks the reservation failed when the worker refuses it.
      await db
        .update(cloud_agent_code_reviews)
        .set({ status: 'failed', error_message: dispatchError })
        .where(eq(cloud_agent_code_reviews.id, review.id));
      return { dispatched: 0, notDispatched: 1, activeCount: 0 };
    });

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.codeReviews.retrigger({ reviewId: review.id });

    expect(result).toEqual({ success: false, error: dispatchError });
  });

  it('parallel retriggers dispatch once and the second is a conflict', async () => {
    await insertEnabledAgentConfig();
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues(testUser.id, 'failed', {
          session_id: 'agent-first',
          cli_session_id: 'ses_first',
          error_message: 'Container shutdown: SIGTERM',
          terminal_reason: 'sandbox_error',
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    // Pre-create the terminal attempt so both retriggers find an existing attempt and race
    // only on the status CAS (avoiding a concurrent attempt-creation race).
    await db.insert(cloud_agent_code_review_attempts).values({
      code_review_id: review.id,
      attempt_number: 1,
      session_id: 'agent-first',
      cli_session_id: 'ses_first',
      status: 'failed',
      terminal_reason: 'sandbox_error',
    });

    const caller = await createCallerForUser(testUser.id);

    const results = await Promise.allSettled([
      caller.codeReviews.retrigger({ reviewId: review.id }),
      caller.codeReviews.retrigger({ reviewId: review.id }),
    ]);

    // Exactly one call succeeds. The loser is either a CONFLICT (it reached the
    // status CAS and lost) or a BAD_REQUEST (it read 'pending' before the CAS
    // ran). Both are non-success outcomes; the test must not depend on which one.
    const fulfilled = results.filter(
      (r): r is PromiseFulfilledResult<SuccessResult<{ message: string }>> =>
        r.status === 'fulfilled'
    );
    expect(fulfilled).toHaveLength(1);
    expect(fulfilled[0].value.success).toBe(true);

    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(['CONFLICT', 'BAD_REQUEST']).toContain((rejected[0].reason as { code?: string }).code);

    // Exactly one dispatch and one retry attempt, regardless of which call won.
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(1);

    const attempts = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, review.id));
    const retryAttempts = attempts.filter(attempt => attempt.retry_reason === 'manual_retrigger');
    expect(retryAttempts).toHaveLength(1);
  });

  it('answers a conflict instead of a duplicate key error while another review is active for the pull request', async () => {
    await insertEnabledAgentConfig();
    const integration = await insertGitHubIntegration(testUser.id, 'standard');
    const prNumber = 987654;
    const [active] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues(testUser.id, 'pending', {
          platform_integration_id: integration.id,
          pr_number: prNumber,
          head_sha: 'sha-active-publisher',
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });
    const [failed] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues(testUser.id, 'failed', {
          platform_integration_id: integration.id,
          pr_number: prNumber,
          head_sha: 'sha-failed-publisher',
          terminal_reason: 'sandbox_error',
          error_message: 'Container shutdown: SIGTERM',
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });
    expect(active.id).not.toBe(failed.id);

    const caller = await createCallerForUser(testUser.id);
    const retrigger = () => caller.codeReviews.retrigger({ reviewId: failed.id });

    await expect(retrigger()).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'A code review is already in progress for this pull request.',
    });
    // A second retrigger for the same key gives the same answer, never a duplicate key error.
    await expect(retrigger()).rejects.toMatchObject({ code: 'CONFLICT' });

    const stored = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, failed.id),
    });
    expect(stored?.status).toBe('failed');
    const attempts = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, failed.id));
    expect(attempts.filter(attempt => attempt.retry_reason === 'manual_retrigger')).toHaveLength(0);
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
  });

  it('retries Bitbucket with its platform preserved and a fresh session attempt', async () => {
    await insertEnabledBitbucketOrganizationConfig();
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues(testUser.id, 'failed', {
          owned_by_user_id: null,
          owned_by_organization_id: organization.id,
          platform: 'bitbucket',
          session_id: 'agent-old-bitbucket',
          cli_session_id: 'ses_old_bitbucket',
          error_message: 'Container shutdown: SIGTERM',
          terminal_reason: 'sandbox_error',
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const caller = await createCallerForUser(testUser.id);
    await caller.codeReviews.retrigger({ reviewId: review.id });

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });
    const attempts = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, review.id));
    const retryAttempt = attempts.find(attempt => attempt.retry_reason === 'manual_retrigger');

    expect(storedReview).toEqual(
      expect.objectContaining({
        platform: 'bitbucket',
        status: 'pending',
        session_id: null,
        cli_session_id: null,
      })
    );
    expect(retryAttempt).toEqual(
      expect.objectContaining({ status: 'pending', session_id: null, cli_session_id: null })
    );
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledWith({
      type: 'org',
      id: organization.id,
      userId: testUser.id,
    });
  });

  it('blocks retrigger while Code Reviewer has action-required state', async () => {
    await insertEnabledAgentConfig({
      code_review_action_required: {
        reason: 'byok_invalid_key',
        detectedAt: '2026-05-28T00:00:00.000Z',
        lastSeenAt: '2026-05-28T00:00:00.000Z',
        lastErrorMessage:
          'Code Reviewer was disabled because the selected BYOK API key is invalid or has been revoked. Update the key or choose another model, then enable Code Reviewer again.',
      },
    });
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues(testUser.id, 'failed', {
          session_id: 'agent-first',
          cli_session_id: 'ses_first',
          error_message: 'Container shutdown: SIGTERM',
          terminal_reason: 'sandbox_error',
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const caller = await createCallerForUser(testUser.id);

    await expect(caller.codeReviews.retrigger({ reviewId: review.id })).rejects.toThrow(
      'Code Reviewer is disabled because configuration needs attention'
    );

    const attempts = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, review.id));
    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(attempts).toHaveLength(0);
    expect(storedReview?.status).toBe('failed');
    expect(mockTryDispatchPendingReviews).not.toHaveBeenCalled();
  });

  it('rejects stream info and transcript attempts from another review', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(reviewValues(testUser.id, 'running', { session_id: 'agent-review' }))
      .returning({ id: cloud_agent_code_reviews.id });
    const [otherReview] = await db
      .insert(cloud_agent_code_reviews)
      .values(reviewValues(testUser.id, 'running', { session_id: 'agent-other' }))
      .returning({ id: cloud_agent_code_reviews.id });
    const [otherAttempt] = await db
      .insert(cloud_agent_code_review_attempts)
      .values({
        code_review_id: otherReview.id,
        attempt_number: 1,
        status: 'running',
        session_id: 'agent-other',
      })
      .returning({ id: cloud_agent_code_review_attempts.id });

    const caller = await createCallerForUser(testUser.id);
    await expect(
      caller.codeReviews.getReviewStreamInfo({
        reviewId: review.id,
        attemptId: otherAttempt.id,
      })
    ).rejects.toThrow('Code review attempt not found');
    await expect(
      caller.codeReviews.getSessionMessages({
        reviewId: review.id,
        attemptId: otherAttempt.id,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Code review attempt not found' });
  });

  it('loads historical V1 session messages before and after a V2 retry', async () => {
    const cliSessionId = crypto.randomUUID();
    await db.insert(cliSessions).values({
      session_id: cliSessionId,
      kilo_user_id: testUser.id,
      title: 'Historical V1 code review',
      created_on_platform: 'vscode',
      ui_messages_blob_url: `sessions/${cliSessionId}/ui_messages.json`,
    });
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues(testUser.id, 'completed', {
          agent_version: 'v1',
          cli_session_id: cliSessionId,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });
    mockGetBlobContent.mockResolvedValue([
      {
        type: 'say',
        say: 'completion_result',
        text: 'Historical review result',
        ts: Date.now(),
      },
    ]);
    const fetchSpy = jest.spyOn(global, 'fetch');

    try {
      const caller = await createCallerForUser(testUser.id);
      const result = await caller.codeReviews.getSessionMessages({ reviewId: review.id });

      expect(result).toMatchObject({
        success: true,
        entries: [{ eventType: 'text', message: 'Historical review result' }],
      });
      expect(mockGetBlobContent).toHaveBeenCalledWith(`sessions/${cliSessionId}/ui_messages.json`);
      expect(fetchSpy).not.toHaveBeenCalled();

      const [attempt] = await db
        .insert(cloud_agent_code_review_attempts)
        .values({
          code_review_id: review.id,
          attempt_number: 1,
          status: 'completed',
          cli_session_id: cliSessionId,
        })
        .returning();
      await db
        .update(cloud_agent_code_reviews)
        .set({ agent_version: 'v2', status: 'running', cli_session_id: null })
        .where(eq(cloud_agent_code_reviews.id, review.id));

      await expect(
        caller.codeReviews.getSessionMessages({ reviewId: review.id, attemptId: attempt.id })
      ).resolves.toEqual(result);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('codeReviewRouter.getSessionMessages V2 authorization', () => {
  let ownerUser: User;
  let memberUser: User;
  let outsiderUser: User;
  let botUser: User;
  let organization: Organization;
  let otherOrganization: Organization;
  const repo = `${REPO}-transcript`;

  beforeAll(async () => {
    ownerUser = await insertTestUser();
    memberUser = await insertTestUser();
    outsiderUser = await insertTestUser();
    organization = await createTestOrganization(
      'Review Transcript Org',
      ownerUser.id,
      0,
      {},
      false
    );
    otherOrganization = await createTestOrganization(
      'Other Review Transcript Org',
      ownerUser.id,
      0,
      {},
      false
    );
    botUser = await insertTestUser({
      id: generateBotUserId(organization.id, 'code-review'),
      is_bot: true,
    });
  });

  beforeEach(async () => {
    await db
      .insert(organization_memberships)
      .values([
        { organization_id: organization.id, kilo_user_id: memberUser.id, role: 'member' },
        { organization_id: organization.id, kilo_user_id: botUser.id, role: 'member' },
      ])
      .onConflictDoNothing();
    mockFetchSessionSnapshot.mockResolvedValue({
      info: {},
      messages: [
        {
          info: { id: 'msg_review_progress', role: 'assistant', time: { created: 1 } },
          parts: [{ id: 'prt_review_progress', type: 'text', text: 'Review in progress' }],
        },
      ],
    } satisfies SessionSnapshot);
  });

  afterEach(async () => {
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, repo));
    await db
      .delete(cli_sessions_v2)
      .where(
        inArray(cli_sessions_v2.kilo_user_id, [
          ownerUser.id,
          memberUser.id,
          outsiderUser.id,
          botUser.id,
        ])
      );
    mockFetchSessionSnapshot.mockReset();
  });

  afterAll(async () => {
    await db
      .delete(organization_memberships)
      .where(
        inArray(organization_memberships.organization_id, [organization.id, otherOrganization.id])
      );
    await db
      .delete(organizations)
      .where(inArray(organizations.id, [organization.id, otherOrganization.id]));
    await db
      .delete(kilocode_users)
      .where(
        inArray(kilocode_users.id, [ownerUser.id, memberUser.id, outsiderUser.id, botUser.id])
      );
  });

  async function insertReviewWithSession(
    reviewOverrides: Partial<CodeReviewInsert> = {},
    sessionOverrides: Partial<typeof cli_sessions_v2.$inferInsert> = {}
  ) {
    const cloudAgentSessionId = `agent_review_transcript_${crypto.randomUUID()}`;
    const [session] = await db
      .insert(cli_sessions_v2)
      .values({
        session_id: `ses_review_transcript_${crypto.randomUUID()}`,
        cloud_agent_session_id: cloudAgentSessionId,
        kilo_user_id: botUser.id,
        organization_id: organization.id,
        ...sessionOverrides,
      })
      .returning();
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues(ownerUser.id, 'running', {
          repo_full_name: repo,
          owned_by_user_id: null,
          owned_by_organization_id: organization.id,
          session_id: cloudAgentSessionId,
          cli_session_id: session.session_id,
          ...reviewOverrides,
        })
      )
      .returning();
    return { review, session, cloudAgentSessionId };
  }

  it('reads a running bot-owned org transcript without granting generic session access', async () => {
    const { review, session, cloudAgentSessionId } = await insertReviewWithSession();
    const caller = await createCallerForUser(memberUser.id);

    const result = await caller.codeReviews.getSessionMessages({ reviewId: review.id });

    expect(result).toMatchObject({
      success: true,
      entries: [{ eventType: 'text', message: 'Review in progress' }],
    });
    expect(mockFetchSessionSnapshot).toHaveBeenCalledWith(session.session_id, botUser.id);
    await expect(
      verifyOrgOwnsSessionV2ByCloudAgentId(db, organization.id, memberUser.id, cloudAgentSessionId)
    ).resolves.toBeNull();
  });

  it('reads a completed review transcript from the paged history when the ingest export is empty', async () => {
    const { review, session } = await insertReviewWithSession({ status: 'completed' });
    mockFetchSessionSnapshot.mockResolvedValue({ info: {}, messages: [] });
    mockFetchSessionMessagesPage.mockResolvedValue({
      kiloSessionId: session.session_id,
      history: {
        messages: [
          {
            info: { id: 'msg_review_result', role: 'assistant', time: { created: 1 } },
            parts: [
              {
                id: 'part_review_result',
                type: 'text',
                text: 'Review result from paged history',
              },
            ],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      },
    });
    const caller = await createCallerForUser(memberUser.id);

    const result = await caller.codeReviews.getSessionMessages({ reviewId: review.id });

    expect(result).toMatchObject({
      success: true,
      entries: [{ eventType: 'text', message: 'Review result from paged history' }],
    });
    expect(mockFetchSessionMessagesPage).toHaveBeenCalledWith(
      session.session_id,
      botUser.id,
      expect.objectContaining({ limit: 100 })
    );
  });

  it('logs the mirrors that failed when a later one answers the transcript read', async () => {
    const { review, session } = await insertReviewWithSession({ status: 'completed' });
    mockFetchSessionSnapshot.mockRejectedValue(new Error('Snapshot worker down'));
    mockFetchSessionMessagesPage.mockResolvedValue({
      kiloSessionId: session.session_id,
      history: {
        messages: [
          {
            info: { id: 'msg_recovered', role: 'assistant', time: { created: 1 } },
            parts: [{ id: 'part_recovered', type: 'text', text: 'Recovered transcript line' }],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      },
    });
    mockLogExceptInTest.mockClear();
    const caller = await createCallerForUser(memberUser.id);

    const result = await caller.codeReviews.getSessionMessages({ reviewId: review.id });

    expect(result).toMatchObject({
      success: true,
      entries: [{ eventType: 'text', message: 'Recovered transcript line' }],
    });
    expect(mockLogExceptInTest.mock.calls).toEqual([
      [
        JSON.stringify({
          event: 'code_review_session_log_read',
          outcome: 'fallback',
          source: 'ingest-history',
          failedSources: ['transcript'],
        }),
      ],
    ]);
  });

  it('returns a failure instead of an empty transcript when the mirrors cannot be read', async () => {
    const { review } = await insertReviewWithSession({ status: 'completed' });
    mockFetchSessionSnapshot.mockRejectedValue(new Error('Snapshot worker down'));
    mockFetchSessionMessagesPage.mockRejectedValue(new Error('Session Ingest is unavailable'));
    mockLogExceptInTest.mockClear();
    const caller = await createCallerForUser(memberUser.id);

    const result = await caller.codeReviews.getSessionMessages({ reviewId: review.id });

    expect(result).toMatchObject({ success: false });
    expect(result).toHaveProperty(
      'error',
      expect.stringContaining('Failed to load the session transcript')
    );
    expect(mockLogExceptInTest.mock.calls).toEqual([
      [
        JSON.stringify({
          event: 'code_review_session_log_read',
          outcome: 'failed',
          sources: ['transcript', 'ingest-history'],
        }),
      ],
    ]);
  });

  it('shows the incomplete transcript when an earlier mirror failed but later ones report omissions', async () => {
    const { review } = await insertReviewWithSession({ status: 'completed' });
    mockFetchSessionSnapshot.mockRejectedValue(new Error('Snapshot worker down'));
    mockFetchSessionMessagesPage.mockResolvedValue({
      kiloSessionId: 'ses_omitted_only',
      history: { messages: [], nextCursor: null, omittedItemCount: 2 },
    });
    mockLogExceptInTest.mockClear();
    const caller = await createCallerForUser(memberUser.id);

    const result = await caller.codeReviews.getSessionMessages({ reviewId: review.id });

    expect(result).toMatchObject({
      success: true,
      entries: [
        { eventType: 'status', message: 'Transcript incomplete: 2 messages have missing content.' },
      ],
    });
    expect(mockLogExceptInTest.mock.calls).toEqual([
      [
        JSON.stringify({
          event: 'code_review_session_log_read',
          outcome: 'incomplete',
          failedSources: ['transcript'],
        }),
      ],
    ]);
  });

  it('denies outsiders and rechecks viewer membership on every transcript read', async () => {
    const { review } = await insertReviewWithSession();
    const memberCaller = await createCallerForUser(memberUser.id);
    const outsiderCaller = await createCallerForUser(outsiderUser.id);
    await expect(
      memberCaller.codeReviews.getSessionMessages({ reviewId: review.id })
    ).resolves.toMatchObject({ success: true, entries: [{ message: 'Review in progress' }] });
    mockFetchSessionSnapshot.mockClear();

    await expect(
      outsiderCaller.codeReviews.getSessionMessages({ reviewId: review.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organization.id),
          eq(organization_memberships.kilo_user_id, memberUser.id)
        )
      );

    await expect(
      memberCaller.codeReviews.getSessionMessages({ reviewId: review.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockFetchSessionSnapshot).not.toHaveBeenCalled();
  });

  it('resolves a selected runtime-only continuation to its original session and owner', async () => {
    const original = await insertReviewWithSession(
      { status: 'completed' },
      { kilo_user_id: ownerUser.id }
    );
    const { review } = await insertReviewWithSession();
    const [attempt] = await db
      .insert(cloud_agent_code_review_attempts)
      .values({
        code_review_id: review.id,
        attempt_number: 1,
        status: 'running',
        session_id: original.cloudAgentSessionId,
      })
      .returning();
    const caller = await createCallerForUser(memberUser.id);

    const result = await caller.codeReviews.getSessionMessages({
      reviewId: review.id,
      attemptId: attempt.id,
    });

    expect(result).toMatchObject({ success: true, entries: [{ message: 'Review in progress' }] });
    expect(mockFetchSessionSnapshot).toHaveBeenCalledWith(
      original.session.session_id,
      ownerUser.id
    );
  });

  it('does not fall back to the review when a selected attempt has no session IDs', async () => {
    const { review } = await insertReviewWithSession();
    const [attempt] = await db
      .insert(cloud_agent_code_review_attempts)
      .values({ code_review_id: review.id, attempt_number: 1, status: 'pending' })
      .returning();
    const caller = await createCallerForUser(memberUser.id);

    await expect(
      caller.codeReviews.getSessionMessages({ reviewId: review.id, attemptId: attempt.id })
    ).resolves.toEqual({ success: true, entries: [] });
    expect(mockFetchSessionSnapshot).not.toHaveBeenCalled();
  });

  it.each(['missing', 'for a different CLI session'] as const)(
    'returns no transcript when the runtime mapping is %s',
    async mapping => {
      const { review } = await insertReviewWithSession();
      const cloudAgentSessionId =
        mapping === 'missing'
          ? `agent_unmapped_${crypto.randomUUID()}`
          : (await insertReviewWithSession()).cloudAgentSessionId;
      await db
        .update(cloud_agent_code_reviews)
        .set({ session_id: cloudAgentSessionId })
        .where(eq(cloud_agent_code_reviews.id, review.id));
      const caller = await createCallerForUser(memberUser.id);

      await expect(caller.codeReviews.getSessionMessages({ reviewId: review.id })).resolves.toEqual(
        { success: true, entries: [] }
      );
      expect(mockFetchSessionSnapshot).not.toHaveBeenCalled();
    }
  );

  it.each(['another organization', 'personal scope'] as const)(
    'does not fetch an organization review session mapped to %s',
    async scope => {
      const { review } = await insertReviewWithSession(
        {},
        {
          kilo_user_id: ownerUser.id,
          organization_id: scope === 'personal scope' ? null : otherOrganization.id,
        }
      );
      const caller = await createCallerForUser(memberUser.id);

      await expect(caller.codeReviews.getSessionMessages({ reviewId: review.id })).resolves.toEqual(
        { success: true, entries: [] }
      );
      expect(mockFetchSessionSnapshot).not.toHaveBeenCalled();
    }
  );

  it.each(['another user', 'an organization'] as const)(
    'does not fetch a personal review session owned by %s',
    async owner => {
      const { review } = await insertReviewWithSession(
        { owned_by_user_id: ownerUser.id, owned_by_organization_id: null },
        {
          kilo_user_id: owner === 'another user' ? outsiderUser.id : ownerUser.id,
          organization_id: owner === 'an organization' ? organization.id : null,
        }
      );
      const caller = await createCallerForUser(ownerUser.id);

      await expect(caller.codeReviews.getSessionMessages({ reviewId: review.id })).resolves.toEqual(
        { success: true, entries: [] }
      );
      expect(mockFetchSessionSnapshot).not.toHaveBeenCalled();
    }
  );

  it.each(['organization', 'personal'] as const)(
    'reads scoped %s CLI-only history despite another owner having the same CLI ID',
    async scope => {
      const cliSessionId = `ses_history_${crypto.randomUUID()}`;
      await db.insert(cli_sessions_v2).values({
        session_id: cliSessionId,
        kilo_user_id: outsiderUser.id,
        organization_id: scope === 'organization' ? otherOrganization.id : null,
      });
      const { review, session } = await insertReviewWithSession(
        {
          status: 'completed',
          agent_version: null,
          session_id: null,
          owned_by_user_id: scope === 'personal' ? ownerUser.id : null,
          owned_by_organization_id: scope === 'organization' ? organization.id : null,
        },
        {
          session_id: cliSessionId,
          kilo_user_id: scope === 'personal' ? ownerUser.id : botUser.id,
          organization_id: scope === 'organization' ? organization.id : null,
        }
      );
      const caller = await createCallerForUser(scope === 'personal' ? ownerUser.id : memberUser.id);

      const result = await caller.codeReviews.getSessionMessages({ reviewId: review.id });

      expect(result).toMatchObject({ success: true, entries: [{ message: 'Review in progress' }] });
      expect(mockFetchSessionSnapshot).toHaveBeenCalledWith(cliSessionId, session.kilo_user_id);
    }
  );

  it('returns no transcript for ambiguous organization CLI-only history', async () => {
    const { review, session } = await insertReviewWithSession({ session_id: null });
    await db.insert(cli_sessions_v2).values({
      session_id: session.session_id,
      kilo_user_id: ownerUser.id,
      organization_id: organization.id,
    });
    const caller = await createCallerForUser(memberUser.id);

    await expect(caller.codeReviews.getSessionMessages({ reviewId: review.id })).resolves.toEqual({
      success: true,
      entries: [],
    });
    expect(mockFetchSessionSnapshot).not.toHaveBeenCalled();
  });
});

describe('codeReviewRouter.getSessionMessages session-source edge cases', () => {
  let testUser: User;

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  afterEach(async () => {
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, REPO));
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, testUser.id));
    await db.delete(cliSessions).where(eq(cliSessions.kilo_user_id, testUser.id));
    mockFetchSessionSnapshot.mockReset();
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  it('returns empty entries when both cli ids are missing', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(reviewValues(testUser.id, 'completed'))
      .returning({ id: cloud_agent_code_reviews.id });

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.codeReviews.getSessionMessages({ reviewId: review.id });

    expect(result).toEqual({ success: true, entries: [] });
    expect(mockFetchSessionSnapshot).not.toHaveBeenCalled();
  });

  it('returns success false when the snapshot fetch throws', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(reviewValues(testUser.id, 'completed', { cli_session_id: 'ses_snapshot_throw' }))
      .returning({ id: cloud_agent_code_reviews.id });
    await db.insert(cli_sessions_v2).values({
      session_id: 'ses_snapshot_throw',
      kilo_user_id: testUser.id,
    });
    mockFetchSessionSnapshot.mockRejectedValue(new Error('Snapshot worker down'));

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.codeReviews.getSessionMessages({ reviewId: review.id });

    expect(result).toMatchObject({ success: false });
    expect(result).toHaveProperty(
      'error',
      expect.stringContaining('Failed to load the session transcript')
    );
    expect(result).not.toHaveProperty('error', expect.stringContaining('Snapshot worker down'));
  });
});

describe('review agent config repository model overrides', () => {
  let testUser: User;
  let organization: Organization;

  beforeAll(async () => {
    testUser = await insertTestUser();
    organization = await createTestOrganization('Override Config Org', testUser.id, 0, {}, false);
  });

  afterEach(async () => {
    await db
      .delete(agent_configs)
      .where(
        or(
          eq(agent_configs.owned_by_user_id, testUser.id),
          eq(agent_configs.owned_by_organization_id, organization.id)
        )
      );
  });

  it('round-trips personal overrides independent of the selected repositories', async () => {
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.saveReviewConfig({
      platform: 'github',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
      repositorySelectionMode: 'selected',
      selectedRepositoryIds: [101],
      repositoryModelOverrides: [
        {
          repositoryId: 101,
          repoFullName: 'acme/api',
          modelSlug: 'openai/gpt-5',
          thinkingEffort: 'high',
        },
        // 202 is not in the trigger selection but overrides are independent of it.
        {
          repositoryId: 202,
          repoFullName: 'acme/other',
          modelSlug: 'openai/gpt-5',
          thinkingEffort: null,
        },
      ],
      autoConfigureWebhooks: false,
    });

    const returned = await caller.personalReviewAgent.getReviewConfig({ platform: 'github' });
    expect(returned.repositoryModelOverrides).toEqual([
      {
        repositoryId: 101,
        repoFullName: 'acme/api',
        modelSlug: 'openai/gpt-5',
        thinkingEffort: 'high',
      },
      {
        repositoryId: 202,
        repoFullName: 'acme/other',
        modelSlug: 'openai/gpt-5',
        thinkingEffort: null,
      },
    ]);
  });

  it('keeps personal overrides in all-repositories mode', async () => {
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.saveReviewConfig({
      platform: 'github',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
      repositorySelectionMode: 'all',
      selectedRepositoryIds: [],
      repositoryModelOverrides: [
        {
          repositoryId: 101,
          repoFullName: 'acme/api',
          modelSlug: 'openai/gpt-5',
          thinkingEffort: null,
        },
      ],
      autoConfigureWebhooks: false,
    });

    const returned = await caller.personalReviewAgent.getReviewConfig({ platform: 'github' });
    expect(returned.repositoryModelOverrides).toEqual([
      {
        repositoryId: 101,
        repoFullName: 'acme/api',
        modelSlug: 'openai/gpt-5',
        thinkingEffort: null,
      },
    ]);
  });

  it('clears personal overrides when an empty list is saved', async () => {
    const caller = await createCallerForUser(testUser.id);
    const saveWith = (
      repositoryModelOverrides: Array<{
        repositoryId: number;
        repoFullName: string;
        modelSlug: string;
        thinkingEffort: string | null;
      }>
    ) =>
      caller.personalReviewAgent.saveReviewConfig({
        platform: 'github',
        reviewStyle: 'balanced',
        focusAreas: [],
        modelSlug: 'test-model',
        repositorySelectionMode: 'all',
        selectedRepositoryIds: [],
        repositoryModelOverrides,
        autoConfigureWebhooks: false,
      });

    await saveWith([
      {
        repositoryId: 101,
        repoFullName: 'acme/api',
        modelSlug: 'openai/gpt-5',
        thinkingEffort: null,
      },
    ]);
    await saveWith([]);

    const returned = await caller.personalReviewAgent.getReviewConfig({ platform: 'github' });
    expect(returned.repositoryModelOverrides).toEqual([]);
  });

  it('round-trips organization github overrides independent of the selection', async () => {
    const caller = await createCallerForUser(testUser.id);

    await caller.organizations.reviewAgent.saveReviewConfig({
      organizationId: organization.id,
      platform: 'github',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
      repositorySelectionMode: 'selected',
      selectedRepositoryIds: [101],
      repositoryModelOverrides: [
        {
          repositoryId: 101,
          repoFullName: 'acme/api',
          modelSlug: 'openai/gpt-5',
          thinkingEffort: null,
        },
        {
          repositoryId: 202,
          repoFullName: 'acme/other',
          modelSlug: 'openai/gpt-5',
          thinkingEffort: null,
        },
      ],
      autoConfigureWebhooks: false,
    });

    const returned = await caller.organizations.reviewAgent.getReviewConfig({
      organizationId: organization.id,
      platform: 'github',
    });
    expect(returned.repositoryModelOverrides).toEqual([
      {
        repositoryId: 101,
        repoFullName: 'acme/api',
        modelSlug: 'openai/gpt-5',
        thinkingEffort: null,
      },
      {
        repositoryId: 202,
        repoFullName: 'acme/other',
        modelSlug: 'openai/gpt-5',
        thinkingEffort: null,
      },
    ]);
  });

  it('rejects duplicate repository overrides for the same repo', async () => {
    const caller = await createCallerForUser(testUser.id);
    await expect(
      caller.personalReviewAgent.saveReviewConfig({
        platform: 'github',
        reviewStyle: 'balanced',
        focusAreas: [],
        modelSlug: 'test-model',
        repositorySelectionMode: 'all',
        selectedRepositoryIds: [],
        repositoryModelOverrides: [
          {
            repositoryId: 101,
            repoFullName: 'acme/api',
            modelSlug: 'openai/gpt-5',
            thinkingEffort: null,
          },
          {
            repositoryId: 101,
            repoFullName: 'acme/api',
            modelSlug: 'anthropic/claude-sonnet-5',
            thinkingEffort: null,
          },
        ],
        autoConfigureWebhooks: false,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('review agent config source branch exclusions', () => {
  let testUser: User;

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  afterEach(async () => {
    await db.delete(agent_configs).where(eq(agent_configs.owned_by_user_id, testUser.id));
  });

  const basePersonalSave = {
    platform: 'github' as const,
    reviewStyle: 'balanced' as const,
    focusAreas: [] as string[],
    modelSlug: 'test-model',
    autoConfigureWebhooks: false,
  };

  it('round-trips trimmed names and distinct native IDs that share a display name', async () => {
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.saveReviewConfig({
      ...basePersonalSave,
      excludedBaseBranches: ['  release  ', 'production'],
      repositoryExcludedBaseBranches: [
        { repositoryId: 17, repoFullName: 'acme/one', branches: [' main '] },
        { repositoryId: 18, repoFullName: 'acme/one', branches: ['develop'] },
        { repositoryId: 19, repoFullName: 'acme/one', branches: ['release'] },
      ],
    });

    const returned = await caller.personalReviewAgent.getReviewConfig({ platform: 'github' });
    expect(returned.excludedBaseBranches).toEqual(['release', 'production']);
    expect(returned.repositoryExcludedBaseBranches).toEqual([
      { repositoryId: 17, repoFullName: 'acme/one', branches: ['main'] },
      { repositoryId: 18, repoFullName: 'acme/one', branches: ['develop'] },
      { repositoryId: 19, repoFullName: 'acme/one', branches: ['release'] },
    ]);
  });

  it('rejects a string repository ID for GitHub on save and patch, including the default platform', async () => {
    const caller = await createCallerForUser(testUser.id);
    const stringIdEntry = {
      repositoryId: '17',
      repoFullName: 'acme/one',
      branches: ['main'],
    };

    await expect(
      caller.personalReviewAgent.saveReviewConfig({
        reviewStyle: 'balanced',
        focusAreas: [],
        modelSlug: 'test-model',
        autoConfigureWebhooks: false,
        repositoryExcludedBaseBranches: [stringIdEntry],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      caller.personalReviewAgent.saveReviewConfig({
        ...basePersonalSave,
        repositoryExcludedBaseBranches: [stringIdEntry],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      caller.personalReviewAgent.patchReviewConfig({
        platform: 'github',
        repositoryExcludedBaseBranches: [stringIdEntry],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    // The patch platform is defaulted to GitHub too.
    await expect(
      caller.personalReviewAgent.patchReviewConfig({
        repositoryExcludedBaseBranches: [stringIdEntry],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('accepts numeric GitLab IDs on save and rejects a string ID on patch', async () => {
    const caller = await createCallerForUser(testUser.id);
    const gitlabEntry = { repositoryId: 42, repoFullName: 'group/project', branches: ['main'] };

    await caller.personalReviewAgent.saveReviewConfig({
      ...basePersonalSave,
      platform: 'gitlab',
      repositoryExcludedBaseBranches: [gitlabEntry],
    });
    const returned = await caller.personalReviewAgent.getReviewConfig({ platform: 'gitlab' });
    expect(returned.repositoryExcludedBaseBranches).toEqual([gitlabEntry]);

    await expect(
      caller.personalReviewAgent.patchReviewConfig({
        platform: 'gitlab',
        repositoryExcludedBaseBranches: [
          { repositoryId: '42', repoFullName: 'group/project', branches: ['main'] },
        ],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it.each(['github', 'gitlab'] as const)(
    'requires positive safe %s repository IDs on personal save and patch',
    async platform => {
      const caller = (await createCallerForUser(testUser.id)).personalReviewAgent;
      const entryFor = (repositoryId: number) => ({
        repositoryId,
        repoFullName: 'example/widgets',
        branches: ['release'],
      });
      const entries = [-1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1].map(entryFor);
      const rejection = {
        code: 'BAD_REQUEST',
        message: expect.stringContaining('positive safe integers'),
      };

      for (const entry of entries) {
        await expect(
          caller.saveReviewConfig({
            ...basePersonalSave,
            platform,
            repositoryExcludedBaseBranches: [entry],
          })
        ).rejects.toMatchObject(rejection);
        await expect(
          caller.patchReviewConfig({ platform, repositoryExcludedBaseBranches: [entry] })
        ).rejects.toMatchObject(rejection);
      }

      mockLogExceptInTest.mockClear();
      await expect(
        caller.patchReviewConfig({ platform, repositoryExcludedBaseBranches: entries })
      ).rejects.toMatchObject(rejection);
      expect(mockLogExceptInTest.mock.calls).toEqual([
        [JSON.stringify({ event: 'code_review.skip_branches_invalid_repository_id', platform })],
      ]);

      const saved = entryFor(1);
      const patched = entryFor(Number.MAX_SAFE_INTEGER);
      await caller.saveReviewConfig({
        ...basePersonalSave,
        platform,
        repositoryExcludedBaseBranches: [saved],
      });
      expect((await caller.getReviewConfig({ platform })).repositoryExcludedBaseBranches).toEqual([
        saved,
      ]);
      await caller.patchReviewConfig({ platform, repositoryExcludedBaseBranches: [patched] });
      expect((await caller.getReviewConfig({ platform })).repositoryExcludedBaseBranches).toEqual([
        patched,
      ]);
    }
  );

  it('does not overwrite a list a concurrent writer committed when the save omits it', async () => {
    const caller = await createCallerForUser(testUser.id);
    await caller.personalReviewAgent.saveReviewConfig({
      ...basePersonalSave,
      excludedBaseBranches: ['seed-global'],
      repositoryExcludedBaseBranches: [
        { repositoryId: 1, repoFullName: 'acme/seed', branches: ['seed'] },
      ],
    });

    await runWithConcurrentAgentConfigWrite({
      owner: { type: 'user', id: testUser.id },
      platform: 'github',
      concurrentConfigPatch: {
        excluded_base_branches: ['concurrent-global'],
        repository_excluded_base_branches: [
          { repository_id: 17, repo_full_name: 'acme/one', branches: ['concurrent'] },
        ],
        custom_instructions: 'concurrent',
      },
      // The save omits the repository list and explicitly clears the global list.
      settingsCall: () =>
        caller.personalReviewAgent.saveReviewConfig({
          ...basePersonalSave,
          excludedBaseBranches: [],
        }),
    });

    const returned = await caller.personalReviewAgent.getReviewConfig({ platform: 'github' });
    expect(returned.excludedBaseBranches).toEqual([]);
    expect(returned.repositoryExcludedBaseBranches).toEqual([
      { repositoryId: 17, repoFullName: 'acme/one', branches: ['concurrent'] },
    ]);
    // A full save replaces the unrelated field with the caller/default value, not the concurrent one.
    expect(returned.customInstructions).toBeNull();
  });

  it('does not overwrite concurrent lists when a patch omits them', async () => {
    const caller = await createCallerForUser(testUser.id);
    await caller.personalReviewAgent.saveReviewConfig({
      ...basePersonalSave,
      customInstructions: 'seed',
      excludedBaseBranches: ['seed-global'],
      repositoryExcludedBaseBranches: [
        { repositoryId: 1, repoFullName: 'acme/seed', branches: ['seed'] },
      ],
    });

    await runWithConcurrentAgentConfigWrite({
      owner: { type: 'user', id: testUser.id },
      platform: 'github',
      concurrentConfigPatch: {
        excluded_base_branches: ['concurrent-global'],
        repository_excluded_base_branches: [
          { repository_id: 17, repo_full_name: 'acme/one', branches: ['concurrent'] },
        ],
        custom_instructions: 'concurrent',
      },
      settingsCall: () =>
        caller.personalReviewAgent.patchReviewConfig({ platform: 'github', reviewStyle: 'strict' }),
    });

    const returned = await caller.personalReviewAgent.getReviewConfig({ platform: 'github' });
    expect(returned.excludedBaseBranches).toEqual(['concurrent-global']);
    expect(returned.repositoryExcludedBaseBranches).toEqual([
      { repositoryId: 17, repoFullName: 'acme/one', branches: ['concurrent'] },
    ]);
    // A patch writes the value it read before the concurrent commit, not the concurrent one.
    expect(returned.customInstructions).toBe('seed');
  });

  it('preserves each list omitted from a full save and clears only the explicit empty list', async () => {
    const caller = await createCallerForUser(testUser.id);
    const savedRepositoryEntry = {
      repositoryId: 17,
      repoFullName: 'acme/one',
      branches: ['main'],
    };

    await caller.personalReviewAgent.saveReviewConfig({
      ...basePersonalSave,
      excludedBaseBranches: ['release'],
      repositoryExcludedBaseBranches: [savedRepositoryEntry],
    });

    // Full save omitting both lists preserves both.
    await caller.personalReviewAgent.saveReviewConfig(basePersonalSave);
    let returned = await caller.personalReviewAgent.getReviewConfig({ platform: 'github' });
    expect(returned.excludedBaseBranches).toEqual(['release']);
    expect(returned.repositoryExcludedBaseBranches).toEqual([savedRepositoryEntry]);

    // Full save with one explicit empty list clears only that list.
    await caller.personalReviewAgent.saveReviewConfig({
      ...basePersonalSave,
      excludedBaseBranches: [],
    });
    returned = await caller.personalReviewAgent.getReviewConfig({ platform: 'github' });
    expect(returned.excludedBaseBranches).toEqual([]);
    expect(returned.repositoryExcludedBaseBranches).toEqual([savedRepositoryEntry]);
  });

  it('preserves both lists when a patch omits them and clears only the patched list', async () => {
    const caller = await createCallerForUser(testUser.id);
    const savedRepositoryEntry = {
      repositoryId: 17,
      repoFullName: 'acme/one',
      branches: ['main'],
    };

    await caller.personalReviewAgent.saveReviewConfig({
      ...basePersonalSave,
      excludedBaseBranches: ['release'],
      repositoryExcludedBaseBranches: [savedRepositoryEntry],
    });

    await caller.personalReviewAgent.patchReviewConfig({
      platform: 'github',
      reviewStyle: 'strict',
    });
    let returned = await caller.personalReviewAgent.getReviewConfig({ platform: 'github' });
    expect(returned.excludedBaseBranches).toEqual(['release']);
    expect(returned.repositoryExcludedBaseBranches).toEqual([savedRepositoryEntry]);

    await caller.personalReviewAgent.patchReviewConfig({
      platform: 'github',
      repositoryExcludedBaseBranches: [],
    });
    returned = await caller.personalReviewAgent.getReviewConfig({ platform: 'github' });
    expect(returned.excludedBaseBranches).toEqual(['release']);
    expect(returned.repositoryExcludedBaseBranches).toEqual([]);
  });

  it.each([
    { name: 'an internal whitespace branch name', branch: 'ma in' },
    { name: 'an over-long branch name', branch: 'a'.repeat(256) },
    { name: 'a control character', branch: 'main\u0007' },
  ])('rejects $name', async ({ branch }) => {
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.personalReviewAgent.saveReviewConfig({
        ...basePersonalSave,
        excludedBaseBranches: [branch],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('rejects too many owner-wide branches', async () => {
    const caller = await createCallerForUser(testUser.id);
    const branches = Array.from({ length: 101 }, (_, index) => `branch-${index}`);

    await expect(
      caller.personalReviewAgent.saveReviewConfig({
        ...basePersonalSave,
        excludedBaseBranches: branches,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('rejects duplicate branch names after trimming, within one list', async () => {
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.personalReviewAgent.saveReviewConfig({
        ...basePersonalSave,
        excludedBaseBranches: ['main', ' main '],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      caller.personalReviewAgent.saveReviewConfig({
        ...basePersonalSave,
        repositoryExcludedBaseBranches: [
          { repositoryId: 17, repoFullName: 'acme/one', branches: ['main', 'main'] },
        ],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('rejects a duplicate typed repository ID and an empty branch list', async () => {
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.personalReviewAgent.saveReviewConfig({
        ...basePersonalSave,
        repositoryExcludedBaseBranches: [
          { repositoryId: 17, repoFullName: 'acme/one', branches: ['main'] },
          { repositoryId: 17, repoFullName: 'acme/two', branches: ['develop'] },
        ],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      caller.personalReviewAgent.saveReviewConfig({
        ...basePersonalSave,
        repositoryExcludedBaseBranches: [
          { repositoryId: 17, repoFullName: 'acme/one', branches: [] },
        ],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('personalReviewAgent.patchReviewConfig', () => {
  let testUser: User;
  const createdInstallationIds: string[] = [];

  beforeAll(async () => {
    testUser = await insertTestUser();
  });
  afterEach(async () => {
    await db
      .delete(agent_configs)
      .where(
        and(
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.owned_by_user_id, testUser.id)
        )
      );
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_user_id, testUser.id));
    if (createdInstallationIds.length) {
      await db
        .delete(github_app_installations)
        .where(inArray(github_app_installations.id, [...createdInstallationIds]));
      createdInstallationIds.length = 0;
    }
    mockSyncWebhooksForRepositories.mockReset();
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  beforeEach(() => {
    mockGetValidGitLabToken.mockReset();
    mockSyncWebhooksForRepositories.mockReset();
    mockSyncWebhooksForRepositories.mockResolvedValue({
      result: { created: [], updated: [], deleted: [], errors: [] },
      updatedWebhooks: {},
    });
  });

  // Seeds a GitHub personal config with values that the patch should NOT
  // touch: manuallyAddedRepositories, repositoryModelOverrides, and the
  // review_memory_enabled / review_analytics_enabled feature flags. Each
  // round-trip test asserts all of these survive a mobile-shaped patch.
  async function seedPersonalGithubConfig() {
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'github',
      config: {
        review_style: 'balanced',
        focus_areas: ['bugs'],
        custom_instructions: 'be terse',
        model_slug: 'anthropic/claude-sonnet-5',
        thinking_effort: null,
        gate_threshold: 'off',
        repository_selection_mode: 'all',
        selected_repository_ids: [101, 202],
        manually_added_repositories: [
          { id: 9, name: 'manual', full_name: 'manual/repo', private: true },
        ],
        repository_model_overrides: [
          {
            repository_id: 101,
            repo_full_name: 'acme/api',
            model_slug: 'openai/gpt-5',
            thinking_effort: 'high',
          },
        ],
        disable_review_md: true,
        // A setting a patch may carry. `false` here proves a patch that omits
        // it keeps this value instead of resetting to the default.
        skip_bot_pull_requests: false,
        review_memory_enabled: true,
        review_analytics_enabled: true,
      },
      is_enabled: false,
      created_by: testUser.id,
    });
  }

  // Seeds a minimal personal config with an explicit selected_repository_ids
  // array, used by the delta repository save tests (P2-GH-45c).
  async function seedPersonalSelection(selectedRepositoryIds: number[]) {
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'github',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: selectedRepositoryIds,
      },
      is_enabled: false,
      created_by: testUser.id,
    });
  }

  it('creates a disabled config from the getReviewConfig defaults when none is stored', async () => {
    const caller = await createCallerForUser(testUser.id);
    const defaults = await caller.personalReviewAgent.getReviewConfig({ platform: 'github' });

    const result = await caller.personalReviewAgent.patchReviewConfig({
      platform: 'github',
      reviewStyle: 'strict',
      selectedRepositoryDelta: { add: [303], remove: [] },
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        webhookSync: null,
        config: {
          ...defaults,
          reviewStyle: 'strict',
          selectedRepositoryIds: [303],
        },
      })
    );
    expect(await caller.personalReviewAgent.getReviewConfig({ platform: 'github' })).toEqual({
      ...defaults,
      reviewStyle: 'strict',
      selectedRepositoryIds: [303],
    });
    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored?.is_enabled).toBe(false);
  });

  it('enables the config and returns the updated mapping when a patch carries isEnabled', async () => {
    const caller = await createCallerForUser(testUser.id);

    const result = await caller.personalReviewAgent.patchReviewConfig({
      platform: 'github',
      reviewStyle: 'strict',
      isEnabled: true,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        isEnabled: true,
        webhookSync: null,
        config: expect.objectContaining({
          isEnabled: true,
          reviewStyle: 'strict',
        }),
      })
    );
    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored?.is_enabled).toBe(true);
    expect(stored?.config).toEqual(expect.objectContaining({ review_style: 'strict' }));
  });

  it('rejects a combined GitLab enable with an out-of-scope stored config before writing', async () => {
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        custom_instructions: 'before',
        repository_selection_mode: 'selected',
        selected_repository_ids: [999999],
      },
      is_enabled: false,
      created_by: testUser.id,
    });
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.personalReviewAgent.patchReviewConfig({
        platform: 'gitlab',
        customInstructions: 'after',
        isEnabled: true,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored?.is_enabled).toBe(false);
    expect(stored?.config).toEqual(expect.objectContaining({ custom_instructions: 'before' }));
  });

  it('rejects a combined GitLab enable with a preserved legacy string selection before writing', async () => {
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        custom_instructions: 'before',
        repository_selection_mode: 'selected',
        selected_repository_ids: ['999999'],
      },
      is_enabled: false,
      created_by: testUser.id,
    });
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.personalReviewAgent.patchReviewConfig({
        platform: 'gitlab',
        customInstructions: 'after',
        isEnabled: true,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored?.is_enabled).toBe(false);
    expect(stored?.config).toEqual(expect.objectContaining({ custom_instructions: 'before' }));
  });

  it('rejects a combined GitHub enable with an agent_only connection before writing', async () => {
    const installationId = crypto.randomUUID();
    const installationNumber = String(
      100_000_000_000 +
        (parseInt(crypto.randomUUID().replace(/-/g, '').slice(0, 10), 16) % 900_000_000_000)
    );
    await db.insert(github_app_installations).values({
      id: installationId,
      github_app_type: 'standard',
      installation_id: installationNumber,
      lifecycle_state: 'active',
    });
    createdInstallationIds.push(installationId);
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: installationNumber,
      github_installation_id: installationId,
      github_app_type: 'standard',
      github_connection_role: 'agent_only',
    });
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.personalReviewAgent.patchReviewConfig({
        platform: 'github',
        reviewStyle: 'strict',
        isEnabled: true,
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Agent access connections support Slack and Cloud Agent only',
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored).toBeUndefined();
  });

  it('returns the saved config with enableError when enabling fails after the GitLab patch write', async () => {
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    });
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        custom_instructions: 'before',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101],
      },
      is_enabled: false,
      created_by: testUser.id,
    });
    mockEnrollSelectedGitLabProjects.mockRejectedValueOnce(new Error('enrollment unavailable'));
    const caller = await createCallerForUser(testUser.id);

    const result = await caller.personalReviewAgent.patchReviewConfig({
      platform: 'gitlab',
      customInstructions: 'after',
      isEnabled: true,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        webhookSync: null,
        isEnabled: false,
        enableError: expect.objectContaining({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Code review could not finish enabling. Try again.',
        }),
        config: expect.objectContaining({
          isEnabled: false,
          customInstructions: 'after',
        }),
      })
    );
    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored?.is_enabled).toBe(false);
    expect(stored?.config).toEqual(expect.objectContaining({ custom_instructions: 'after' }));
  });

  it.each([
    { focusAreas: Array.from({ length: 51 }, () => 'bugs') },
    { focusAreas: ['x'.repeat(201)] },
    { customInstructions: 'x'.repeat(50_001) },
    { modelSlug: 'x'.repeat(513) },
    {
      manuallyAddedRepositories: Array.from({ length: 1001 }, (_, id) => ({
        id,
        name: 'repo',
        full_name: 'acme/repo',
        private: false,
      })),
    },
  ])('refuses an unbounded field %#', async field => {
    const caller = await createCallerForUser(testUser.id);
    await expect(
      caller.personalReviewAgent.patchReviewConfig({ platform: 'github', ...field })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.personalReviewAgent.saveReviewConfig({
        platform: 'github',
        reviewStyle: 'balanced',
        focusAreas: [],
        modelSlug: 'test-model',
        ...field,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('persists skipBotPullRequests from a patch and keeps the stored value when a patch omits it', async () => {
    await seedPersonalGithubConfig();
    const caller = await createCallerForUser(testUser.id);

    // The mobile overview's toggle sends only this field.
    await caller.personalReviewAgent.patchReviewConfig({
      platform: 'github',
      skipBotPullRequests: true,
    });
    expect(
      (await caller.personalReviewAgent.getReviewConfig({ platform: 'github' })).skipBotPullRequests
    ).toBe(true);

    // A patch that does not carry it must not reset it to the default.
    await caller.personalReviewAgent.patchReviewConfig({
      platform: 'github',
      reviewStyle: 'strict',
    });
    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored?.config).toEqual(
      expect.objectContaining({
        review_style: 'strict',
        skip_bot_pull_requests: true,
      })
    );
  });

  it('preserves manuallyAddedRepositories and repositoryModelOverrides when the patch omits them', async () => {
    await seedPersonalGithubConfig();
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.patchReviewConfig({
      platform: 'github',
      reviewStyle: 'strict',
      focusAreas: ['security'],
      modelSlug: 'openai/gpt-5',
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });

    expect(stored?.config).toEqual(
      expect.objectContaining({
        review_style: 'strict',
        focus_areas: ['security'],
        model_slug: 'openai/gpt-5',
        // Preserved by the field-merge:
        manually_added_repositories: [
          { id: 9, name: 'manual', full_name: 'manual/repo', private: true },
        ],
        repository_model_overrides: [
          {
            repository_id: 101,
            repo_full_name: 'acme/api',
            model_slug: 'openai/gpt-5',
            thinking_effort: 'high',
          },
        ],
        selected_repository_ids: [101, 202],
        repository_selection_mode: 'all',
        gate_threshold: 'off',
        disable_review_md: true,
        // A setting the patch did not carry, preserved by the field-merge:
        skip_bot_pull_requests: false,
        // Feature flags preserved by `preserveCodeReviewFeatureSettings`:
        review_memory_enabled: true,
        review_analytics_enabled: true,
      })
    );
  });

  it('forces GitLab repository_selection_mode to selected when the patch omits it', async () => {
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'all',
        selected_repository_ids: [101],
      },
      is_enabled: false,
      created_by: testUser.id,
    });
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.patchReviewConfig({
      platform: 'gitlab',
      // `repositorySelectionMode` deliberately omitted — GitLab forcing
      // must still clamp to 'selected' post-merge.
      modelSlug: 'openai/gpt-5',
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored?.config).toEqual(
      expect.objectContaining({
        repository_selection_mode: 'selected',
        model_slug: 'openai/gpt-5',
      })
    );
  });

  it('does not run GitLab webhook sync when selectedRepositoryIds is absent from the patch', async () => {
    await seedPersonalGithubConfig();
    // Switch the stored row to gitlab so the proc's gitlab branch is
    // reachable. The patch only sends focusAreas — selection is untouched,
    // so webhook sync must NOT run.
    await db
      .update(agent_configs)
      .set({ platform: 'gitlab' })
      .where(
        and(
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.owned_by_user_id, testUser.id)
        )
      );
    const caller = await createCallerForUser(testUser.id);

    const result = await caller.personalReviewAgent.patchReviewConfig({
      platform: 'gitlab',
      focusAreas: ['performance'],
    });

    expect(result.success).toBe(true);
    expect(result.webhookSync).toBeNull();
    expect(mockSyncWebhooksForRepositories).not.toHaveBeenCalled();
  });

  it('repairs the GitLab forge binding on an enabled non-selection patch', async () => {
    mockRepairGitLabForgeGrantEnrollment.mockClear();
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101],
      },
      is_enabled: true,
      created_by: testUser.id,
    });
    const caller = await createCallerForUser(testUser.id);

    const result = await caller.personalReviewAgent.patchReviewConfig({
      platform: 'gitlab',
      focusAreas: ['performance'],
    });

    // The save changed no selection, but its enabled connection may still have
    // no readable `uts_forge_grant` binding; the repair never fails the save.
    expect(result.success).toBe(true);
    expect(mockRepairGitLabForgeGrantEnrollment).toHaveBeenCalledTimes(1);
    expect(mockRepairGitLabForgeGrantEnrollment).toHaveBeenCalledWith(
      { type: 'user', id: testUser.id, userId: testUser.id },
      testUser.id
    );
    expect(mockSyncWebhooksForRepositories).not.toHaveBeenCalled();
  });

  it('runs GitLab webhook sync only when selectedRepositoryIds is present in the patch', async () => {
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101, 202],
        review_memory_enabled: true,
        review_analytics_enabled: true,
      },
      is_enabled: false,
      created_by: testUser.id,
    });
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: true },
        { id: 202, name: 'two', full_name: 'group/two', private: true },
        { id: 303, name: 'three', full_name: 'group/three', private: true },
      ],
      repositories_synced_at: new Date().toISOString(),
      metadata: {
        webhook_secret: 'webhook-secret',
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: {},
      },
    });
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.patchReviewConfig({
      platform: 'gitlab',
      selectedRepositoryIds: [202, 303],
    });

    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-token',
      { secret: 'webhook-secret', integrationId: expect.any(String) },
      [202, 303],
      [101, 202],
      {},
      'https://gitlab.example.com'
    );
  });

  it('reconciles GitLab webhooks from the stored selection without writing the config', async () => {
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101],
      },
      is_enabled: false,
      created_by: testUser.id,
    });
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: {
        webhook_secret: 'webhook-secret',
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: {},
      },
    });
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    const before = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    const caller = await createCallerForUser(testUser.id);

    const result = await caller.personalReviewAgent.reconcileGitLabWebhooks();

    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-token',
      { secret: 'webhook-secret', integrationId: expect.any(String) },
      [101],
      [101],
      {},
      'https://gitlab.example.com'
    );
    expect(result.webhookSync).toEqual({ created: 0, updated: 0, deleted: 0, errors: [] });
    const after = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(after?.config).toEqual(before?.config);
  });

  it('sets up from a legacy GitLab row stored as all without rewriting it', async () => {
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'all',
        selected_repository_ids: [101],
      },
      is_enabled: false,
      created_by: testUser.id,
    });
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
      repositories_synced_at: new Date().toISOString(),
      metadata: {
        webhook_secret: 'webhook-secret',
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: {},
      },
    });
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    const before = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.reconcileGitLabWebhooks();

    // GitLab reads clamp a legacy `all` row to `selected`.
    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-token',
      { secret: 'webhook-secret', integrationId: expect.any(String) },
      [101],
      [101],
      {},
      'https://gitlab.example.com'
    );
    const after = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(after?.config).toEqual(before?.config);
  });

  it('removes tracked hooks when the saved scope is empty', async () => {
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [],
      },
      is_enabled: false,
      created_by: testUser.id,
    });
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      metadata: {
        webhook_secret: 'webhook-secret',
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: {
          '101': { hook_id: 7, created_at: '2026-01-01T00:00:00.000Z' },
        },
      },
    });
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    mockSyncWebhooksForRepositories.mockResolvedValue({
      result: {
        created: [],
        updated: [],
        deleted: [{ projectId: 101, hookId: 7 }],
        errors: [],
      },
      updatedWebhooks: {},
    });
    const caller = await createCallerForUser(testUser.id);

    const result = await caller.personalReviewAgent.reconcileGitLabWebhooks();

    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-token',
      { secret: 'webhook-secret', integrationId: expect.any(String) },
      [],
      [],
      { '101': { hook_id: 7, created_at: '2026-01-01T00:00:00.000Z' } },
      'https://gitlab.example.com'
    );
    expect(result.webhookSync).toEqual({ created: 0, updated: 0, deleted: 1, errors: [] });
  });

  // P0-B-13b: real mobile→server contract guard. The mobile
  // useSaveReviewConfig hook now sends a partial patch whose shape is
  // exactly { platform, ...editedFields } — no manuallyAddedRepositories,
  // no repositoryModelOverrides, no autoConfigureWebhooks. The server
  // PATCH must field-merge those absent keys from the stored config.
  it('preserves a config seeded with manuallyAddedRepositories + overrides when a mobile-shaped patch is applied', async () => {
    await seedPersonalGithubConfig();
    const caller = await createCallerForUser(testUser.id);

    // Mobile-shaped patch: ONLY the keys the mobile UI lets the user edit.
    // The personal PATCH schema does not even accept
    // manuallyAddedRepositories / repositoryModelOverrides /
    // autoConfigureWebhooks here — the contract guard is that the server
    // never asks for them.
    await caller.personalReviewAgent.patchReviewConfig({
      platform: 'github',
      reviewStyle: 'strict',
      focusAreas: ['security'],
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });

    // Patched fields applied.
    expect(stored?.config).toEqual(
      expect.objectContaining({
        review_style: 'strict',
        focus_areas: ['security'],
      })
    );
    // Stored fields NOT in the mobile-shaped patch must round-trip
    // unchanged. The personal schema has no council/councilEnabled, so
    // the mobile contract is specifically about manuallyAddedRepositories
    // and repositoryModelOverrides.
    expect(stored?.config).toEqual(
      expect.objectContaining({
        manually_added_repositories: [
          { id: 9, name: 'manual', full_name: 'manual/repo', private: true },
        ],
        repository_model_overrides: [
          {
            repository_id: 101,
            repo_full_name: 'acme/api',
            model_slug: 'openai/gpt-5',
            thinking_effort: 'high',
          },
        ],
      })
    );
    // Other stored fields that the mobile client never read or sent must
    // also be preserved.
    expect(stored?.config).toEqual(
      expect.objectContaining({
        selected_repository_ids: [101, 202],
        repository_selection_mode: 'all',
        gate_threshold: 'off',
        disable_review_md: true,
      })
    );
  });

  // P2-GH-45c: delta repository save. The mobile delta sender lands later;
  // these tests pin the server contract: next = (stored ∪ add) \ remove,
  // remove wins on overlap, both-fields is rejected, and a delta-only patch
  // drives the GitLab webhook sync with computed next/previous arrays.
  it('applies a delta add to the stored selection', async () => {
    await seedPersonalSelection([101, 202]);
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.patchReviewConfig({
      platform: 'github',
      selectedRepositoryDelta: { add: [303], remove: [] },
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored?.config).toEqual(
      expect.objectContaining({ selected_repository_ids: [101, 202, 303] })
    );
  });

  it('applies a delta remove to the stored selection', async () => {
    await seedPersonalSelection([101, 202, 303]);
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.patchReviewConfig({
      platform: 'github',
      selectedRepositoryDelta: { add: [], remove: [202] },
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored?.config).toEqual(
      expect.objectContaining({ selected_repository_ids: [101, 303] })
    );
  });

  it('lets remove win over add on an overlapping delta', async () => {
    await seedPersonalSelection([101, 202]);
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.patchReviewConfig({
      platform: 'github',
      selectedRepositoryDelta: { add: [202, 303], remove: [202] },
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored?.config).toEqual(
      expect.objectContaining({ selected_repository_ids: [101, 303] })
    );
  });

  it('applies a delta add to an empty stored selection', async () => {
    await seedPersonalSelection([]);
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.patchReviewConfig({
      platform: 'github',
      selectedRepositoryDelta: { add: [505], remove: [] },
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored?.config).toEqual(expect.objectContaining({ selected_repository_ids: [505] }));
  });

  it('rejects a patch carrying both selectedRepositoryIds and selectedRepositoryDelta', async () => {
    await seedPersonalSelection([101, 202]);
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.personalReviewAgent.patchReviewConfig({
        platform: 'github',
        selectedRepositoryIds: [101],
        selectedRepositoryDelta: { add: [303], remove: [] },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored?.config).toEqual(
      expect.objectContaining({ selected_repository_ids: [101, 202] })
    );
  });

  it('runs GitLab webhook sync with computed next/previous arrays on a delta-only patch', async () => {
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: [101, 202],
        review_memory_enabled: true,
        review_analytics_enabled: true,
      },
      is_enabled: false,
      created_by: testUser.id,
    });
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: true },
        { id: 202, name: 'two', full_name: 'group/two', private: true },
        { id: 303, name: 'three', full_name: 'group/three', private: true },
      ],
      repositories_synced_at: new Date().toISOString(),
      metadata: {
        webhook_secret: 'webhook-secret',
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: {},
      },
    });
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.patchReviewConfig({
      platform: 'gitlab',
      selectedRepositoryDelta: { add: [303], remove: [101] },
    });

    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-token',
      { secret: 'webhook-secret', integrationId: expect.any(String) },
      [202, 303],
      [101, 202],
      {},
      'https://gitlab.example.com'
    );
  });

  it('rejects a save with more selected repositories than the cap', async () => {
    const caller = await createCallerForUser(testUser.id);
    const tooMany = Array.from({ length: 1001 }, (_, index) => index + 1);

    await expect(
      caller.personalReviewAgent.saveReviewConfig({
        platform: 'github',
        reviewStyle: 'balanced',
        focusAreas: [],
        modelSlug: 'test-model',
        selectedRepositoryIds: tooMany,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored).toBeUndefined();
  });

  it('rejects non-integer selected repository ids', async () => {
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.personalReviewAgent.saveReviewConfig({
        platform: 'github',
        reviewStyle: 'balanced',
        focusAreas: [],
        modelSlug: 'test-model',
        selectedRepositoryIds: [101.5],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.personalReviewAgent.patchReviewConfig({
        platform: 'github',
        selectedRepositoryDelta: { add: [101.5], remove: [] },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('deduplicates selectedRepositoryIds before persisting and syncing webhooks', async () => {
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: true },
        { id: 202, name: 'two', full_name: 'group/two', private: true },
      ],
      repositories_synced_at: new Date().toISOString(),
      metadata: { webhook_secret: 'webhook-secret' },
    });
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.saveReviewConfig({
      platform: 'gitlab',
      reviewStyle: 'balanced',
      focusAreas: [],
      modelSlug: 'test-model',
      selectedRepositoryIds: [101, 101, 202, 202],
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'gitlab'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored?.config).toEqual(
      expect.objectContaining({ selected_repository_ids: [101, 202] })
    );
    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-token',
      { secret: 'webhook-secret', integrationId: expect.any(String) },
      [101, 202],
      [],
      {},
      'https://gitlab.com'
    );
  });

  it('rejects a delta patch whose merged selection exceeds the cap', async () => {
    const initial = Array.from({ length: 600 }, (_, index) => index + 1);
    const added = Array.from({ length: 500 }, (_, index) => index + 601);
    await seedPersonalSelection(initial);
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.personalReviewAgent.patchReviewConfig({
        platform: 'github',
        selectedRepositoryDelta: { add: added, remove: [] },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored?.config).toEqual(expect.objectContaining({ selected_repository_ids: initial }));
    expect(mockSyncWebhooksForRepositories).not.toHaveBeenCalled();
  });

  it('deduplicates a full-array selectedRepositoryIds patch before persisting', async () => {
    await seedPersonalSelection([101, 202]);
    const caller = await createCallerForUser(testUser.id);

    await caller.personalReviewAgent.patchReviewConfig({
      platform: 'github',
      selectedRepositoryIds: [303, 303, 404, 404],
    });

    const stored = await db.query.agent_configs.findFirst({
      where: and(
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.owned_by_user_id, testUser.id)
      ),
    });
    expect(stored?.config).toEqual(
      expect.objectContaining({ selected_repository_ids: [303, 404] })
    );
  });

  it('refuses a compute allocation instead of storing one', async () => {
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.personalReviewAgent.patchReviewConfig({
        platform: 'github',
        sandboxAllocation: 'cloudflare-containers-standard-3',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Compute selection is available only for organization Code Reviewer settings',
    });
    expect(
      await db.query.agent_configs.findFirst({
        where: and(
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.owned_by_user_id, testUser.id)
        ),
      })
    ).toBeUndefined();
  });

  it('refuses a compute allocation on the full personal save', async () => {
    const caller = await createCallerForUser(testUser.id);

    await expect(
      caller.personalReviewAgent.saveReviewConfig({
        platform: 'github',
        reviewStyle: 'balanced',
        focusAreas: [],
        modelSlug: 'anthropic/claude-sonnet-5',
        sandboxAllocation: 'cloudflare-containers-standard-3',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Compute selection is available only for organization Code Reviewer settings',
    });
  });
});

// ============================================================================
// P1-D-32: GitLab webhook secret handling on the personal surface.
//
// Regression guards for two security fixes:
//   1. `personalReviewAgent.getGitLabStatus` MUST NOT return the webhook
//      secret. (Lower risk than the org path because the caller is the
//      secret owner, but still a status-read leak that this slice removes.)
//   2. `gitlab.regenerateWebhookSecret` MUST re-sync the Kilo-managed
//      webhooks so the integration keeps working with the new secret. The
//      previous shape persisted a new secret and never re-synced, so live
//      webhooks kept carrying the old secret and stopped validating.
// ============================================================================

async function seedPersonalGitLabIntegration(
  userId: string,
  metadata: Record<string, unknown>,
  integrationStatus: 'active' | 'pending' | 'suspended' = 'active'
) {
  await db.insert(platform_integrations).values({
    owned_by_user_id: userId,
    platform: 'gitlab',
    integration_type: 'oauth',
    integration_status: integrationStatus,
    platform_installation_id: `inst-${crypto.randomUUID()}`,
    metadata: { ...metadata, webhook_secret: 'old-secret-do-not-leak' },
  });
}

async function readPersonalWebhookSecret(userId: string): Promise<string | undefined> {
  const row = await db.query.platform_integrations.findFirst({
    where: and(
      eq(platform_integrations.owned_by_user_id, userId),
      eq(platform_integrations.platform, 'gitlab')
    ),
  });
  return (row?.metadata as Record<string, unknown> | null)?.webhook_secret as string | undefined;
}

async function readPersonalConfiguredWebhooks(
  userId: string
): Promise<Record<string, { hook_id: number; created_at: string; updated_at?: string }>> {
  const row = await db.query.platform_integrations.findFirst({
    where: and(
      eq(platform_integrations.owned_by_user_id, userId),
      eq(platform_integrations.platform, 'gitlab')
    ),
  });
  return (
    ((row?.metadata as Record<string, unknown> | null)?.configured_webhooks as
      | Record<string, { hook_id: number; created_at: string; updated_at?: string }>
      | undefined) ?? {}
  );
}

describe('personalReviewAgent.getGitLabStatus P1-D-32 (omits webhook secret)', () => {
  let testUser: User;

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  beforeEach(() => {
    mockGetValidGitLabToken.mockReset();
    mockSyncWebhooksForRepositories.mockReset();
    // The status read consults the credential broker; a usable credential is
    // the default so the P1-D-32 shape assertions below stay on the healthy
    // path.
    mockIsGitLabCredentialConnected.mockReset().mockResolvedValue(true);
  });

  afterEach(async () => {
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_user_id, testUser.id));
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  it('asks for re-authorization when the stored credential is unusable despite an active row', async () => {
    await seedPersonalGitLabIntegration(testUser.id, {
      gitlab_instance_url: 'https://gitlab.example.com',
    });
    mockIsGitLabCredentialConnected.mockResolvedValue(false);

    const caller = await createCallerForUser(testUser.id);
    const status = await caller.personalReviewAgent.getGitLabStatus();

    // The row exists and the account already authorized it, so the gate must
    // offer a re-authorization, not a first-time connect.
    expect(status).toEqual({ connected: false, reconnectRequired: true, integration: null });
  });

  it.each(['pending', 'suspended'] as const)(
    'asks for re-authorization when the existing row is %s',
    async integrationStatus => {
      await seedPersonalGitLabIntegration(
        testUser.id,
        { gitlab_instance_url: 'https://gitlab.example.com' },
        integrationStatus
      );

      const caller = await createCallerForUser(testUser.id);
      const status = await caller.personalReviewAgent.getGitLabStatus();

      expect(status).toEqual({ connected: false, reconnectRequired: true, integration: null });
      // A row that cannot serve a review never reaches the credential broker.
      expect(mockIsGitLabCredentialConnected).not.toHaveBeenCalled();
    }
  );

  it.each([
    { suspended_at: new Date().toISOString() },
    { auth_invalid_at: new Date().toISOString() },
  ])(
    'asks for re-authorization without calling the credential broker for an active row with %o',
    async unhealthyFields => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: testUser.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_installation_id: `inst-${crypto.randomUUID()}`,
        metadata: {
          gitlab_instance_url: 'https://gitlab.example.com',
          webhook_secret: 'old-secret-do-not-leak',
        },
        ...unhealthyFields,
      });

      const caller = await createCallerForUser(testUser.id);
      const status = await caller.personalReviewAgent.getGitLabStatus();

      expect(status).toEqual({ connected: false, reconnectRequired: true, integration: null });
      expect(mockIsGitLabCredentialConnected).not.toHaveBeenCalled();
    }
  );

  it('keeps the first-time connect state when the user has no integration', async () => {
    const caller = await createCallerForUser(testUser.id);
    const status = await caller.personalReviewAgent.getGitLabStatus();

    expect(status).toEqual({ connected: false, reconnectRequired: false, integration: null });
    expect(mockIsGitLabCredentialConnected).not.toHaveBeenCalled();
  });

  it('returns the integration shape WITHOUT webhookSecret for the self caller', async () => {
    await seedPersonalGitLabIntegration(testUser.id, {
      gitlab_instance_url: 'https://gitlab.example.com',
      configured_webhooks: { '101': { hook_id: 9001, created_at: '2026-01-01T00:00:00Z' } },
    });

    const caller = await createCallerForUser(testUser.id);
    const status = await caller.personalReviewAgent.getGitLabStatus();

    expect(status.connected).toBe(true);
    expect(status.reconnectRequired).toBe(false);
    expect(status.integration).toBeDefined();
    // Regression guard: the secret must NEVER appear in the status
    // payload, even for the secret's owner. If this assertion fails,
    // the leak has been re-introduced.
    expect(status.integration).not.toHaveProperty('webhookSecret');
    expect((status.integration as Record<string, unknown>).webhookSecret).toBeUndefined();
    // The rest of the shape is preserved (non-secret fields still ship;
    // account/repositorySelection/installedAt pass through verbatim from the
    // stored integration row regardless of their concrete values).
    expect(status.integration).toEqual(
      expect.objectContaining({
        instanceUrl: 'https://gitlab.example.com',
      })
    );
    expect(status.integration).toHaveProperty('accountLogin');
    expect(status.integration).toHaveProperty('repositorySelection');
    expect(status.integration).toHaveProperty('installedAt');
    expect(mockIsGitLabCredentialConnected).toHaveBeenCalledWith(
      expect.objectContaining({ id: expect.any(String) }),
      { userId: testUser.id }
    );
  });

  it('falls back to the default instance URL when the stored value is not a string', async () => {
    await seedPersonalGitLabIntegration(testUser.id, {
      gitlab_instance_url: 1234,
    });

    const caller = await createCallerForUser(testUser.id);
    const status = await caller.personalReviewAgent.getGitLabStatus();

    expect(status.connected).toBe(true);
    expect(status.integration).toEqual(
      expect.objectContaining({ instanceUrl: 'https://gitlab.com' })
    );
    expect(status.integration).not.toHaveProperty('webhookSecret');
  });
});

describe('gitlab.regenerateWebhookSecret P1-D-32 (self-only, re-syncs)', () => {
  let testUser: User;
  let otherUser: User;

  beforeAll(async () => {
    testUser = await insertTestUser();
    otherUser = await insertTestUser();
  });

  beforeEach(() => {
    mockGetValidGitLabToken.mockReset();
    mockSyncWebhooksForRepositories.mockReset();
    // Default sync outcome: every currently-configured repo was "updated"
    // (mirrors the `previous=[]` "treat all as added" path used by rotate).
    mockSyncWebhooksForRepositories.mockImplementation(
      async (_token, _secret, selectedIds, _previous, configuredWebhooks) => {
        const updatedWebhooks: Record<
          string,
          { hook_id: number; created_at: string; updated_at?: string }
        > = {};
        for (const id of selectedIds) {
          const existing = configuredWebhooks[String(id)];
          updatedWebhooks[String(id)] = {
            hook_id: existing?.hook_id ?? 1000 + Number(id),
            created_at: existing?.created_at ?? new Date().toISOString(),
            updated_at: new Date().toISOString(),
          };
        }
        return {
          result: {
            created: [],
            updated: selectedIds.map((id: number) => ({ projectId: id, hookId: 1000 + id })),
            deleted: [],
            errors: [],
          },
          updatedWebhooks,
        };
      }
    );
    mockGetValidGitLabToken.mockResolvedValue('gitlab-access-token');
  });

  afterEach(async () => {
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_user_id, testUser.id));
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_user_id, otherUser.id));
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, [testUser.id, otherUser.id]));
  });

  it('persists a NEW secret, re-syncs webhooks with the new secret and previous=[]', async () => {
    const configured = {
      '101': { hook_id: 9001, created_at: '2026-01-01T00:00:00Z' },
      '202': { hook_id: 9002, created_at: '2026-01-02T00:00:00Z' },
    };
    await seedPersonalGitLabIntegration(testUser.id, {
      gitlab_instance_url: 'https://gitlab.example.com',
      configured_webhooks: configured,
    });

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.gitlab.regenerateWebhookSecret();

    expect(typeof result.webhookSecret).toBe('string');
    expect(result.webhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(result.webhookSecret).not.toBe('old-secret-do-not-leak');

    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledTimes(1);
    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-access-token',
      { secret: result.webhookSecret, integrationId: expect.any(String) },
      [101, 202],
      [],
      configured,
      'https://gitlab.example.com'
    );
    expect(result.webhookSync.updated).toBe(2);
    expect(result.webhookSync.created).toBe(0);
    expect(result.webhookSync.deleted).toBe(0);
    expect(result.webhookSync.errors).toEqual([]);
    expect(result.configuredWebhookCount).toBe(2);

    // Persistence: metadata.webhook_secret is the NEW secret and
    // metadata.configured_webhooks was updated with the sync output.
    expect(await readPersonalWebhookSecret(testUser.id)).toBe(result.webhookSecret);
    const stored = await readPersonalConfiguredWebhooks(testUser.id);
    expect(Object.keys(stored).sort()).toEqual(['101', '202']);
    expect(stored['101']?.updated_at).toBeDefined();
    expect(stored['202']?.updated_at).toBeDefined();
  });

  it('with empty configured_webhooks returns the new secret and does NOT call sync', async () => {
    await seedPersonalGitLabIntegration(testUser.id, {
      gitlab_instance_url: 'https://gitlab.example.com',
      configured_webhooks: {},
    });

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.gitlab.regenerateWebhookSecret();

    expect(result.webhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(result.webhookSync).toEqual({
      created: 0,
      updated: 0,
      deleted: 0,
      errors: [],
    });
    expect(result.configuredWebhookCount).toBe(0);
    expect(mockSyncWebhooksForRepositories).not.toHaveBeenCalled();
    // No token lookup needed when there are no webhooks to re-sync.
    expect(mockGetValidGitLabToken).not.toHaveBeenCalled();
    expect(await readPersonalWebhookSecret(testUser.id)).toBe(result.webhookSecret);
  });

  it('is self-only: the callers own integration is rotated, never another users', async () => {
    const configuredSelf = { '1': { hook_id: 1, created_at: '2026-01-01T00:00:00Z' } };
    const configuredOther = { '2': { hook_id: 2, created_at: '2026-01-01T00:00:00Z' } };
    await seedPersonalGitLabIntegration(testUser.id, {
      gitlab_instance_url: 'https://gitlab.com',
      configured_webhooks: configuredSelf,
    });
    await seedPersonalGitLabIntegration(otherUser.id, {
      gitlab_instance_url: 'https://gitlab.com',
      configured_webhooks: configuredOther,
    });

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.gitlab.regenerateWebhookSecret();

    // Self was rotated; other user is untouched.
    expect(await readPersonalWebhookSecret(testUser.id)).toBe(result.webhookSecret);
    expect(await readPersonalWebhookSecret(otherUser.id)).toBe('old-secret-do-not-leak');

    // Sync was called only once, for the caller's configured repo id.
    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledTimes(1);
    expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
      'gitlab-access-token',
      { secret: result.webhookSecret, integrationId: expect.any(String) },
      [1],
      [],
      configuredSelf,
      'https://gitlab.com'
    );
  });

  it('persists the NEW secret even when the webhook re-sync throws (no lost-secret state)', async () => {
    const configured = {
      '404': { hook_id: 9040, created_at: '2026-03-01T00:00:00Z' },
    };
    await seedPersonalGitLabIntegration(testUser.id, {
      gitlab_instance_url: 'https://gitlab.example.com',
      configured_webhooks: configured,
    });
    mockSyncWebhooksForRepositories.mockRejectedValueOnce(new Error('gitlab responded 500'));

    const caller = await createCallerForUser(testUser.id);
    // Must not throw: losing the just-rotated secret while GitLab may
    // already carry it would strand the caller's integration.
    const result = await caller.gitlab.regenerateWebhookSecret();

    expect(result.webhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(result.webhookSecret).not.toBe('old-secret-do-not-leak');
    expect(result.webhookSync.errors).toHaveLength(1);
    expect(result.webhookSync.updated).toBe(0);
    // New secret persisted for manual recovery; surfaced error omits it.
    expect(await readPersonalWebhookSecret(testUser.id)).toBe(result.webhookSecret);
    expect(JSON.stringify(result.webhookSync.errors)).not.toContain(result.webhookSecret);
  });

  it('persists the NEW secret even when the access-token lookup throws', async () => {
    const configured = {
      '505': { hook_id: 9050, created_at: '2026-03-02T00:00:00Z', signing_key_version: 'old' },
    };
    await seedPersonalGitLabIntegration(testUser.id, {
      gitlab_instance_url: 'https://gitlab.example.com',
      configured_webhooks: configured,
    });
    mockGetValidGitLabToken.mockRejectedValueOnce(new Error('token expired'));

    const caller = await createCallerForUser(testUser.id);
    const result = await caller.gitlab.regenerateWebhookSecret();

    expect(result.webhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(result.webhookSync.errors).toHaveLength(1);
    expect(mockSyncWebhooksForRepositories).not.toHaveBeenCalled();
    expect(await readPersonalWebhookSecret(testUser.id)).toBe(result.webhookSecret);
    const integration = await db.query.platform_integrations.findFirst({
      where: eq(platform_integrations.owned_by_user_id, testUser.id),
    });
    expect(integration?.metadata).toMatchObject({
      configured_webhooks: { '505': { hook_id: 9050 } },
    });
    expect(integration?.metadata).not.toMatchObject({
      configured_webhooks: { '505': { signing_key_version: 'old' } },
    });
  });
});

describe('personalReviewAgent.getGitHubStatus connection rule', () => {
  let testUser: User;

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  afterEach(async () => {
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_user_id, testUser.id));
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function seedGitHubIntegration(
    overrides: Partial<typeof platform_integrations.$inferInsert> = {}
  ) {
    const [row] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: testUser.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: `inst-${crypto.randomUUID()}`,
        github_app_type: 'standard',
        github_connection_role: 'workflow',
        integration_status: 'active',
        repository_access: 'all',
        platform_account_login: 'octocat',
        installed_at: '2026-01-01T00:00:00Z',
        ...overrides,
      })
      .returning();
    return row;
  }

  it('reports the healthy active workflow installation as connected', async () => {
    await seedGitHubIntegration();

    const caller = await createCallerForUser(testUser.id);
    const status = await caller.personalReviewAgent.getGitHubStatus();

    expect(status).toEqual({
      connected: true,
      integration: {
        accountLogin: 'octocat',
        repositorySelection: 'all',
        installedAt: '2026-01-01 00:00:00+00',
      },
    });
  });

  it('reports a locally disconnected installation as not connected', async () => {
    // Regression: the status must use the same health rule as the repository
    // picker and Security Agent, so a disconnected installation cannot reach
    // reviewer screens whose every repository call then fails.
    await seedGitHubIntegration({ github_disconnected_at: '2026-02-01T00:00:00Z' });

    const caller = await createCallerForUser(testUser.id);
    const status = await caller.personalReviewAgent.getGitHubStatus();

    expect(status).toEqual({ connected: false, integration: null });
  });

  it('reports a suspended installation as not connected', async () => {
    await seedGitHubIntegration({
      integration_status: 'suspended',
      suspended_at: '2026-02-01T00:00:00Z',
    });

    const caller = await createCallerForUser(testUser.id);
    const status = await caller.personalReviewAgent.getGitHubStatus();

    expect(status).toEqual({ connected: false, integration: null });
  });

  it('reports an installation awaiting reauthorization as not connected', async () => {
    await seedGitHubIntegration({ auth_invalid_at: '2026-02-01T00:00:00Z' });

    const caller = await createCallerForUser(testUser.id);
    const status = await caller.personalReviewAgent.getGitHubStatus();

    expect(status).toEqual({ connected: false, integration: null });
  });

  it('reports not connected without any installation', async () => {
    const caller = await createCallerForUser(testUser.id);
    const status = await caller.personalReviewAgent.getGitHubStatus();

    expect(status).toEqual({ connected: false, integration: null });
  });

  it('reports connected when a healthy row coexists with a retained disconnected row', async () => {
    // A locally disconnected row is retained, and reconnecting a different
    // installation inserts another row. The status must resolve the healthy
    // installation instead of an unordered first row.
    await seedGitHubIntegration({ github_disconnected_at: '2026-02-01T00:00:00Z' });
    await seedGitHubIntegration({
      platform_installation_id: `inst-${crypto.randomUUID()}`,
      platform_account_login: 'octocat-new',
    });

    const caller = await createCallerForUser(testUser.id);
    const status = await caller.personalReviewAgent.getGitHubStatus();

    expect(status).toEqual({
      connected: true,
      integration: {
        accountLogin: 'octocat-new',
        repositorySelection: 'all',
        installedAt: '2026-01-01 00:00:00+00',
      },
    });
  });
});

describe('personalReviewAgent: GitLab cached repository scope validation', () => {
  let userId = '';

  beforeEach(async () => {
    userId = (await insertTestUser()).id;
  });

  afterEach(async () => {
    await db.delete(agent_configs).where(eq(agent_configs.owned_by_user_id, userId));
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_user_id, userId));
  });

  const basePersonalGitLabSave = {
    platform: 'gitlab' as const,
    reviewStyle: 'balanced' as const,
    focusAreas: [] as string[],
    modelSlug: 'test-model',
    repositorySelectionMode: 'selected' as const,
    autoConfigureWebhooks: false,
  };

  it('fails closed without an active GitLab integration and rejects uncached selectedRepositoryIds or manuallyAddedRepositories', async () => {
    const previousIssuer = process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    delete process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    try {
      const caller = await createCallerForUser(userId);

      await expect(
        caller.personalReviewAgent.saveReviewConfig({
          ...basePersonalGitLabSave,
          selectedRepositoryIds: [101],
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

      await expect(
        caller.personalReviewAgent.patchReviewConfig({
          platform: 'gitlab',
          manuallyAddedRepositories: [
            { id: 101, name: 'one', full_name: 'group/one', private: true },
          ],
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

      await db.insert(platform_integrations).values({
        owned_by_user_id: userId,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        repositories: [
          { id: 101, name: 'one', full_name: 'group/one', private: true },
          { id: '202', name: 'two', full_name: 'group/two', private: true },
        ],
        repositories_synced_at: new Date().toISOString(),
        metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
      });

      await caller.personalReviewAgent.saveReviewConfig({
        ...basePersonalGitLabSave,
        selectedRepositoryIds: [101, 202],
        manuallyAddedRepositories: [
          { id: 202, name: 'two', full_name: 'group/two', private: true },
        ],
      });

      await expect(
        caller.personalReviewAgent.saveReviewConfig({
          ...basePersonalGitLabSave,
          selectedRepositoryIds: [101, 999999],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      await expect(
        caller.personalReviewAgent.saveReviewConfig({
          ...basePersonalGitLabSave,
          selectedRepositoryIds: [],
          manuallyAddedRepositories: [
            { id: 999999, name: 'foreign', full_name: 'victim/foreign', private: true },
          ],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      await expect(
        caller.personalReviewAgent.patchReviewConfig({
          platform: 'gitlab',
          manuallyAddedRepositories: [
            { id: 999999, name: 'foreign', full_name: 'victim/foreign', private: true },
          ],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    } finally {
      if (previousIssuer !== undefined) process.env.CODE_REVIEW_WORK_GRANT_ISSUER = previousIssuer;
    }
  });

  it('surfaces permanent GitLab enrollment refusals as actionable errors and rolls back the patch', async () => {
    const previousIssuer = process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    delete process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    try {
      await db.insert(platform_integrations).values({
        owned_by_user_id: userId,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        repositories: [
          { id: 101, name: 'one', full_name: 'group/one', private: true },
          { id: 202, name: 'two', full_name: 'group/two', private: true },
        ],
        repositories_synced_at: new Date().toISOString(),
        metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
      });
      const [configRow] = await db
        .insert(agent_configs)
        .values({
          owned_by_user_id: userId,
          agent_type: 'code_review',
          platform: 'gitlab',
          config: {
            review_style: 'balanced',
            focus_areas: [],
            model_slug: 'test-model',
            repository_selection_mode: 'selected',
            selected_repository_ids: [101],
          },
          is_enabled: false,
          created_by: userId,
        })
        .returning({
          id: agent_configs.id,
          config: agent_configs.config,
          config_revision: agent_configs.config_revision,
        });
      const caller = await createCallerForUser(userId);

      mockEnrollSelectedGitLabProjects.mockRejectedValueOnce(
        new GitLabAuthenticationError(202, 403, 'forbidden')
      );
      await expect(
        caller.personalReviewAgent.patchReviewConfig({
          platform: 'gitlab',
          selectedRepositoryDelta: { add: [202], remove: [] },
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Missing Maintainer role or higher on this GitLab project.',
      });

      mockEnrollSelectedGitLabProjects.mockRejectedValueOnce(
        new GitLabProjectAccessTokenRequestError(202, 404, 'not found')
      );
      await expect(
        caller.personalReviewAgent.patchReviewConfig({
          platform: 'gitlab',
          selectedRepositoryDelta: { add: [202], remove: [] },
        })
      ).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: 'Project was not found or Project Access Tokens are disabled for this project.',
      });

      const [stored] = await db
        .select({
          id: agent_configs.id,
          config: agent_configs.config,
          config_revision: agent_configs.config_revision,
        })
        .from(agent_configs)
        .where(eq(agent_configs.id, configRow.id));
      expect(stored).toEqual(configRow);
    } finally {
      if (previousIssuer !== undefined) process.env.CODE_REVIEW_WORK_GRANT_ISSUER = previousIssuer;
    }
  });

  it('rejects uncached decimal-string IDs and unparseable GitLab configs on personal toggleReviewAgent and reconcileGitLabWebhooks', async () => {
    const previousIssuer = process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    delete process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    try {
      await db.insert(platform_integrations).values({
        owned_by_user_id: userId,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        repositories: [{ id: 101, name: 'one', full_name: 'group/one', private: true }],
        repositories_synced_at: new Date().toISOString(),
        metadata: {
          webhook_secret: 'webhook-secret',
          gitlab_instance_url: 'https://gitlab.example.com',
        },
      });
      const [configRow] = await db
        .insert(agent_configs)
        .values({
          owned_by_user_id: userId,
          agent_type: 'code_review',
          platform: 'gitlab',
          config: {
            review_style: 'balanced',
            focus_areas: [],
            model_slug: 'test-model',
            repository_selection_mode: 'selected',
            selected_repository_ids: ['999999'],
          },
          is_enabled: false,
          created_by: userId,
        })
        .returning({ id: agent_configs.id });

      const caller = await createCallerForUser(userId);

      await expect(
        caller.personalReviewAgent.toggleReviewAgent({ platform: 'gitlab', isEnabled: true })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(caller.personalReviewAgent.reconcileGitLabWebhooks()).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });

      await db
        .update(agent_configs)
        .set({ config: { selected_repository_ids: [999999] } })
        .where(eq(agent_configs.id, configRow.id));

      await expect(
        caller.personalReviewAgent.toggleReviewAgent({ platform: 'gitlab', isEnabled: true })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    } finally {
      if (previousIssuer !== undefined) process.env.CODE_REVIEW_WORK_GRANT_ISSUER = previousIssuer;
    }
  });
});
