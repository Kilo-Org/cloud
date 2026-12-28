const mockDispatchReview = jest.fn();
const mockGetReviewStatus = jest.fn();
const mockGetAgentConfigForOwner = jest.fn();
const mockPrepareReviewPayload = jest.fn();
const mockGetIntegrationById = jest.fn();
const mockFetchPullRequestByNumber = jest.fn();

jest.mock('@/lib/code-reviews/client/code-review-worker-client', () => ({
  isCodeReviewWorkerTimeout: () => false,
  codeReviewWorkerClient: {
    dispatchReview: (...args: unknown[]) => mockDispatchReview(...args),
    getReviewStatus: (...args: unknown[]) => mockGetReviewStatus(...args),
  },
}));

jest.mock('@/lib/agent-config/db/agent-configs', () => ({
  getAgentConfigForOwner: (...args: unknown[]) => mockGetAgentConfigForOwner(...args),
}));

jest.mock('@/lib/code-reviews/triggers/prepare-review-payload', () => ({
  prepareReviewPayload: (...args: unknown[]) => mockPrepareReviewPayload(...args),
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationById: (...args: unknown[]) => mockGetIntegrationById(...args),
}));

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  fetchPullRequestByNumber: (...args: unknown[]) => mockFetchPullRequestByNumber(...args),
  updateCheckRun: jest.fn(),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  cloud_agent_code_reviews,
  kilocode_users,
  platform_integrations,
  type User,
} from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { dispatchPendingCodeReviewOwners } from './dispatch-pending-code-review-owners';

const REPO = `test-org/owner-drain-acceptance-${Date.now()}`;
const DEFAULT_TIER_BALANCE_MICRODOLLARS = 5_000_000;

function minutesAgo(minutes: number) {
  return new Date(Date.now() - minutes * 60 * 1000).toISOString();
}

describe('dispatchPendingCodeReviewOwners acceptance', () => {
  let testUser: User;
  let testIntegrationId: string;

  beforeAll(async () => {
    testUser = await insertTestUser();
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: testUser.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: '12345',
        platform_account_id: 'owner-drain-acceptance',
        platform_account_login: 'owner-drain-acceptance',
        repository_access: 'all',
        integration_status: 'active',
      })
      .returning({ id: platform_integrations.id });
    if (!integration) {
      throw new Error('Expected the acceptance integration to be inserted');
    }
    testIntegrationId = integration.id;
  });

  beforeEach(async () => {
    mockDispatchReview.mockReset();
    mockGetReviewStatus.mockReset();
    mockGetAgentConfigForOwner.mockReset();
    mockPrepareReviewPayload.mockReset();
    mockGetIntegrationById.mockReset();
    mockFetchPullRequestByNumber.mockReset();

    mockDispatchReview.mockResolvedValue(undefined);
    mockGetReviewStatus.mockResolvedValue(null);
    mockGetAgentConfigForOwner.mockResolvedValue({
      id: 'test-agent-config',
      config: {},
      is_enabled: true,
      runtime_state: {},
    });
    mockPrepareReviewPayload.mockImplementation((params: { reviewId: string }) => ({
      reviewId: params.reviewId,
      sessionInput: { prompt: 'Review this change.' },
    }));
    mockGetIntegrationById.mockResolvedValue(null);
    mockFetchPullRequestByNumber.mockResolvedValue(null);

    await db
      .update(kilocode_users)
      .set({
        total_microdollars_acquired: DEFAULT_TIER_BALANCE_MICRODOLLARS,
        microdollars_used: 0,
      })
      .where(eq(kilocode_users.id, testUser.id));
  });

  afterEach(async () => {
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, REPO));
  });

  afterAll(async () => {
    await db.delete(platform_integrations).where(eq(platform_integrations.id, testIntegrationId));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  it('reserves and dispatches a 90-minute-old pending review from the cron coordinator', async () => {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: testUser.id,
        repo_full_name: REPO,
        pr_number: 1,
        pr_url: `https://github.com/${REPO}/pull/1`,
        pr_title: 'Owner drain acceptance PR',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/owner-drain-acceptance',
        head_sha: 'owner-drain-acceptance-sha',
        platform: 'github',
        status: 'pending',
        created_at: minutesAgo(90),
        updated_at: minutesAgo(5),
      })
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected the pending review to be inserted');
    }

    const summary = await dispatchPendingCodeReviewOwners();

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(storedReview?.status).toBe('queued');
    expect(storedReview?.dispatch_reservation_id).not.toBeNull();
    expect(mockDispatchReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: review.id })
    );
    expect(summary.reviewsDispatched).toBeGreaterThanOrEqual(1);
  });

  it('dispatches a 90-minute-old pending review whose pull request is at the reviewed head', async () => {
    mockGetIntegrationById.mockResolvedValue({
      id: testIntegrationId,
      platform: 'github',
      owned_by_user_id: testUser.id,
      owned_by_organization_id: null,
      platform_installation_id: '12345',
      github_app_type: 'standard',
      integration_status: 'active',
      suspended_at: null,
      auth_invalid_at: null,
      github_disconnected_at: null,
      github_connection_role: 'workflow',
    });
    mockFetchPullRequestByNumber.mockResolvedValue({
      state: 'open',
      headSha: 'owner-drain-current-head-sha',
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: testUser.id,
        platform_integration_id: testIntegrationId,
        repo_full_name: REPO,
        pr_number: 2,
        pr_url: `https://github.com/${REPO}/pull/2`,
        pr_title: 'Owner drain acceptance PR',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/owner-drain-current-head',
        head_sha: 'owner-drain-current-head-sha',
        platform: 'github',
        status: 'pending',
        created_at: minutesAgo(90),
        updated_at: minutesAgo(5),
      })
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected the pending review to be inserted');
    }

    const summary = await dispatchPendingCodeReviewOwners();

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(storedReview?.status).toBe('queued');
    expect(storedReview?.dispatch_reservation_id).not.toBeNull();
    expect(mockFetchPullRequestByNumber).toHaveBeenCalledWith({
      installationId: 12345,
      owner: 'test-org',
      repo: expect.stringContaining('owner-drain-acceptance'),
      number: 2,
      appType: 'standard',
      expectedIntegrationId: testIntegrationId,
      purpose: 'workflow',
      signal: expect.any(AbortSignal),
    });
    expect(mockDispatchReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: review.id })
    );
    expect(summary.reviewsDispatched).toBeGreaterThanOrEqual(1);
  });
});
