// The unit suite mocks the database, so it cannot show the state transitions a
// restart performs. This suite runs the real sweep, the real restart sequence and
// real database rows against the test database, with the network boundaries
// faked: the GitHub adapter, the review worker, and the billing admission.

jest.mock('@/lib/integrations/github/runtime-authorization', () => ({
  assertGitHubInstallationRuntimeAuthorized: async () => undefined,
  GitHubRuntimeAuthorizationError: class extends Error {
    constructor() {
      super('runtime authorization unavailable');
      this.name = 'GitHubRuntimeAuthorizationError';
    }
  },
}));

const mockFetchOpenPullRequests = jest.fn();
const mockCreateCheckRun = jest.fn();
const mockUpdateCheckRun = jest.fn();
const mockDispatchReview = jest.fn();
const mockPrepareReviewPayload = jest.fn();
const mockGetAgentConfigForOwner = jest.fn();
const mockHandlePullRequestCodeReview = jest.fn();

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  fetchOpenPullRequests: (...args: unknown[]) => mockFetchOpenPullRequests(...args),
  createCheckRun: (...args: unknown[]) => mockCreateCheckRun(...args),
  updateCheckRun: (...args: unknown[]) => mockUpdateCheckRun(...args),
}));

jest.mock('@/lib/code-reviews/client/code-review-worker-client', () => ({
  codeReviewWorkerClient: {
    dispatchReview: (...args: unknown[]) => mockDispatchReview(...args),
    getReviewStatus: async () => null,
    retryReviewFresh: async () => ({ success: false }),
  },
}));

jest.mock('@/lib/code-reviews/triggers/prepare-review-payload', () => ({
  prepareReviewPayload: (...args: unknown[]) => mockPrepareReviewPayload(...args),
}));

jest.mock('@/lib/agent-config/db/agent-configs', () => ({
  getAgentConfigForOwner: (...args: unknown[]) => mockGetAgentConfigForOwner(...args),
}));

jest.mock('@/lib/code-reviews/dispatch/dispatch-billing', () => ({
  MIN_CODE_REVIEW_BALANCE_MICRODOLLARS: 1_000_000,
  resolveCodeReviewDispatchBilling: async () => ({ skipBalanceCheck: true, reason: 'free_model' }),
}));

jest.mock('@/lib/integrations/platforms/github/webhook-handlers/pull-request-handler', () => ({
  handlePullRequestCodeReview: (...args: unknown[]) => mockHandlePullRequestCodeReview(...args),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  cloud_agent_code_review_attempts,
  cloud_agent_code_reviews,
  kilocode_users,
  microdollar_usage,
  microdollar_usage_metadata,
  platform_integrations,
  type User,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { OpenPullRequest } from '@/lib/integrations/platforms/github/adapter';
import {
  recoverMissedReviews,
  recoverMissedReviewsSliceOffset,
  RECOVER_MISSED_REVIEWS_REPO_LIMIT,
  RECOVER_MISSED_REVIEWS_START_LIMIT,
} from './recover-missed-reviews';
import { AUTOMATIC_RETRY_ATTEMPT_LIMIT } from './retry-review';

const RUN_SLUG = `${Date.now()}`;
const REPO = `sweep-retry-${RUN_SLUG}/widgets`;
const HEAD_SHA = `head-${RUN_SLUG}`;
// The sweep needs a numeric installation id to address the repository.
const INSTALLATION_ID = 771234567;
const SLICE_INTERVAL_MS = 15 * 60 * 1000;
const FILLER_REPOSITORY_COUNT = RECOVER_MISSED_REVIEWS_REPO_LIMIT + 6;

/**
 * A time at an even slice interval, so the 40-repository slice starts at offset
 * 0. With the filler repositories sorting first, the seeded review repository
 * sits outside the slice.
 */
function sliceZeroNow(): Date {
  const period = SLICE_INTERVAL_MS * 2;
  const anchor = Date.now() - 2 * 60 * 60 * 1000;
  return new Date(Math.floor(anchor / period) * period);
}

function openPullRequest(overrides: Partial<OpenPullRequest> = {}): OpenPullRequest {
  return {
    number: 11,
    title: 'Add a safer widget',
    body: 'Body',
    draft: false,
    htmlUrl: `https://github.com/${REPO}/pull/11`,
    createdAt: new Date(Date.now() - 600_000).toISOString(),
    updatedAt: new Date(Date.now() - 60_000).toISOString(),
    authorId: 9001,
    authorLogin: 'person',
    authorAvatarUrl: 'https://avatars.githubusercontent.com/u/9001',
    authorType: 'User',
    labels: [],
    headSha: HEAD_SHA,
    headRef: 'feature',
    headRepoFullName: REPO,
    headRepoCloneUrl: `https://github.com/${REPO}.git`,
    headRepoHtmlUrl: `https://github.com/${REPO}`,
    baseSha: 'base-sha',
    baseRef: 'main',
    baseRepoId: 501,
    baseRepoName: 'widgets',
    baseRepoFullName: REPO,
    ...overrides,
  } as OpenPullRequest;
}

describe('recoverMissedReviews restart against the database', () => {
  let user: User;
  let integrationId: string;
  let reviewSequence = 0;
  const usageIds: string[] = [];
  const fillerIntegrationIds: string[] = [];

  beforeAll(async () => {
    user = await insertTestUser();
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: `${INSTALLATION_ID}`,
        platform_account_id: `sweep-retry-${RUN_SLUG}`,
        platform_account_login: `sweep-retry-${RUN_SLUG}`,
        repository_access: 'all',
        integration_status: 'active',
        repositories: [
          {
            id: 501,
            name: 'widgets',
            full_name: REPO,
            private: false,
          },
        ],
      })
      .returning({ id: platform_integrations.id });
    if (!integration) throw new Error('Expected the sweep integration');
    integrationId = integration.id;
  });

  beforeEach(() => {
    mockFetchOpenPullRequests.mockResolvedValue([openPullRequest()]);
    mockCreateCheckRun.mockResolvedValue(555);
    mockUpdateCheckRun.mockResolvedValue(undefined);
    mockDispatchReview.mockResolvedValue(undefined);
    mockPrepareReviewPayload.mockImplementation((params: { reviewId: string }) => ({
      reviewId: params.reviewId,
      sessionInput: {
        prompt: 'Review this change.',
        model: 'kilo/free-model',
      },
    }));
    mockGetAgentConfigForOwner.mockResolvedValue({
      id: 'sweep-retry-config',
      config: {},
      is_enabled: true,
      runtime_state: {},
    });
    mockHandlePullRequestCodeReview.mockResolvedValue({
      status: 200,
      json: async () => ({ message: 'Code review agent not enabled for this repository' }),
    });
  });

  afterEach(async () => {
    jest.clearAllMocks();
    const reviews = await db
      .select({ id: cloud_agent_code_reviews.id })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, REPO));
    for (const review of reviews) {
      await db
        .delete(cloud_agent_code_review_attempts)
        .where(eq(cloud_agent_code_review_attempts.code_review_id, review.id));
    }
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, REPO));
    if (usageIds.length > 0) {
      await db
        .delete(microdollar_usage_metadata)
        .where(inArray(microdollar_usage_metadata.id, usageIds));
      await db.delete(microdollar_usage).where(inArray(microdollar_usage.id, usageIds));
      usageIds.length = 0;
    }
    for (const id of fillerIntegrationIds.splice(0)) {
      await db.delete(platform_integrations).where(eq(platform_integrations.id, id));
    }
  });

  afterAll(async () => {
    await db.delete(platform_integrations).where(eq(platform_integrations.id, integrationId));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  });

  async function insertReview(params: {
    status: 'failed' | 'queued';
    terminalReason: string | null;
    attemptCount: number;
  }) {
    const sequence = reviewSequence++;
    const timestamp = new Date(Date.now() - 120_000).toISOString();
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: user.id,
        platform_integration_id: integrationId,
        repo_full_name: REPO,
        pr_number: 11,
        pr_url: `https://github.com/${REPO}/pull/11`,
        pr_title: 'Add a safer widget',
        pr_author: 'person',
        base_ref: 'main',
        head_ref: 'feature',
        head_sha: HEAD_SHA,
        platform: 'github',
        status: params.status,
        terminal_reason: params.terminalReason,
        error_message: 'Assistant request timed out',
        created_at: timestamp,
        updated_at: timestamp,
        completed_at: params.status === 'failed' ? timestamp : null,
      })
      .returning({ id: cloud_agent_code_reviews.id });
    if (!review) throw new Error('Expected the review row');

    for (let index = 0; index < params.attemptCount; index += 1) {
      await db.insert(cloud_agent_code_review_attempts).values({
        code_review_id: review.id,
        attempt_number: index + 1,
        status: index === params.attemptCount - 1 ? params.status : 'failed',
        completed_at: timestamp,
        created_at: timestamp,
        updated_at: timestamp,
      });
    }
    return { reviewId: review.id, sequence };
  }

  async function storedReview(reviewId: string) {
    const [review] = await db
      .select({
        status: cloud_agent_code_reviews.status,
        terminalReason: cloud_agent_code_reviews.terminal_reason,
        dispatchReservationId: cloud_agent_code_reviews.dispatch_reservation_id,
        checkRunId: cloud_agent_code_reviews.check_run_id,
      })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId))
      .limit(1);
    return review;
  }

  async function storedAttempts(reviewId: string) {
    return db
      .select({
        attemptNumber: cloud_agent_code_review_attempts.attempt_number,
        retryOfAttemptId: cloud_agent_code_review_attempts.retry_of_attempt_id,
        retryReason: cloud_agent_code_review_attempts.retry_reason,
        status: cloud_agent_code_review_attempts.status,
      })
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, reviewId))
      .orderBy(cloud_agent_code_review_attempts.attempt_number);
  }

  async function installFillerRepositories(): Promise<void> {
    const [filler] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: `${INSTALLATION_ID + 1}`,
        platform_account_id: `filler-${RUN_SLUG}`,
        platform_account_login: `filler-${RUN_SLUG}`,
        repository_access: 'all',
        integration_status: 'active',
        repositories: Array.from({ length: FILLER_REPOSITORY_COUNT }, (_, index) => ({
          id: 9100 + index,
          name: `repo-${index}`,
          full_name: `aaa-${RUN_SLUG}/repo-${index}`,
          private: false,
        })),
      })
      .returning({ id: platform_integrations.id });
    if (!filler) throw new Error('Expected the filler integration');
    fillerIntegrationIds.push(filler.id);
  }

  async function insertFailedRetryReview(params: {
    completedAt: Date;
    createdAt?: Date;
    prNumber?: number;
    headSha?: string;
    terminalReason?:
      | 'assistant_timeout'
      | 'assistant_unavailable'
      | 'assistant_rate_limited_managed';
    retryTerminalReason?:
      | 'assistant_timeout'
      | 'assistant_unavailable'
      | 'assistant_rate_limited_managed';
    attempts?: 2 | 3;
    usage?: { cost: number; inputTokens: number; outputTokens: number } | 'unknown';
  }): Promise<{ reviewId: string; cliSessionId: string }> {
    const prNumber = params.prNumber ?? 11;
    const headSha = params.headSha ?? HEAD_SHA;
    const sequence = reviewSequence++;
    const createdAt =
      params.createdAt ?? new Date(params.completedAt.getTime() - 2 * 60 * 60 * 1000);
    const cliSessionId = `ses_retry_${RUN_SLUG}_${sequence}`;
    const terminalReason = params.terminalReason ?? 'assistant_timeout';
    const retryTerminalReason = params.retryTerminalReason ?? terminalReason;
    const firstCompletedAt = new Date(createdAt.getTime() + 20 * 60 * 1000);
    const retryStartedAt = new Date(params.completedAt.getTime() - 20 * 60 * 1000);

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: user.id,
        platform_integration_id: integrationId,
        repo_full_name: REPO,
        pr_number: prNumber,
        pr_url: `https://github.com/${REPO}/pull/${prNumber}`,
        pr_title: 'Add a safer widget',
        pr_author: 'person',
        base_ref: 'main',
        head_ref: 'feature',
        head_sha: headSha,
        platform: 'github',
        trigger_source: 'webhook',
        provider_repository_id: '501',
        status: 'failed',
        terminal_reason: terminalReason,
        error_message: 'Assistant request timed out',
        session_id: `agent_retry_${RUN_SLUG}_${sequence}`,
        cli_session_id: cliSessionId,
        created_at: createdAt.toISOString(),
        updated_at: params.completedAt.toISOString(),
        completed_at: params.completedAt.toISOString(),
      })
      .returning({ id: cloud_agent_code_reviews.id });
    if (!review) throw new Error('Expected the failed review row');

    const [firstAttempt] = await db
      .insert(cloud_agent_code_review_attempts)
      .values({
        code_review_id: review.id,
        attempt_number: 1,
        status: 'failed',
        terminal_reason: 'assistant_timeout',
        session_id: `agent_first_${RUN_SLUG}_${sequence}`,
        cli_session_id: `ses_first_${RUN_SLUG}_${sequence}`,
        error_message: 'Assistant request timed out',
        started_at: createdAt.toISOString(),
        created_at: createdAt.toISOString(),
        updated_at: firstCompletedAt.toISOString(),
        completed_at: firstCompletedAt.toISOString(),
      })
      .returning({ id: cloud_agent_code_review_attempts.id });
    if (!firstAttempt) throw new Error('Expected the first attempt');

    const [retryAttempt] = await db
      .insert(cloud_agent_code_review_attempts)
      .values({
        code_review_id: review.id,
        attempt_number: 2,
        retry_of_attempt_id: firstAttempt.id,
        retry_reason: 'infra_failure',
        status: 'failed',
        terminal_reason: retryTerminalReason,
        session_id: `agent_retry_${RUN_SLUG}_${sequence}`,
        cli_session_id: cliSessionId,
        error_message: 'Assistant request timed out',
        started_at: retryStartedAt.toISOString(),
        created_at: retryStartedAt.toISOString(),
        updated_at: params.completedAt.toISOString(),
        completed_at: params.completedAt.toISOString(),
      })
      .returning({ id: cloud_agent_code_review_attempts.id });
    if (!retryAttempt) throw new Error('Expected the retry attempt');

    if (params.attempts === 3) {
      await db.insert(cloud_agent_code_review_attempts).values({
        code_review_id: review.id,
        attempt_number: 3,
        retry_of_attempt_id: retryAttempt.id,
        retry_reason: 'manual_retrigger',
        status: 'failed',
        terminal_reason: 'assistant_timeout',
        error_message: 'Assistant request timed out',
        created_at: params.completedAt.toISOString(),
        updated_at: params.completedAt.toISOString(),
        completed_at: params.completedAt.toISOString(),
      });
    }

    if (params.usage !== 'unknown') {
      const usage = params.usage ?? { cost: 0, inputTokens: 1000, outputTokens: 100 };
      const usageId = crypto.randomUUID();
      usageIds.push(usageId);
      const usageCreatedAt = new Date(createdAt.getTime() + 30 * 60 * 1000).toISOString();
      await db.insert(microdollar_usage).values({
        id: usageId,
        kilo_user_id: user.id,
        cost: usage.cost,
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        cache_write_tokens: 0,
        cache_hit_tokens: 0,
        created_at: usageCreatedAt,
        model: 'kilo/auto/free',
      });
      await db.insert(microdollar_usage_metadata).values({
        id: usageId,
        session_id: cliSessionId,
        created_at: usageCreatedAt,
      });
    }

    return { reviewId: review.id, cliSessionId };
  }

  it('restarts a review that stopped on a transient cause and dispatches it', async () => {
    const { reviewId } = await insertReview({
      status: 'failed',
      terminalReason: 'assistant_timeout',
      attemptCount: 1,
    });

    const summary = await recoverMissedReviews({ now: new Date() });

    expect(summary.reviewsRetried).toBeGreaterThanOrEqual(1);
    expect(await storedReview(reviewId)).toEqual(
      expect.objectContaining({
        status: 'queued',
        terminalReason: null,
        dispatchReservationId: expect.any(String),
        checkRunId: 555,
      })
    );
    expect(await storedAttempts(reviewId)).toEqual([
      expect.objectContaining({ attemptNumber: 1, retryReason: null, status: 'failed' }),
      expect.objectContaining({
        attemptNumber: 2,
        retryReason: 'automatic_recovery',
        status: 'queued',
      }),
    ]);
    expect(mockCreateCheckRun).toHaveBeenCalledWith(
      expect.any(String),
      `sweep-retry-${RUN_SLUG}`,
      'widgets',
      HEAD_SHA,
      expect.objectContaining({
        output: expect.objectContaining({ title: 'Kilo Code Review queued' }),
      }),
      'standard'
    );
    expect(mockDispatchReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId, skipBalanceCheck: true })
    );
  });

  it('closes the recreated gate check when dispatch leaves the restart failed', async () => {
    const { reviewId } = await insertReview({
      status: 'failed',
      terminalReason: 'assistant_timeout',
      attemptCount: 1,
    });
    // A preparation fault fails the dispatch outright; a worker rejection is
    // ambiguous and leaves the review queued for the stale-queued reaper.
    mockPrepareReviewPayload.mockRejectedValue(new Error('payload preparation failed'));

    const summary = await recoverMissedReviews({ now: new Date() });

    expect(summary.reviewsRetried).toBe(0);
    expect(await storedReview(reviewId)).toEqual(
      expect.objectContaining({ status: 'failed', terminalReason: null, checkRunId: 555 })
    );
    expect(mockUpdateCheckRun).toHaveBeenCalledWith(
      expect.any(String),
      `sweep-retry-${RUN_SLUG}`,
      'widgets',
      555,
      expect.objectContaining({ status: 'completed', conclusion: 'failure' }),
      'standard'
    );
  });

  it('restarts a review that stopped on an upstream refusal and dispatches it', async () => {
    const { reviewId } = await insertReview({
      status: 'failed',
      terminalReason: 'assistant_unauthorized',
      attemptCount: 1,
    });

    const summary = await recoverMissedReviews({ now: new Date() });

    expect(summary.reviewsRetried).toBeGreaterThanOrEqual(1);
    expect(summary.retriesExhausted).toBe(0);
    expect(await storedReview(reviewId)).toEqual(
      expect.objectContaining({
        status: 'queued',
        terminalReason: null,
        dispatchReservationId: expect.any(String),
      })
    );
    expect(await storedAttempts(reviewId)).toEqual([
      expect.objectContaining({ attemptNumber: 1, retryReason: null, status: 'failed' }),
      expect.objectContaining({
        attemptNumber: 2,
        retryReason: 'automatic_recovery',
        status: 'queued',
      }),
    ]);
    expect(mockDispatchReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId, skipBalanceCheck: true })
    );
  });

  it('reports a review whose unattended restarts are spent instead of restarting it again', async () => {
    const { reviewId } = await insertReview({
      status: 'failed',
      terminalReason: 'assistant_unauthorized',
      attemptCount: AUTOMATIC_RETRY_ATTEMPT_LIMIT,
    });

    const summary = await recoverMissedReviews({ now: new Date() });

    expect(summary.retriesExhausted).toBe(1);
    expect(summary.reviewsRetried).toBe(0);
    expect(await storedReview(reviewId)).toEqual(
      expect.objectContaining({ status: 'failed', terminalReason: 'assistant_unauthorized' })
    );
    expect(await storedAttempts(reviewId)).toHaveLength(AUTOMATIC_RETRY_ATTEMPT_LIMIT);
    expect(mockDispatchReview).not.toHaveBeenCalled();
  });

  it('leaves a restarted review alone on the next run', async () => {
    const { reviewId } = await insertReview({
      status: 'failed',
      terminalReason: 'assistant_timeout',
      attemptCount: 1,
    });

    await recoverMissedReviews({ now: new Date() });
    const attemptsAfterRestart = await storedAttempts(reviewId);
    mockDispatchReview.mockClear();

    const second = await recoverMissedReviews({ now: new Date() });

    expect(second.reviewsRetried).toBe(0);
    expect(await storedAttempts(reviewId)).toEqual(attemptsAfterRestart);
    expect(mockDispatchReview).not.toHaveBeenCalled();
  });

  it('leaves a review that failed on a cause a restart cannot fix untouched', async () => {
    const { reviewId } = await insertReview({
      status: 'failed',
      terminalReason: 'billing',
      attemptCount: 1,
    });

    await recoverMissedReviews({ now: new Date() });

    expect(await storedReview(reviewId)).toEqual(
      expect.objectContaining({ status: 'failed', terminalReason: 'billing' })
    );
    expect(await storedAttempts(reviewId)).toHaveLength(1);
    expect(mockDispatchReview).not.toHaveBeenCalled();
  });

  it('stops restarting a review that used all of its unattended attempts', async () => {
    const { reviewId } = await insertReview({
      status: 'failed',
      terminalReason: 'assistant_timeout',
      attemptCount: AUTOMATIC_RETRY_ATTEMPT_LIMIT,
    });

    await recoverMissedReviews({ now: new Date() });

    expect(await storedReview(reviewId)).toEqual(
      expect.objectContaining({ status: 'failed', terminalReason: 'assistant_timeout' })
    );
    expect(
      await db
        .select({ id: cloud_agent_code_review_attempts.id })
        .from(cloud_agent_code_review_attempts)
        .where(
          and(
            eq(cloud_agent_code_review_attempts.code_review_id, reviewId),
            eq(cloud_agent_code_review_attempts.attempt_number, AUTOMATIC_RETRY_ATTEMPT_LIMIT + 1)
          )
        )
    ).toHaveLength(0);
    expect(mockDispatchReview).not.toHaveBeenCalled();
  });

  it('restarts a recently failed review whose repository is outside the sweep slice', async () => {
    await installFillerRepositories();
    const now = sliceZeroNow();
    expect(recoverMissedReviewsSliceOffset(FILLER_REPOSITORY_COUNT + 1, now)).toBe(0);
    const { reviewId } = await insertFailedRetryReview({
      completedAt: new Date(now.getTime() - 90 * 60 * 1000),
      terminalReason: 'assistant_unavailable',
      retryTerminalReason: 'assistant_unavailable',
    });

    const summary = await recoverMissedReviews({ now });

    expect(summary.reviewsRetried).toBe(1);
    expect(summary.reviewsStarted).toBe(0);
    expect(summary.providerFailures).toBe(0);
    expect(await storedReview(reviewId)).toEqual(
      expect.objectContaining({
        status: 'queued',
        terminalReason: null,
        dispatchReservationId: expect.any(String),
        checkRunId: 555,
      })
    );
    expect(await storedAttempts(reviewId)).toEqual([
      expect.objectContaining({
        attemptNumber: 1,
        retryReason: null,
        status: 'failed',
      }),
      expect.objectContaining({
        attemptNumber: 2,
        retryReason: 'infra_failure',
        status: 'failed',
      }),
      expect.objectContaining({
        attemptNumber: 3,
        retryReason: 'automatic_recovery',
        status: 'queued',
      }),
    ]);
    expect(mockDispatchReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId, skipBalanceCheck: true })
    );
    // The candidate pass read the repository once; the slice did not include it.
    expect(
      mockFetchOpenPullRequests.mock.calls.filter(
        call => (call[0] as { repo: string }).repo === 'widgets'
      )
    ).toHaveLength(1);
  });

  it('waits until the automatic retry is sixty minutes old before restarting', async () => {
    await installFillerRepositories();
    const now = sliceZeroNow();
    const retryCompletedAt = new Date(now.getTime() - 59 * 60 * 1000);
    const { reviewId } = await insertFailedRetryReview({ completedAt: retryCompletedAt });

    const early = await recoverMissedReviews({ now });

    expect(early.reviewsRetried).toBe(0);
    expect(await storedReview(reviewId)).toEqual(
      expect.objectContaining({ status: 'failed', terminalReason: 'assistant_timeout' })
    );
    expect(await storedAttempts(reviewId)).toHaveLength(2);
    expect(mockDispatchReview).not.toHaveBeenCalled();

    const atBoundary = new Date(retryCompletedAt.getTime() + 60 * 60 * 1000);
    expect(recoverMissedReviewsSliceOffset(FILLER_REPOSITORY_COUNT + 1, atBoundary)).toBe(0);
    const due = await recoverMissedReviews({ now: atBoundary });

    expect(due.reviewsRetried).toBe(1);
    expect(await storedReview(reviewId)).toEqual(expect.objectContaining({ status: 'queued' }));
    expect(await storedAttempts(reviewId)).toHaveLength(3);
    expect(mockDispatchReview).toHaveBeenCalledTimes(1);
  });

  it('skips a failed review whose retry spend exceeds the auto-retry bound', async () => {
    await installFillerRepositories();
    const now = sliceZeroNow();
    const { reviewId } = await insertFailedRetryReview({
      completedAt: new Date(now.getTime() - 90 * 60 * 1000),
      usage: { cost: 200_000, inputTokens: 1000, outputTokens: 100 },
    });

    const summary = await recoverMissedReviews({ now });

    expect(summary.reviewsRetried).toBe(0);
    expect(summary.skippedRetrySpend).toBe(1);
    expect(await storedReview(reviewId)).toEqual(
      expect.objectContaining({ status: 'failed', terminalReason: 'assistant_timeout' })
    );
    expect(await storedAttempts(reviewId)).toHaveLength(2);
    expect(mockDispatchReview).not.toHaveBeenCalled();
  });

  it('skips a failed review whose retry spend cannot be measured', async () => {
    await installFillerRepositories();
    const now = sliceZeroNow();
    const { reviewId } = await insertFailedRetryReview({
      completedAt: new Date(now.getTime() - 90 * 60 * 1000),
      usage: 'unknown',
    });

    const summary = await recoverMissedReviews({ now });

    expect(summary.reviewsRetried).toBe(0);
    expect(summary.skippedRetrySpend).toBe(1);
    expect(await storedReview(reviewId)).toEqual(
      expect.objectContaining({ status: 'failed', terminalReason: 'assistant_timeout' })
    );
    expect(await storedAttempts(reviewId)).toHaveLength(2);
    expect(mockDispatchReview).not.toHaveBeenCalled();
  });

  it('does not restart a failed review after the pull request head moved', async () => {
    await installFillerRepositories();
    const now = sliceZeroNow();
    const { reviewId } = await insertFailedRetryReview({
      completedAt: new Date(now.getTime() - 90 * 60 * 1000),
      headSha: `${HEAD_SHA}-old`,
    });

    const summary = await recoverMissedReviews({ now });

    expect(summary.reviewsRetried).toBe(0);
    expect(summary.skippedStale).toBe(1);
    expect(await storedReview(reviewId)).toEqual(
      expect.objectContaining({ status: 'failed', terminalReason: 'assistant_timeout' })
    );
    expect(await storedAttempts(reviewId)).toHaveLength(2);
    expect(mockDispatchReview).not.toHaveBeenCalled();
  });

  it('does not restart an assistant_rate_limited_managed failure', async () => {
    await installFillerRepositories();
    const now = sliceZeroNow();
    const { reviewId } = await insertFailedRetryReview({
      completedAt: new Date(now.getTime() - 90 * 60 * 1000),
      terminalReason: 'assistant_rate_limited_managed',
      retryTerminalReason: 'assistant_rate_limited_managed',
    });

    const summary = await recoverMissedReviews({ now });

    expect(summary.reviewsRetried).toBe(0);
    expect(await storedReview(reviewId)).toEqual(
      expect.objectContaining({
        status: 'failed',
        terminalReason: 'assistant_rate_limited_managed',
      })
    );
    expect(await storedAttempts(reviewId)).toHaveLength(2);
    expect(mockDispatchReview).not.toHaveBeenCalled();
  });

  it('does not retry a review that reached the attempt cap', async () => {
    await installFillerRepositories();
    const now = sliceZeroNow();
    const { reviewId } = await insertFailedRetryReview({
      completedAt: new Date(now.getTime() - 90 * 60 * 1000),
      attempts: 3,
    });

    const summary = await recoverMissedReviews({ now });

    expect(summary.reviewsRetried).toBe(0);
    expect(await storedReview(reviewId)).toEqual(
      expect.objectContaining({ status: 'failed', terminalReason: 'assistant_timeout' })
    );
    expect(await storedAttempts(reviewId)).toHaveLength(AUTOMATIC_RETRY_ATTEMPT_LIMIT);
    expect(mockDispatchReview).not.toHaveBeenCalled();
  });

  it('keeps the shared per-run start limit across targeted failed-review retries', async () => {
    await installFillerRepositories();
    const now = sliceZeroNow();
    const candidateCount = RECOVER_MISSED_REVIEWS_START_LIMIT + 2;
    const pulls = Array.from({ length: candidateCount }, (_, index) =>
      openPullRequest({
        number: 100 + index,
        headSha: `${HEAD_SHA}-${index}`,
      })
    );
    mockFetchOpenPullRequests.mockResolvedValue(pulls);
    const reviewIds: string[] = [];
    for (let index = 0; index < candidateCount; index += 1) {
      const { reviewId } = await insertFailedRetryReview({
        completedAt: new Date(now.getTime() - 90 * 60 * 1000),
        prNumber: 100 + index,
        headSha: `${HEAD_SHA}-${index}`,
      });
      reviewIds.push(reviewId);
    }

    const summary = await recoverMissedReviews({ now });

    expect(summary.reviewsRetried).toBe(RECOVER_MISSED_REVIEWS_START_LIMIT);
    expect(summary.skippedStartLimit).toBe(candidateCount - RECOVER_MISSED_REVIEWS_START_LIMIT);
    expect(summary.providerFailures).toBe(0);
    const attemptCounts = await Promise.all(
      reviewIds.map(async reviewId => (await storedAttempts(reviewId)).length)
    );
    expect(attemptCounts.filter(count => count === AUTOMATIC_RETRY_ATTEMPT_LIMIT)).toHaveLength(
      RECOVER_MISSED_REVIEWS_START_LIMIT
    );
    expect(attemptCounts.filter(count => count === AUTOMATIC_RETRY_ATTEMPT_LIMIT - 1)).toHaveLength(
      candidateCount - RECOVER_MISSED_REVIEWS_START_LIMIT
    );
    expect(mockDispatchReview).toHaveBeenCalled();
  });

  it('creates only one attempt when two sweeps race for the same failed review', async () => {
    await installFillerRepositories();
    const now = sliceZeroNow();
    const { reviewId } = await insertFailedRetryReview({
      completedAt: new Date(now.getTime() - 90 * 60 * 1000),
    });

    const [first, second] = await Promise.all([
      recoverMissedReviews({ now }),
      recoverMissedReviews({ now }),
    ]);

    expect(first.reviewsRetried + second.reviewsRetried).toBe(1);
    expect(first.providerFailures + second.providerFailures).toBe(0);
    expect(await storedReview(reviewId)).toEqual(expect.objectContaining({ status: 'queued' }));
    const attempts = await storedAttempts(reviewId);
    expect(attempts).toHaveLength(AUTOMATIC_RETRY_ATTEMPT_LIMIT);
    expect(attempts.filter(attempt => attempt.retryReason === 'automatic_recovery')).toHaveLength(
      1
    );
    expect(mockDispatchReview).toHaveBeenCalledTimes(1);
  });
});
