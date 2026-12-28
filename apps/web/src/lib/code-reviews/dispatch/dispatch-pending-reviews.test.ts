const mockDispatchReview = jest.fn();
const mockGetReviewStatus = jest.fn();
const mockGetAgentConfigForOwner = jest.fn();
const mockPrepareReviewPayload = jest.fn();
const mockSendCodeReviewDisabledEmail = jest.fn();
const mockGetIntegrationById = jest.fn();
const mockUpdateCheckRun = jest.fn();
const mockCreatePRComment = jest.fn();
const mockHasPRCommentWithMarker = jest.fn();
const mockSetCommitStatus = jest.fn();
const mockCreateMRNote = jest.fn();
const mockHasMRNoteWithMarker = jest.fn();
const mockFetchPullRequestByNumber = jest.fn();
const mockFetchGitLabMergeRequest = jest.fn();

jest.mock('@/lib/code-reviews/client/code-review-worker-client', () => {
  const timeoutCode = 'CODE_REVIEW_WORKER_TIMEOUT';
  return {
    isCodeReviewWorkerTimeout: (error: unknown) =>
      error instanceof Error && (error as { code?: unknown }).code === timeoutCode,
    codeReviewWorkerClient: {
      dispatchReview: (...args: unknown[]) => mockDispatchReview(...args),
      getReviewStatus: (...args: unknown[]) => mockGetReviewStatus(...args),
    },
  };
});

jest.mock('@/lib/agent-config/db/agent-configs', () => ({
  getAgentConfigForOwner: (...args: unknown[]) => mockGetAgentConfigForOwner(...args),
}));

jest.mock('@/lib/code-reviews/triggers/prepare-review-payload', () => ({
  prepareReviewPayload: (...args: unknown[]) => mockPrepareReviewPayload(...args),
}));

jest.mock('@kilocode/web-shared/lib/email', () => ({
  sendCodeReviewDisabledEmail: (...args: unknown[]) => mockSendCodeReviewDisabledEmail(...args),
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationById: (...args: unknown[]) => mockGetIntegrationById(...args),
  getIntegrationForOwner: jest.fn().mockResolvedValue(null),
}));

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  updateCheckRun: (...args: unknown[]) => mockUpdateCheckRun(...args),
  createPRComment: (...args: unknown[]) => mockCreatePRComment(...args),
  hasPRCommentWithMarker: (...args: unknown[]) => mockHasPRCommentWithMarker(...args),
  fetchPullRequestByNumber: (...args: unknown[]) => mockFetchPullRequestByNumber(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  setCommitStatus: (...args: unknown[]) => mockSetCommitStatus(...args),
  createMRNote: (...args: unknown[]) => mockCreateMRNote(...args),
  hasMRNoteWithMarker: (...args: unknown[]) => mockHasMRNoteWithMarker(...args),
  fetchGitLabMergeRequest: (...args: unknown[]) => mockFetchGitLabMergeRequest(...args),
}));

jest.mock('@kilocode/web-shared/lib/constants', () => ({
  APP_URL: 'https://test.kilo.ai',
}));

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
import { captureException } from '@sentry/nextjs';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  agent_configs,
  claude_billing_connections,
  cloud_agent_code_review_attempts,
  cloud_agent_code_reviews,
  kilocode_users,
  organization_memberships,
  organizations,
  platform_integrations,
  type User,
} from '@kilocode/db/schema';
import type { ManualCodeReviewConfig } from '@kilocode/db/schema-types';
import { eq } from 'drizzle-orm';
import { or } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { tryDispatchPendingReviews } from './dispatch-pending-reviews';
import { GitLabReviewCredentialRejectedError } from '../errors';
import {
  CRON_PENDING_CODE_REVIEW_MAX_AGE_HOURS,
  cronPendingCodeReviewCreatedAtWindowSql,
} from './dispatch-constants';
import { gitLabPublicationMarker } from '../summary/gitlab-publication-marker';
import {
  cancelSupersededReviewsForPR,
  updateRepositoryReviewInstructionsMetadata,
} from '../db/code-reviews';

const REPO = `test-org/dispatch-pending-${Date.now()}`;
const FUNDED_BALANCE_MICRODOLLARS = 5_000_001;
const DEFAULT_TIER_BALANCE_MICRODOLLARS = 5_000_000;

type ReviewStatus = 'pending' | 'queued' | 'running';
type ReviewOwner = { type: 'user'; id: string } | { type: 'org'; id: string };

function minutesAgo(minutes: number) {
  return new Date(Date.now() - minutes * 60 * 1000).toISOString();
}

// A manual review carries a `manual_config` parsed by a strict zod schema, so
// the shape must match `ManualCodeReviewConfigSchema` exactly.
function manualReviewConfig(): ManualCodeReviewConfig {
  return {
    agentConfig: {
      review_style: 'balanced',
      focus_areas: [],
      model_slug: 'anthropic/claude-sonnet-4.6',
    },
    instructions: null,
    outputMode: 'kilo',
  };
}

// What undici `fetch` throws when nothing listens behind the worker URL: a
// `fetch failed` TypeError whose cause carries the ECONNREFUSED code.
function workerConnectionRefused() {
  const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8789'), {
    code: 'ECONNREFUSED',
    syscall: 'connect',
  });
  return new TypeError('fetch failed', { cause });
}

/** The error the client throws when a Worker call passes its deadline. */
function workerTimeout() {
  return Object.assign(new Error('Request timeout after 10000ms'), {
    code: 'CODE_REVIEW_WORKER_TIMEOUT',
  });
}

/** The structured lines the dispatch path emits for a probed dispatch failure. */
function dispatchProbeEvents(): Array<Record<string, unknown>> {
  return jest
    .mocked(logExceptInTest)
    .mock.calls.map(([line]) => String(line))
    .filter(line => line.includes('"event":"code_review.dispatch_ambiguous_failure"'))
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

/** The structured lines the dispatch path emits when a probe cannot be reconciled. */
function reconcileFailureEvents(): Array<Record<string, unknown>> {
  return jest
    .mocked(logExceptInTest)
    .mock.calls.map(([line]) => String(line))
    .filter(line => line.includes('"event":"code_review.dispatch_probe_reconcile_failed"'))
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

/** The countable dispatch outcome lines the shared dispatch path emits. */
function dispatchOutcomeEvents(): Array<Record<string, unknown>> {
  return jest
    .mocked(logExceptInTest)
    .mock.calls.map(([line]) => String(line))
    .filter(line => line.includes('"event":"code_review.dispatch_outcome"'))
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

/** The structured lines for a late row dispatched without a confirmed head. */
function lateReviewUnknownEvents(): Array<Record<string, unknown>> {
  return jest
    .mocked(logExceptInTest)
    .mock.calls.map(([line]) => String(line))
    .filter(line => line.includes('"event":"code_review.late_review_head_unknown"'))
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

function createDeferred<T>() {
  let resolve: (value: T | PromiseLike<T>) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });

  return { promise, resolve, reject };
}

describe('tryDispatchPendingReviews', () => {
  let testUser: User;
  let testOrganizationId: string;
  let userIntegrationId: string;
  let organizationIntegrationId: string;
  let reviewSequence = 0;

  beforeAll(async () => {
    testUser = await insertTestUser();
    const [organization] = await db
      .insert(organizations)
      .values({ name: `Dispatch Pending Reviews ${Date.now()}` })
      .returning({ id: organizations.id });
    testOrganizationId = organization.id;
    const [userIntegration, organizationIntegration] = await db
      .insert(platform_integrations)
      .values([
        {
          owned_by_user_id: testUser.id,
          platform: 'github',
          integration_type: 'app',
          platform_installation_id: `dispatch-user-${Date.now()}`,
          platform_account_id: 'dispatch-user',
          platform_account_login: 'dispatch-user',
          repository_access: 'all',
          integration_status: 'active',
        },
        {
          owned_by_organization_id: testOrganizationId,
          platform: 'github',
          integration_type: 'app',
          platform_installation_id: `dispatch-org-${Date.now()}`,
          platform_account_id: 'dispatch-org',
          platform_account_login: 'dispatch-org',
          repository_access: 'all',
          integration_status: 'active',
        },
      ])
      .returning({ id: platform_integrations.id });
    if (!userIntegration || !organizationIntegration) {
      throw new Error('Expected dispatch review integrations');
    }
    userIntegrationId = userIntegration.id;
    organizationIntegrationId = organizationIntegration.id;

    // The organization balance read resolves the paying member's allowance. An
    // organization-owned review runs as its code-review bot member, so the test
    // user joins the test organization to model that.
    await db.insert(organization_memberships).values({
      organization_id: testOrganizationId,
      kilo_user_id: testUser.id,
      role: 'member',
    });
  });

  beforeEach(() => {
    jest.mocked(captureException).mockClear();
    jest.mocked(logExceptInTest).mockClear();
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
    mockSendCodeReviewDisabledEmail.mockResolvedValue({ sent: true });
    mockGetIntegrationById.mockResolvedValue(null);
    mockUpdateCheckRun.mockResolvedValue(undefined);
    mockCreatePRComment.mockResolvedValue(undefined);
    mockHasPRCommentWithMarker.mockResolvedValue(false);
    mockSetCommitStatus.mockResolvedValue(undefined);
    mockCreateMRNote.mockResolvedValue(undefined);
    mockHasMRNoteWithMarker.mockResolvedValue(false);
    mockFetchPullRequestByNumber.mockResolvedValue(null);
    mockFetchGitLabMergeRequest.mockRejectedValue(
      new Error('no GitLab provider read in this test')
    );
  });

  afterEach(async () => {
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, REPO));
    await db
      .delete(agent_configs)
      .where(
        or(
          eq(agent_configs.owned_by_user_id, testUser.id),
          eq(agent_configs.owned_by_organization_id, testOrganizationId)
        )
      );
    mockDispatchReview.mockReset();
    mockGetReviewStatus.mockReset();
    mockGetAgentConfigForOwner.mockReset();
    mockPrepareReviewPayload.mockReset();
    mockSendCodeReviewDisabledEmail.mockReset();
    mockGetIntegrationById.mockReset();
    mockUpdateCheckRun.mockReset();
    mockCreatePRComment.mockReset();
    mockHasPRCommentWithMarker.mockReset();
    mockSetCommitStatus.mockReset();
    mockCreateMRNote.mockReset();
    mockHasMRNoteWithMarker.mockReset();
    mockFetchPullRequestByNumber.mockReset();
    mockFetchGitLabMergeRequest.mockReset();

    await setTestUserBalance(0);
    await db
      .update(organizations)
      .set({ settings: {}, total_microdollars_acquired: 0, microdollars_used: 0 })
      .where(eq(organizations.id, testOrganizationId));
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, testOrganizationId));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function setTestUserBalance(totalMicrodollarsAcquired: number, microdollarsUsed = 0) {
    await db
      .update(kilocode_users)
      .set({
        total_microdollars_acquired: totalMicrodollarsAcquired,
        microdollars_used: microdollarsUsed,
      })
      .where(eq(kilocode_users.id, testUser.id));
  }

  async function setTestOrganizationBalance(
    totalMicrodollarsAcquired: number,
    microdollarsUsed = 0
  ) {
    await db
      .update(organizations)
      .set({
        total_microdollars_acquired: totalMicrodollarsAcquired,
        microdollars_used: microdollarsUsed,
      })
      .where(eq(organizations.id, testOrganizationId));
  }

  function reviewValues({
    owner,
    status,
    createdAt,
    updatedAt,
    startedAt = null,
    platform = 'github',
    platformProjectId = null,
    manualConfig = null,
    checkRunId = null,
    reviewType = 'standard',
  }: {
    owner: ReviewOwner;
    status: ReviewStatus;
    createdAt: string;
    updatedAt: string;
    startedAt?: string | null;
    platform?: 'github' | 'gitlab' | 'bitbucket';
    platformProjectId?: number | null;
    manualConfig?: ManualCodeReviewConfig | null;
    checkRunId?: number | null;
    reviewType?: 'standard' | 'council';
  }) {
    const sequence = reviewSequence++;

    return {
      owned_by_user_id: owner.type === 'user' ? owner.id : null,
      owned_by_organization_id: owner.type === 'org' ? owner.id : null,
      platform_integration_id:
        owner.type === 'user' ? userIntegrationId : organizationIntegrationId,
      repo_full_name: REPO,
      pr_number: sequence + 1,
      pr_url: `https://github.com/${REPO}/pull/${sequence + 1}`,
      pr_title: `Test PR ${sequence + 1}`,
      pr_author: 'octocat',
      base_ref: 'main',
      head_ref: `feature/test-${sequence}`,
      head_sha: `sha-${sequence}`,
      platform,
      platform_project_id: platformProjectId,
      status,
      check_run_id: checkRunId,
      review_type: reviewType,
      started_at: startedAt,
      created_at: createdAt,
      updated_at: updatedAt,
      manual_config: manualConfig,
    };
  }

  function userReviewScope(prNumber: number) {
    return {
      owner: { type: 'user' as const, id: testUser.id, userId: testUser.id },
      platform: 'github' as const,
      repoFullName: REPO,
      prNumber,
    };
  }

  async function insertAgentConfigForUser(runtimeState: Record<string, unknown> = {}) {
    const [config] = await db
      .insert(agent_configs)
      .values({
        owned_by_user_id: testUser.id,
        agent_type: 'code_review',
        platform: 'github',
        config: {},
        is_enabled: true,
        runtime_state: runtimeState,
        created_by: testUser.id,
      })
      .returning();

    return config;
  }

  async function getStoredReview(reviewId: string) {
    const [review] = await db
      .select({
        status: cloud_agent_code_reviews.status,
        terminalReason: cloud_agent_code_reviews.terminal_reason,
        dispatchReservationId: cloud_agent_code_reviews.dispatch_reservation_id,
        errorMessage: cloud_agent_code_reviews.error_message,
        model: cloud_agent_code_reviews.model,
      })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId))
      .limit(1);

    return review;
  }

  it('dispatches pending Bitbucket work', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'org', id: testOrganizationId } satisfies ReviewOwner;
    await setTestOrganizationBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          platform: 'bitbucket',
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const result = await tryDispatchPendingReviews({
      type: 'org',
      id: testOrganizationId,
      userId: testUser.id,
    });

    expect(result).toEqual(expect.objectContaining({ dispatched: 1, notDispatched: 0 }));
    expect(await getStoredReview(review.id)).toEqual(
      expect.objectContaining({ status: 'queued', dispatchReservationId: expect.any(String) })
    );
    expect(mockGetAgentConfigForOwner).toHaveBeenCalledWith(
      { type: 'org', id: testOrganizationId, userId: testUser.id },
      'code_review',
      'bitbucket'
    );
    expect(mockPrepareReviewPayload).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: review.id, platform: 'bitbucket' })
    );
    expect(mockDispatchReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: review.id, skipBalanceCheck: false })
    );
    expect(dispatchOutcomeEvents()).toEqual([
      {
        event: 'code_review.dispatch_outcome',
        outcome: 'dispatched',
        platform: 'bitbucket',
        reviewId: review.id,
      },
    ]);
  });

  it('persists the selected model when the review is dispatched', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockPrepareReviewPayload.mockImplementation((params: { reviewId: string }) => ({
      reviewId: params.reviewId,
      sessionInput: { prompt: 'Review this change.', model: 'openai/gpt-5' },
    }));
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({ owner, status: 'pending', createdAt: timestamp, updatedAt: timestamp })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await tryDispatchPendingReviews({ type: 'user', id: testUser.id, userId: testUser.id });

    expect(await getStoredReview(review.id)).toEqual(
      expect.objectContaining({ model: 'openai/gpt-5' })
    );
  });

  it('applies a per-repository model override to the dispatched config', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockGetAgentConfigForOwner.mockResolvedValue({
      id: 'test-agent-config',
      config: {
        model_slug: 'anthropic/claude-sonnet-4.6',
        thinking_effort: null,
        repository_model_overrides: [
          {
            repository_id: 123,
            repo_full_name: REPO,
            model_slug: 'openai/gpt-5',
            thinking_effort: 'high',
          },
        ],
      },
      is_enabled: true,
      runtime_state: {},
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({ owner, status: 'pending', createdAt: timestamp, updatedAt: timestamp })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await tryDispatchPendingReviews({ type: 'user', id: testUser.id, userId: testUser.id });

    expect(mockPrepareReviewPayload).toHaveBeenCalledWith(
      expect.objectContaining({
        reviewId: review.id,
        agentConfig: expect.objectContaining({
          config: expect.objectContaining({
            model_slug: 'openai/gpt-5',
            thinking_effort: 'high',
          }),
        }),
      })
    );
  });

  it('puts the accepted attempt marker in the GitLab summary instructions', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    await db.insert(cloud_agent_code_reviews).values(
      reviewValues({
        owner,
        platform: 'gitlab',
        status: 'pending',
        createdAt: timestamp,
        updatedAt: timestamp,
      })
    );

    await tryDispatchPendingReviews({ ...owner, userId: owner.id });

    expect(mockDispatchReview).toHaveBeenCalledTimes(1);
    const [{ attemptId, sessionInput }] = mockDispatchReview.mock.calls[0];
    expect(sessionInput.prompt).toContain(gitLabPublicationMarker(attemptId));
    expect(sessionInput.prompt).not.toContain(attemptId);
  });

  it('uses the global model when no repository override matches', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockGetAgentConfigForOwner.mockResolvedValue({
      id: 'test-agent-config',
      config: {
        model_slug: 'anthropic/claude-sonnet-4.6',
        thinking_effort: null,
        repository_model_overrides: [
          {
            repository_id: 999,
            repo_full_name: 'some-other-org/some-other-repo',
            model_slug: 'openai/gpt-5',
            thinking_effort: 'high',
          },
        ],
      },
      is_enabled: true,
      runtime_state: {},
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({ owner, status: 'pending', createdAt: timestamp, updatedAt: timestamp })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await tryDispatchPendingReviews({ type: 'user', id: testUser.id, userId: testUser.id });

    expect(mockPrepareReviewPayload).toHaveBeenCalledWith(
      expect.objectContaining({
        reviewId: review.id,
        agentConfig: expect.objectContaining({
          config: expect.objectContaining({ model_slug: 'anthropic/claude-sonnet-4.6' }),
        }),
      })
    );
  });

  it('keeps organization concurrency at 50 reviews', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'org', id: testOrganizationId } satisfies ReviewOwner;
    await setTestOrganizationBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);

    await db.insert(cloud_agent_code_reviews).values([
      ...Array.from({ length: 48 }, () =>
        reviewValues({
          owner,
          status: 'running',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
          startedAt: recentTimestamp,
        })
      ),
      ...Array.from({ length: 5 }, () =>
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      ),
    ]);

    const result = await tryDispatchPendingReviews({
      type: 'org',
      id: testOrganizationId,
      userId: testUser.id,
    });

    expect(result).toEqual({
      dispatched: 2,
      notDispatched: 0,
      activeCount: 50,
    });
    expect(mockDispatchReview).toHaveBeenCalledTimes(2);
    expect(mockPrepareReviewPayload).toHaveBeenCalledTimes(2);
  });

  it('dispatches up to 3 personal reviews when the user has more than $5 in credits', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(FUNDED_BALANCE_MICRODOLLARS);

    await db.insert(cloud_agent_code_reviews).values(
      Array.from({ length: 5 }, () =>
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
    );

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    expect(result).toEqual({
      dispatched: 3,
      notDispatched: 0,
      activeCount: 3,
    });
    expect(mockDispatchReview).toHaveBeenCalledTimes(3);
  });

  it('uses the default limit while a due credit expiration is unprocessed', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(FUNDED_BALANCE_MICRODOLLARS);
    await db
      .update(kilocode_users)
      .set({ next_credit_expiration_at: minutesAgo(1) })
      .where(eq(kilocode_users.id, testUser.id));
    await db.insert(cloud_agent_code_reviews).values(
      Array.from({ length: 5 }, () =>
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
    );

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    await db
      .update(kilocode_users)
      .set({ next_credit_expiration_at: null })
      .where(eq(kilocode_users.id, testUser.id));
    expect(result.dispatched).toBeLessThan(3);
  });

  it('dispatches one additional funded personal review when two are already active', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(FUNDED_BALANCE_MICRODOLLARS);

    await db.insert(cloud_agent_code_reviews).values([
      ...Array.from({ length: 2 }, () =>
        reviewValues({
          owner,
          status: 'running',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
          startedAt: recentTimestamp,
        })
      ),
      ...Array.from({ length: 5 }, () =>
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      ),
    ]);

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    expect(result).toEqual({
      dispatched: 1,
      notDispatched: 0,
      activeCount: 3,
    });
    expect(mockDispatchReview).toHaveBeenCalledTimes(1);
  });

  it('disables Code Reviewer for pre-worker GitHub installation failures', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    const agentConfig = await insertAgentConfigForUser();
    mockGetAgentConfigForOwner.mockResolvedValue(agentConfig);
    mockPrepareReviewPayload.mockRejectedValue(
      new Error(
        'GitHub token or active app installation required for this repository (no_installation_found)'
      )
    );

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedReview = await getStoredReview(review.id);
    const storedConfig = await db.query.agent_configs.findFirst({
      where: eq(agent_configs.id, agentConfig.id),
    });

    expect(result.dispatched).toBe(0);
    expect(mockDispatchReview).not.toHaveBeenCalled();
    expect(storedReview).toEqual(
      expect.objectContaining({
        status: 'failed',
        terminalReason: 'github_installation_required',
        dispatchReservationId: null,
      })
    );
    expect(storedConfig?.is_enabled).toBe(false);
    expect(mockSendCodeReviewDisabledEmail).toHaveBeenCalledTimes(1);
    expect(dispatchOutcomeEvents()).toEqual([
      {
        event: 'code_review.dispatch_outcome',
        outcome: 'refused',
        platform: 'github',
        reviewId: review.id,
        reason: 'github_installation_required',
      },
    ]);
  });

  it('removes only the failing GitLab project from selection after a project access failure', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    const [gitlabConfig] = await db
      .insert(agent_configs)
      .values({
        owned_by_user_id: testUser.id,
        agent_type: 'code_review',
        platform: 'gitlab',
        config: {
          selected_repository_ids: [101, 202],
          manually_added_repositories: [
            { id: 101, name: 'one', full_name: 'group/one', private: false },
          ],
        },
        is_enabled: true,
        created_by: testUser.id,
      })
      .returning();
    mockGetAgentConfigForOwner.mockResolvedValue(gitlabConfig);
    mockPrepareReviewPayload.mockRejectedValue(
      new Error(
        'Failed to create Project Access Token for GitLab code review on group/one. Error: GitLab create Project Access Token failed: 400 - {"message":"400 Bad request - User does not have permission"}'
      )
    );

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          platform: 'gitlab',
          platformProjectId: 101,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedReview = await getStoredReview(review.id);
    const storedConfig = await db.query.agent_configs.findFirst({
      where: eq(agent_configs.id, gitlabConfig.id),
    });

    expect(result.dispatched).toBe(0);
    expect(storedReview).toEqual(
      expect.objectContaining({
        status: 'failed',
        terminalReason: 'gitlab_project_access_required',
        dispatchReservationId: null,
      })
    );
    expect(storedConfig?.is_enabled).toBe(true);
    expect(storedConfig?.runtime_state).toEqual({});
    expect(storedConfig?.config).toEqual(
      expect.objectContaining({
        selected_repository_ids: [202],
        manually_added_repositories: [],
      })
    );
    expect(mockSendCodeReviewDisabledEmail).not.toHaveBeenCalled();
  });

  it('fails a review without an unexpected error when GitLab rejects the connected credential', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockPrepareReviewPayload.mockRejectedValue(
      new GitLabReviewCredentialRejectedError(userIntegrationId, REPO)
    );

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          platform: 'gitlab',
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedReview = await getStoredReview(review.id);

    expect(result.dispatched).toBe(0);
    expect(mockDispatchReview).not.toHaveBeenCalled();
    // The owner still sees the failure and what to do about it.
    expect(storedReview).toEqual(
      expect.objectContaining({
        status: 'failed',
        dispatchReservationId: null,
        errorMessage: expect.stringContaining('Reconnect the GitLab integration, then retry.'),
      })
    );
    // A revoked or expired customer credential is an expected state, not a
    // production error, so dispatch does not report it to Sentry.
    expect(captureException).not.toHaveBeenCalled();
    expect(dispatchOutcomeEvents()).toEqual([
      {
        event: 'code_review.dispatch_outcome',
        outcome: 'refused',
        platform: 'gitlab',
        reviewId: review.id,
        reason: 'gitlab_credential_rejected',
      },
    ]);
    // The reason is the typed category; the error's repository name and action
    // text never enter the countable line.
    expect(JSON.stringify(dispatchOutcomeEvents())).not.toContain(REPO);
  });

  it('records disabled automated configuration as a refusal and still fails the review', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    mockGetAgentConfigForOwner.mockResolvedValueOnce({
      config: {},
      is_enabled: false,
      runtime_state: {},
    });
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({ owner, status: 'pending', createdAt: timestamp, updatedAt: timestamp })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await tryDispatchPendingReviews({ ...owner, userId: testUser.id });

    expect(mockPrepareReviewPayload).not.toHaveBeenCalled();
    expect(mockDispatchReview).not.toHaveBeenCalled();
    expect(await getStoredReview(review.id)).toMatchObject({
      status: 'failed',
      dispatchReservationId: null,
      errorMessage: expect.stringContaining('Dispatch failed: Code Reviewer is disabled'),
    });
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('Code Reviewer is disabled') }),
      expect.objectContaining({ tags: { operation: 'dispatch-pending-review' } })
    );
    expect(dispatchOutcomeEvents()).toEqual([
      {
        event: 'code_review.dispatch_outcome',
        outcome: 'refused',
        platform: 'github',
        reviewId: review.id,
        reason: 'configuration_disabled',
      },
    ]);
  });

  it('keeps a review pending when preparation hits a retryable service error', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockPrepareReviewPayload.mockRejectedValue(
      Object.assign(new Error('temporary read failure'), { name: 'SecretUnavailableError' })
    );

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    expect(mockDispatchReview).not.toHaveBeenCalled();
    expect(await getStoredReview(review.id)).toEqual(
      expect.objectContaining({
        status: 'pending',
        dispatchReservationId: null,
        errorMessage: null,
      })
    );
    expect(captureException).not.toHaveBeenCalled();
    expect(dispatchOutcomeEvents()).toEqual([]);
  });

  it('records an unclassified pre-dispatch failure as unknown without its message', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    const errorMessage = 'prepare failed for an internal reason';
    mockPrepareReviewPayload.mockRejectedValue(new Error(errorMessage));

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    expect(dispatchOutcomeEvents()).toEqual([
      {
        event: 'code_review.dispatch_outcome',
        outcome: 'failed',
        platform: 'github',
        reviewId: review.id,
        reason: 'unknown',
      },
    ]);
    expect(JSON.stringify(dispatchOutcomeEvents())).not.toContain(errorMessage);
  });

  it('disables Code Reviewer for selected-model worker status failures', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    const errorMessage =
      'prepareSession failed (400): {"error":{"message":"Selected model is not available for this cloud agent session"}}';
    const agentConfig = await insertAgentConfigForUser();
    mockGetAgentConfigForOwner.mockResolvedValue(agentConfig);
    mockDispatchReview.mockRejectedValue(
      new Error("Dispatch returned terminal status 'failed' for review selected-model-review")
    );
    mockGetReviewStatus.mockResolvedValue({
      reviewId: 'unused',
      status: 'failed',
      errorMessage,
      terminalReason: 'selected_model_unavailable',
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedReview = await getStoredReview(review.id);
    const storedConfig = await db.query.agent_configs.findFirst({
      where: eq(agent_configs.id, agentConfig.id),
    });

    expect(result).toEqual({ dispatched: 1, notDispatched: 0, activeCount: 1 });
    expect(storedReview).toEqual(
      expect.objectContaining({
        status: 'failed',
        terminalReason: 'selected_model_unavailable',
        errorMessage,
      })
    );
    expect(storedConfig?.is_enabled).toBe(false);
    expect(mockSendCodeReviewDisabledEmail).toHaveBeenCalledTimes(1);
  });

  it('disables only the Bitbucket config after a Bitbucket action-required failure', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'org', id: testOrganizationId } satisfies ReviewOwner;
    await setTestOrganizationBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    const [githubConfig, bitbucketConfig] = await db
      .insert(agent_configs)
      .values([
        {
          owned_by_organization_id: testOrganizationId,
          agent_type: 'code_review',
          platform: 'github',
          config: {},
          is_enabled: true,
          created_by: testUser.id,
        },
        {
          owned_by_organization_id: testOrganizationId,
          agent_type: 'code_review',
          platform: 'bitbucket',
          config: {},
          is_enabled: true,
          created_by: testUser.id,
        },
      ])
      .returning();
    mockGetAgentConfigForOwner.mockResolvedValue(bitbucketConfig);
    mockPrepareReviewPayload.mockRejectedValue(
      new Error('Selected model is not available for this cloud agent session')
    );
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          platform: 'bitbucket',
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await tryDispatchPendingReviews({
      type: 'org',
      id: testOrganizationId,
      userId: testUser.id,
    });

    const storedGithubConfig = await db.query.agent_configs.findFirst({
      where: eq(agent_configs.id, githubConfig.id),
    });
    const storedBitbucketConfig = await db.query.agent_configs.findFirst({
      where: eq(agent_configs.id, bitbucketConfig.id),
    });
    expect(storedGithubConfig?.is_enabled).toBe(true);
    expect(storedGithubConfig?.runtime_state).toEqual({});
    expect(storedBitbucketConfig?.is_enabled).toBe(false);
    expect(storedBitbucketConfig?.runtime_state).toEqual(
      expect.objectContaining({
        code_review_action_required: expect.objectContaining({
          reason: 'selected_model_unavailable',
          triggeringReviewId: review.id,
        }),
      })
    );
  });

  it('refuses to prepare pending work while action-required state is present', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    const actionRequiredState = {
      code_review_action_required: {
        reason: 'byok_invalid_key',
        detectedAt: minutesAgo(10),
        lastSeenAt: minutesAgo(9),
        lastErrorMessage:
          'Code Reviewer was disabled because the selected BYOK API key is invalid or has been revoked. Update the key or choose another model, then enable Code Reviewer again.',
      },
    };
    const agentConfig = await insertAgentConfigForUser(actionRequiredState);
    mockGetAgentConfigForOwner.mockResolvedValue(agentConfig);

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedReview = await getStoredReview(review.id);
    const storedConfig = await db.query.agent_configs.findFirst({
      where: eq(agent_configs.id, agentConfig.id),
    });

    expect(mockPrepareReviewPayload).not.toHaveBeenCalled();
    expect(mockDispatchReview).not.toHaveBeenCalled();
    expect(mockSendCodeReviewDisabledEmail).not.toHaveBeenCalled();
    expect(storedConfig?.runtime_state).toEqual(actionRequiredState);
    expect(storedReview).toEqual(
      expect.objectContaining({
        status: 'failed',
        terminalReason: 'byok_invalid_key',
        dispatchReservationId: null,
      })
    );
  });

  it('does not dispatch funded personal reviews when three are already active', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(FUNDED_BALANCE_MICRODOLLARS);

    await db.insert(cloud_agent_code_reviews).values([
      ...Array.from({ length: 3 }, () =>
        reviewValues({
          owner,
          status: 'running',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
          startedAt: recentTimestamp,
        })
      ),
      ...Array.from({ length: 2 }, () =>
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      ),
    ]);

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    expect(result).toEqual({
      dispatched: 0,
      notDispatched: 0,
      activeCount: 3,
    });
    expect(mockDispatchReview).not.toHaveBeenCalled();
  });

  it('dispatches only 1 personal review when the user has exactly $5 in credits', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);

    await db.insert(cloud_agent_code_reviews).values(
      Array.from({ length: 5 }, () =>
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
    );

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    expect(result).toEqual({
      dispatched: 1,
      notDispatched: 0,
      activeCount: 1,
    });
    expect(mockDispatchReview).toHaveBeenCalledTimes(1);
  });

  it('dispatches only 1 personal review when the user has less than $5 in credits', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS - 1);

    await db.insert(cloud_agent_code_reviews).values(
      Array.from({ length: 5 }, () =>
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
    );

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    expect(result).toEqual({
      dispatched: 1,
      notDispatched: 0,
      activeCount: 1,
    });
    expect(mockDispatchReview).toHaveBeenCalledTimes(1);
  });

  it('reserves a one-slot owner before slow payload preparation and releases the owner lock', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    const preparationStarted = createDeferred<void>();
    const releasePreparation = createDeferred<void>();
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);

    await db.insert(cloud_agent_code_reviews).values(
      Array.from({ length: 2 }, () =>
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
    );

    mockPrepareReviewPayload.mockImplementationOnce(async (params: { reviewId: string }) => {
      preparationStarted.resolve(undefined);
      await releasePreparation.promise;
      return { reviewId: params.reviewId, sessionInput: { prompt: 'Review this change.' } };
    });

    const firstDispatch = tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    await preparationStarted.promise;

    const reviewsWhilePreparing = await db
      .select({ status: cloud_agent_code_reviews.status })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, REPO));
    expect(reviewsWhilePreparing.filter(review => review.status === 'queued')).toHaveLength(1);
    expect(reviewsWhilePreparing.filter(review => review.status === 'pending')).toHaveLength(1);

    const secondResult = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });
    expect(secondResult).toEqual({ dispatched: 0, notDispatched: 0, activeCount: 1 });
    expect(mockPrepareReviewPayload).toHaveBeenCalledTimes(1);

    releasePreparation.resolve(undefined);
    await expect(firstDispatch).resolves.toEqual({
      dispatched: 1,
      notDispatched: 0,
      activeCount: 1,
    });
  });

  it('recovers stale queued reviews before payload metadata updates refresh updated_at', async () => {
    const staleQueuedTimestamp = minutesAgo(6);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockPrepareReviewPayload.mockImplementationOnce(async (params: { reviewId: string }) => {
      await updateRepositoryReviewInstructionsMetadata(params.reviewId, {
        used: false,
        ref: null,
        truncated: false,
      });
      return { reviewId: params.reviewId, sessionInput: { prompt: 'Review this change.' } };
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'queued',
          createdAt: staleQueuedTimestamp,
          updatedAt: staleQueuedTimestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected stale queued review to be inserted');
    }

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(result).toEqual({ dispatched: 1, notDispatched: 0, activeCount: 1 });
    expect(mockDispatchReview).toHaveBeenCalledTimes(1);
    expect(storedReview?.status).toBe('queued');
    expect(storedReview?.updated_at).not.toBe(staleQueuedTimestamp);
  });

  it('claims the oldest pending review regardless of age', async () => {
    const oldPendingTimestamp = minutesAgo(150);
    const recentPendingTimestamp = minutesAgo(30);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);

    const [oldPendingReview, recentPendingReview] = await db
      .insert(cloud_agent_code_reviews)
      .values([
        reviewValues({
          owner,
          status: 'pending',
          createdAt: oldPendingTimestamp,
          updatedAt: oldPendingTimestamp,
        }),
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentPendingTimestamp,
          updatedAt: recentPendingTimestamp,
        }),
      ])
      .returning({ id: cloud_agent_code_reviews.id });

    if (!oldPendingReview || !recentPendingReview) {
      throw new Error('Expected old and recent pending reviews to be inserted');
    }

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedOldPendingReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, oldPendingReview.id),
    });
    const storedRecentPendingReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, recentPendingReview.id),
    });

    expect(result).toEqual({ dispatched: 1, notDispatched: 0, activeCount: 1 });
    expect(storedOldPendingReview?.status).toBe('queued');
    expect(storedRecentPendingReview?.status).toBe('pending');
    expect(mockPrepareReviewPayload).toHaveBeenCalledWith({
      reviewId: oldPendingReview.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { id: 'test-agent-config', config: {}, is_enabled: true, runtime_state: {} },
      platform: 'github',
    });
    expect(mockPrepareReviewPayload).not.toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: recentPendingReview.id })
    );
  });

  it('reserves and dispatches a 90-minute-old pending review for an owner with a free slot', async () => {
    const tooRecentTimestamp = minutesAgo(30);
    const eligibleTimestamp = minutesAgo(65);
    const oldTimestamp = minutesAgo(90);
    const recentlyUpdatedAt = minutesAgo(5);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);

    const [tooRecentReview, eligibleReview, oldReview] = await db
      .insert(cloud_agent_code_reviews)
      .values([
        reviewValues({
          owner,
          status: 'pending',
          createdAt: tooRecentTimestamp,
          updatedAt: tooRecentTimestamp,
        }),
        reviewValues({
          owner,
          status: 'pending',
          createdAt: eligibleTimestamp,
          updatedAt: recentlyUpdatedAt,
        }),
        reviewValues({
          owner,
          status: 'pending',
          createdAt: oldTimestamp,
          updatedAt: recentlyUpdatedAt,
        }),
      ])
      .returning({ id: cloud_agent_code_reviews.id });

    if (!tooRecentReview || !eligibleReview || !oldReview) {
      throw new Error('Expected pending reviews to be inserted');
    }

    const result = await tryDispatchPendingReviews(
      {
        type: 'user',
        id: testUser.id,
        userId: testUser.id,
      },
      { pendingCreatedAtWindow: cronPendingCodeReviewCreatedAtWindowSql() }
    );

    const storedTooRecentReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, tooRecentReview.id),
    });
    const storedEligibleReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, eligibleReview.id),
    });
    const storedOldReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, oldReview.id),
    });

    expect(result).toEqual({ dispatched: 1, notDispatched: 0, activeCount: 1 });
    expect(storedTooRecentReview?.status).toBe('pending');
    expect(storedEligibleReview?.status).toBe('pending');
    expect(storedOldReview?.status).toBe('queued');
    expect(storedOldReview?.dispatch_reservation_id).not.toBeNull();
    expect(mockPrepareReviewPayload).toHaveBeenCalledWith({
      reviewId: oldReview.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { id: 'test-agent-config', config: {}, is_enabled: true, runtime_state: {} },
      platform: 'github',
    });
    expect(mockDispatchReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: oldReview.id })
    );
    expect(mockPrepareReviewPayload).not.toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: tooRecentReview.id })
    );
    expect(mockPrepareReviewPayload).not.toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: eligibleReview.id })
    );
  });

  it('leaves a pending review older than the reaper boundary for the reaper', async () => {
    const pastReaperTimestamp = new Date(
      Date.now() - (CRON_PENDING_CODE_REVIEW_MAX_AGE_HOURS + 1) * 60 * 60 * 1000
    ).toISOString();
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: pastReaperTimestamp,
          updatedAt: minutesAgo(5),
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected a pending review to be inserted');
    }

    const result = await tryDispatchPendingReviews(
      {
        type: 'user',
        id: testUser.id,
        userId: testUser.id,
      },
      { pendingCreatedAtWindow: cronPendingCodeReviewCreatedAtWindowSql() }
    );

    expect(result).toEqual({ dispatched: 0, notDispatched: 0, activeCount: 0 });
    expect(mockDispatchReview).not.toHaveBeenCalled();
    expect(await getStoredReview(review.id)).toEqual(
      expect.objectContaining({ status: 'pending' })
    );
  });

  it('cancels an aged pending review whose pull request merged when an inline dispatch wakes it', async () => {
    const oldTimestamp = minutesAgo(90);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockGetIntegrationById.mockResolvedValue({
      id: userIntegrationId,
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

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: oldTimestamp,
          updatedAt: minutesAgo(5),
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected a pending review to be inserted');
    }

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });
    if (!storedReview) {
      throw new Error('Expected the inserted review to be readable');
    }

    mockFetchPullRequestByNumber.mockResolvedValue({
      state: 'merged',
      headSha: storedReview.head_sha,
    });

    // No cron window: an inline dispatch woke this row instead.
    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    expect(result).toEqual({ dispatched: 0, notDispatched: 0, activeCount: 0 });
    expect(mockDispatchReview).not.toHaveBeenCalled();
    expect(await getStoredReview(review.id)).toEqual(
      expect.objectContaining({
        status: 'cancelled',
        terminalReason: 'superseded',
        errorMessage: 'Pull request was merged',
      })
    );
  });

  it('dispatches a fresh pending review without a head check', async () => {
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockGetIntegrationById.mockResolvedValue({
      id: userIntegrationId,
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
    mockFetchPullRequestByNumber.mockResolvedValue({ state: 'merged', headSha: 'other-head-sha' });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: minutesAgo(1),
          updatedAt: minutesAgo(1),
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected a pending review to be inserted');
    }

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    expect(result).toEqual({ dispatched: 1, notDispatched: 0, activeCount: 1 });
    expect(mockFetchPullRequestByNumber).not.toHaveBeenCalled();
    expect(await getStoredReview(review.id)).toEqual(expect.objectContaining({ status: 'queued' }));
  });

  it('cancels a late pending review whose pull request moved to another commit', async () => {
    const oldTimestamp = minutesAgo(90);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockGetIntegrationById.mockResolvedValue({
      id: userIntegrationId,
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

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: oldTimestamp,
          updatedAt: minutesAgo(5),
          checkRunId: 42,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected a pending review to be inserted');
    }

    mockFetchPullRequestByNumber.mockResolvedValue({
      state: 'open',
      headSha: 'newer-head-sha',
    });

    const result = await tryDispatchPendingReviews(
      {
        type: 'user',
        id: testUser.id,
        userId: testUser.id,
      },
      { pendingCreatedAtWindow: cronPendingCodeReviewCreatedAtWindowSql() }
    );

    expect(result).toEqual({ dispatched: 0, notDispatched: 0, activeCount: 0 });
    expect(mockPrepareReviewPayload).not.toHaveBeenCalled();
    expect(mockDispatchReview).not.toHaveBeenCalled();
    expect(mockUpdateCheckRun).toHaveBeenCalledWith(
      '12345',
      'test-org',
      expect.any(String),
      42,
      expect.objectContaining({
        status: 'completed',
        conclusion: 'cancelled',
        output: expect.objectContaining({ title: 'Kilo Code Review superseded' }),
      }),
      'standard',
      userIntegrationId,
      'workflow'
    );
    expect(await getStoredReview(review.id)).toEqual(
      expect.objectContaining({
        status: 'cancelled',
        terminalReason: 'superseded',
        errorMessage: 'Superseded by new push',
      })
    );
  });

  it('cancels a late pending review whose pull request merged before it ran', async () => {
    const oldTimestamp = minutesAgo(90);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockGetIntegrationById.mockResolvedValue({
      id: userIntegrationId,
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

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: oldTimestamp,
          updatedAt: minutesAgo(5),
          checkRunId: 43,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected a pending review to be inserted');
    }

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });
    if (!storedReview) {
      throw new Error('Expected the inserted review to be readable');
    }

    mockFetchPullRequestByNumber.mockResolvedValue({
      state: 'merged',
      headSha: storedReview.head_sha,
    });

    const result = await tryDispatchPendingReviews(
      {
        type: 'user',
        id: testUser.id,
        userId: testUser.id,
      },
      { pendingCreatedAtWindow: cronPendingCodeReviewCreatedAtWindowSql() }
    );

    expect(result).toEqual({ dispatched: 0, notDispatched: 0, activeCount: 0 });
    expect(mockDispatchReview).not.toHaveBeenCalled();
    expect(mockUpdateCheckRun).toHaveBeenCalledWith(
      '12345',
      'test-org',
      expect.any(String),
      43,
      expect.objectContaining({
        status: 'completed',
        conclusion: 'cancelled',
        output: expect.objectContaining({ title: 'Kilo Code Review cancelled' }),
      }),
      'standard',
      userIntegrationId,
      'workflow'
    );
    expect(await getStoredReview(review.id)).toEqual(
      expect.objectContaining({
        status: 'cancelled',
        terminalReason: 'superseded',
        errorMessage: 'Pull request was merged',
      })
    );
  });

  it('cancels a late pending review whose pull request closed unmerged', async () => {
    const oldTimestamp = minutesAgo(90);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockGetIntegrationById.mockResolvedValue({
      id: userIntegrationId,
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

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: oldTimestamp,
          updatedAt: minutesAgo(5),
          checkRunId: 45,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected a pending review to be inserted');
    }

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });
    if (!storedReview) {
      throw new Error('Expected the inserted review to be readable');
    }

    mockFetchPullRequestByNumber.mockResolvedValue({
      state: 'closed',
      headSha: storedReview.head_sha,
    });

    const result = await tryDispatchPendingReviews(
      {
        type: 'user',
        id: testUser.id,
        userId: testUser.id,
      },
      { pendingCreatedAtWindow: cronPendingCodeReviewCreatedAtWindowSql() }
    );

    expect(result).toEqual({ dispatched: 0, notDispatched: 0, activeCount: 0 });
    expect(mockDispatchReview).not.toHaveBeenCalled();
    expect(mockUpdateCheckRun).toHaveBeenCalledWith(
      '12345',
      'test-org',
      expect.any(String),
      45,
      expect.objectContaining({
        status: 'completed',
        conclusion: 'cancelled',
        output: expect.objectContaining({ title: 'Kilo Code Review cancelled' }),
      }),
      'standard',
      userIntegrationId,
      'workflow'
    );
    expect(await getStoredReview(review.id)).toEqual(
      expect.objectContaining({
        status: 'cancelled',
        terminalReason: 'pull_request_closed',
        errorMessage: 'Pull request was closed',
      })
    );
  });

  it('frees a closed pull request row so the next pending review runs on the next tick', async () => {
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockGetIntegrationById.mockResolvedValue({
      id: userIntegrationId,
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

    const inserted = await db
      .insert(cloud_agent_code_reviews)
      .values([
        reviewValues({
          owner,
          status: 'pending',
          createdAt: minutesAgo(90),
          updatedAt: minutesAgo(5),
        }),
        reviewValues({
          owner,
          status: 'pending',
          createdAt: minutesAgo(80),
          updatedAt: minutesAgo(5),
        }),
      ])
      .returning({
        id: cloud_agent_code_reviews.id,
        prNumber: cloud_agent_code_reviews.pr_number,
        headSha: cloud_agent_code_reviews.head_sha,
      });

    const closedReview = inserted[0];
    const openReview = inserted[1];
    if (!closedReview || !openReview) {
      throw new Error('Expected both pending reviews to be inserted');
    }

    mockFetchPullRequestByNumber.mockImplementation(async ({ number }: { number: number }) =>
      number === closedReview.prNumber
        ? { state: 'closed', headSha: closedReview.headSha }
        : { state: 'open', headSha: openReview.headSha }
    );

    const window = { pendingCreatedAtWindow: cronPendingCodeReviewCreatedAtWindowSql() };
    const dispatchOwner = {
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    } satisfies ReviewOwner & { userId: string };

    const first = await tryDispatchPendingReviews(dispatchOwner, window);

    expect(first).toEqual({ dispatched: 0, notDispatched: 0, activeCount: 0 });
    expect(await getStoredReview(closedReview.id)).toEqual(
      expect.objectContaining({ status: 'cancelled', terminalReason: 'pull_request_closed' })
    );
    expect(await getStoredReview(openReview.id)).toEqual(
      expect.objectContaining({ status: 'pending' })
    );

    const second = await tryDispatchPendingReviews(dispatchOwner, window);

    expect(second).toEqual({ dispatched: 1, notDispatched: 0, activeCount: 1 });
    expect(mockDispatchReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: openReview.id })
    );
    expect(await getStoredReview(openReview.id)).toEqual(
      expect.objectContaining({ status: 'queued' })
    );
  });

  it('does not cancel a late review that moves to a new head while the check runs', async () => {
    const oldTimestamp = minutesAgo(90);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockGetIntegrationById.mockResolvedValue({
      id: userIntegrationId,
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

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: oldTimestamp,
          updatedAt: minutesAgo(5),
          checkRunId: 44,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected a pending review to be inserted');
    }

    mockFetchPullRequestByNumber.mockImplementation(async () => {
      // A merge-head webhook moves the reserved row to the new head while the
      // provider read of the old head is in flight.
      await db
        .update(cloud_agent_code_reviews)
        .set({ head_sha: 'merge-head-sha' })
        .where(eq(cloud_agent_code_reviews.id, review.id));
      return { state: 'open', headSha: 'other-head-sha' };
    });

    const result = await tryDispatchPendingReviews(
      {
        type: 'user',
        id: testUser.id,
        userId: testUser.id,
      },
      { pendingCreatedAtWindow: cronPendingCodeReviewCreatedAtWindowSql() }
    );

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(result).toEqual({ dispatched: 0, notDispatched: 0, activeCount: 0 });
    expect(mockDispatchReview).not.toHaveBeenCalled();
    expect(mockUpdateCheckRun).not.toHaveBeenCalled();
    expect(storedReview?.head_sha).toBe('merge-head-sha');
    // The guarded cancellation did not match, so the claim went back to pending
    // for the next run to check the row's new head.
    expect(storedReview?.status).toBe('pending');
    expect(storedReview?.dispatch_reservation_id).toBeNull();
  });

  it('dispatches a late pending review when the pull request check cannot answer', async () => {
    const oldTimestamp = minutesAgo(90);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockGetIntegrationById.mockResolvedValue({
      id: userIntegrationId,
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
    mockFetchPullRequestByNumber.mockRejectedValue(new Error('provider unavailable'));

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: oldTimestamp,
          updatedAt: minutesAgo(5),
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected a pending review to be inserted');
    }

    const result = await tryDispatchPendingReviews(
      {
        type: 'user',
        id: testUser.id,
        userId: testUser.id,
      },
      { pendingCreatedAtWindow: cronPendingCodeReviewCreatedAtWindowSql() }
    );

    expect(result).toEqual({ dispatched: 1, notDispatched: 0, activeCount: 1 });
    expect(mockDispatchReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: review.id })
    );
    expect(lateReviewUnknownEvents()).toEqual([
      {
        event: 'code_review.late_review_head_unknown',
        reviewId: review.id,
        platform: 'github',
      },
    ]);
    expect(await getStoredReview(review.id)).toEqual(expect.objectContaining({ status: 'queued' }));
  });

  it('recovers stale queued reviews regardless of age without a provider head check', async () => {
    const oldQueuedCreatedAt = minutesAgo(180);
    const staleQueuedUpdatedAt = minutesAgo(10);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockGetIntegrationById.mockResolvedValue({
      id: userIntegrationId,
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
    // A stale queued row may already have reached the worker after a dispatch
    // timeout. Recovery re-dispatches that attempt and must not cancel it.
    mockFetchPullRequestByNumber.mockResolvedValue({ state: 'merged', headSha: 'other-head-sha' });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'queued',
          createdAt: oldQueuedCreatedAt,
          updatedAt: staleQueuedUpdatedAt,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected stale queued review to be inserted');
    }

    const result = await tryDispatchPendingReviews(
      {
        type: 'user',
        id: testUser.id,
        userId: testUser.id,
      },
      { pendingCreatedAtWindow: cronPendingCodeReviewCreatedAtWindowSql() }
    );

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(result).toEqual({ dispatched: 1, notDispatched: 0, activeCount: 1 });
    expect(storedReview?.status).toBe('queued');
    expect(mockFetchPullRequestByNumber).not.toHaveBeenCalled();
    expect(mockUpdateCheckRun).not.toHaveBeenCalled();
    expect(mockPrepareReviewPayload).toHaveBeenCalledWith({
      reviewId: review.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { id: 'test-agent-config', config: {}, is_enabled: true, runtime_state: {} },
      platform: 'github',
    });
  });

  it('does not overwrite a review that becomes terminal after reservation', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected pending review to be inserted');
    }

    mockPrepareReviewPayload.mockImplementationOnce(async () => {
      await db
        .update(cloud_agent_code_reviews)
        .set({
          status: 'completed',
          completed_at: new Date().toISOString(),
        })
        .where(eq(cloud_agent_code_reviews.id, review.id));
      throw new Error('payload preparation failed after parent completion');
    });

    await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });
    expect(storedReview?.status).toBe('completed');
    expect(storedReview?.error_message).toBeNull();
  });

  it('dispatches pending one-slot work after stale running work stops consuming capacity', async () => {
    const pendingTimestamp = minutesAgo(1);
    const staleRunningTimestamp = minutesAgo(91);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);

    const [staleRunningReview, pendingReview] = await db
      .insert(cloud_agent_code_reviews)
      .values([
        reviewValues({
          owner,
          status: 'running',
          createdAt: staleRunningTimestamp,
          updatedAt: staleRunningTimestamp,
          startedAt: staleRunningTimestamp,
        }),
        reviewValues({
          owner,
          status: 'pending',
          createdAt: pendingTimestamp,
          updatedAt: pendingTimestamp,
        }),
      ])
      .returning({ id: cloud_agent_code_reviews.id });

    if (!staleRunningReview || !pendingReview) {
      throw new Error('Expected stale running and pending reviews to be inserted');
    }

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedStaleRunningReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, staleRunningReview.id),
    });
    const storedPendingReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, pendingReview.id),
    });

    expect(result).toEqual({ dispatched: 1, notDispatched: 0, activeCount: 1 });
    expect(storedStaleRunningReview?.status).toBe('running');
    expect(storedPendingReview?.status).toBe('queued');
  });

  it('does not count stale running reviews against owner capacity', async () => {
    const recentTimestamp = minutesAgo(1);
    const staleRunningTimestamp = minutesAgo(91);
    const owner = { type: 'org', id: testOrganizationId } satisfies ReviewOwner;

    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner,
        status: 'running',
        createdAt: recentTimestamp,
        updatedAt: recentTimestamp,
        startedAt: recentTimestamp,
      }),
      ...Array.from({ length: 49 }, () =>
        reviewValues({
          owner,
          status: 'queued',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      ),
      reviewValues({
        owner,
        status: 'running',
        createdAt: staleRunningTimestamp,
        updatedAt: staleRunningTimestamp,
        startedAt: staleRunningTimestamp,
      }),
    ]);

    const result = await tryDispatchPendingReviews({
      type: 'org',
      id: testOrganizationId,
      userId: testUser.id,
    });

    expect(result).toEqual({
      dispatched: 0,
      notDispatched: 0,
      activeCount: 50,
    });
    expect(mockDispatchReview).not.toHaveBeenCalled();
  });

  it('does not claim a review that was cancelled as superseded before dispatch', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;

    await db.insert(cloud_agent_code_reviews).values({
      ...reviewValues({
        owner,
        status: 'pending',
        createdAt: recentTimestamp,
        updatedAt: recentTimestamp,
      }),
      pr_number: 99,
      head_sha: 'sha-old',
    });

    await cancelSupersededReviewsForPR(userReviewScope(99), 'sha-new');

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    expect(result).toEqual({
      dispatched: 0,
      notDispatched: 0,
      activeCount: 0,
    });
    expect(mockDispatchReview).not.toHaveBeenCalled();

    const [review] = await db
      .select({
        status: cloud_agent_code_reviews.status,
        terminalReason: cloud_agent_code_reviews.terminal_reason,
      })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.pr_number, 99))
      .limit(1);

    expect(review?.status).toBe('cancelled');
    expect(review?.terminalReason).toBe('superseded');
  });

  it('does not dispatch a review that is superseded after claim', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        ...reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        }),
        pr_number: 100,
        head_sha: 'sha-race-old',
      })
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected review to be inserted');
    }

    // Supersede the review while the dispatcher holds the claim and is inside
    // payload preparation. The cancellation is awaited before preparation
    // resolves: the dispatcher's post-preparation reservation check then
    // observes it deterministically. A detached call races that check, so the
    // test only passed when the cancellation commit happened to land first.
    mockPrepareReviewPayload.mockImplementationOnce(async (params: { reviewId: string }) => {
      await cancelSupersededReviewsForPR(userReviewScope(100), 'sha-race-new');
      return { reviewId: params.reviewId, sessionInput: { prompt: 'Review this change.' } };
    });

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(result).toEqual({
      dispatched: 0,
      notDispatched: 1,
      activeCount: 0,
    });
    expect(mockDispatchReview).not.toHaveBeenCalled();
    expect(storedReview?.status).toBe('cancelled');
    expect(storedReview?.terminal_reason).toBe('superseded');
  });
  it('does not count stale queued reviews against owner capacity', async () => {
    const recentTimestamp = minutesAgo(1);
    const staleQueuedTimestamp = minutesAgo(6);
    const owner = { type: 'org', id: testOrganizationId } satisfies ReviewOwner;

    await db.insert(cloud_agent_code_reviews).values([
      ...Array.from({ length: 50 }, () =>
        reviewValues({
          owner,
          status: 'running',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
          startedAt: recentTimestamp,
        })
      ),
      reviewValues({
        owner,
        status: 'queued',
        createdAt: staleQueuedTimestamp,
        updatedAt: staleQueuedTimestamp,
      }),
    ]);

    const result = await tryDispatchPendingReviews({
      type: 'org',
      id: testOrganizationId,
      userId: testUser.id,
    });

    expect(result).toEqual({
      dispatched: 0,
      notDispatched: 0,
      activeCount: 50,
    });
    expect(mockDispatchReview).not.toHaveBeenCalled();
  });

  it('prioritizes fresh pending reviews over older stale queued recovery reviews', async () => {
    const staleQueuedCreatedAt = minutesAgo(30);
    const staleQueuedUpdatedAt = minutesAgo(6);
    const pendingCreatedAt = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);

    const insertedReviews = await db
      .insert(cloud_agent_code_reviews)
      .values([
        reviewValues({
          owner,
          status: 'queued',
          createdAt: staleQueuedCreatedAt,
          updatedAt: staleQueuedUpdatedAt,
        }),
        reviewValues({
          owner,
          status: 'pending',
          createdAt: pendingCreatedAt,
          updatedAt: pendingCreatedAt,
        }),
      ])
      .returning({ id: cloud_agent_code_reviews.id });
    const staleQueuedReview = insertedReviews[0];
    const pendingReview = insertedReviews[1];

    if (!staleQueuedReview || !pendingReview) {
      throw new Error('Expected stale queued and pending reviews to be inserted');
    }

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    expect(result).toEqual({
      dispatched: 1,
      notDispatched: 0,
      activeCount: 1,
    });
    expect(mockDispatchReview).toHaveBeenCalledTimes(1);
    expect(mockPrepareReviewPayload).toHaveBeenCalledWith({
      reviewId: pendingReview.id,
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      agentConfig: { id: 'test-agent-config', config: {}, is_enabled: true, runtime_state: {} },
      platform: 'github',
    });
    expect(mockPrepareReviewPayload).not.toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: staleQueuedReview.id })
    );
  });

  it('keeps a dispatch timeout claimed when the Worker status probe finds queued DO state', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockDispatchReview.mockRejectedValue(workerTimeout());
    mockGetReviewStatus.mockResolvedValue({ reviewId: 'unused', status: 'queued' });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected review to be inserted');
    }

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(result).toEqual({
      dispatched: 1,
      notDispatched: 0,
      activeCount: 1,
    });
    const [attempt] = await db
      .select({ id: cloud_agent_code_review_attempts.id })
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, review.id))
      .limit(1);
    expect(mockGetReviewStatus).toHaveBeenCalledWith(review.id, attempt?.id);
    expect(storedReview?.status).toBe('queued');

    // The worker accepted the review, so the timeout was recovered: it is
    // countable in the log pipeline and is not a Sentry error.
    expect(captureException).not.toHaveBeenCalled();
    expect(dispatchProbeEvents()).toEqual([
      expect.objectContaining({
        event: 'code_review.dispatch_ambiguous_failure',
        reviewId: review.id,
        platform: 'github',
        manual: false,
        dispatchFailure: 'timeout',
        probeOutcome: 'queued',
      }),
    ]);
    // The probe found the Worker holding the review, so the shared fulfilled
    // branch records the success once, with no failure outcome.
    expect(dispatchOutcomeEvents()).toEqual([
      {
        event: 'code_review.dispatch_outcome',
        outcome: 'dispatched',
        platform: 'github',
        reviewId: review.id,
      },
    ]);
  });

  it('releases a dispatch timeout claim when the Worker status probe finds no DO state', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockDispatchReview.mockRejectedValue(workerTimeout());
    mockGetReviewStatus.mockResolvedValue(null);

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected review to be inserted');
    }

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(result).toEqual({
      dispatched: 0,
      notDispatched: 1,
      activeCount: 0,
    });
    const [attempt] = await db
      .select({ id: cloud_agent_code_review_attempts.id })
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, review.id))
      .limit(1);
    expect(mockGetReviewStatus).toHaveBeenCalledWith(review.id, attempt?.id);
    expect(storedReview?.status).toBe('pending');

    // The worker held no state, so the claim was released for another attempt:
    // recovered, countable, and not a Sentry error.
    expect(captureException).not.toHaveBeenCalled();
    expect(dispatchProbeEvents()).toEqual([
      expect.objectContaining({
        event: 'code_review.dispatch_ambiguous_failure',
        reviewId: review.id,
        platform: 'github',
        manual: false,
        dispatchFailure: 'timeout',
        probeOutcome: 'released',
      }),
    ]);
    // No Worker state and a released claim are not proof of a dispatch
    // success or failure, so no definitive outcome is recorded.
    expect(dispatchOutcomeEvents()).toEqual([]);
  });

  it('records a changed claim when the no-state probe races a supersede', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockDispatchReview.mockRejectedValue(workerTimeout());

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected review to be inserted');
    }

    // A new push supersedes the review while the status probe runs. A
    // supersede keeps the dispatch reservation, so the guarded release below
    // matches no row.
    mockGetReviewStatus.mockImplementation(async () => {
      await db
        .update(cloud_agent_code_reviews)
        .set({ status: 'cancelled', terminal_reason: 'superseded' })
        .where(eq(cloud_agent_code_reviews.id, review.id));
      return null;
    });

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedReview = await getStoredReview(review.id);

    expect(result).toEqual({
      dispatched: 0,
      notDispatched: 1,
      activeCount: 0,
    });
    expect(storedReview).toEqual(
      expect.objectContaining({
        status: 'cancelled',
        terminalReason: 'superseded',
      })
    );
    // The claim was no longer current, so nothing was released. The timeout
    // stays out of Sentry and the event records the changed claim.
    expect(captureException).not.toHaveBeenCalled();
    expect(dispatchProbeEvents()).toEqual([
      expect.objectContaining({
        event: 'code_review.dispatch_ambiguous_failure',
        reviewId: review.id,
        platform: 'github',
        manual: false,
        dispatchFailure: 'timeout',
        probeOutcome: 'claim_changed',
      }),
    ]);
    // A claim that changed underneath the probe proves neither acceptance nor
    // failure of this dispatch.
    expect(dispatchOutcomeEvents()).toEqual([]);
  });

  it('keeps a dispatch timeout claim when the Worker status probe also fails', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockDispatchReview.mockRejectedValue(workerTimeout());
    mockGetReviewStatus.mockRejectedValue(new Error('status probe timeout'));

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected review to be inserted');
    }

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });

    expect(result).toEqual({
      dispatched: 0,
      notDispatched: 1,
      activeCount: 0,
    });
    const [attempt] = await db
      .select({ id: cloud_agent_code_review_attempts.id })
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, review.id))
      .limit(1);
    expect(mockGetReviewStatus).toHaveBeenCalledWith(review.id, attempt?.id);
    expect(storedReview?.status).toBe('queued');

    // The probe could not answer, so the timeout was not recovered: it stays a
    // Sentry error and the log line records the unrecovered outcome.
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Request timeout after 10000ms' }),
      expect.objectContaining({
        tags: { operation: 'dispatch-review-worker-call' },
        extra: expect.objectContaining({
          reviewId: review.id,
          probeOutcome: 'unrecovered',
          statusProbeError: 'status probe timeout',
        }),
      })
    );
    expect(dispatchProbeEvents()).toEqual([
      expect.objectContaining({
        event: 'code_review.dispatch_ambiguous_failure',
        reviewId: review.id,
        platform: 'github',
        manual: false,
        dispatchFailure: 'timeout',
        probeOutcome: 'unrecovered',
      }),
    ]);
    // The probe could not answer, so the dispatch outcome stays undecided.
    expect(dispatchOutcomeEvents()).toEqual([]);
  });

  it.each([
    ['attempt write', 'cloud_agent_code_review_attempts'],
    ['parent review write', 'cloud_agent_code_reviews'],
  ])(
    'reports one safe reconcile failure when the %s fails',
    async (_name: string, tableName: string) => {
      const recentTimestamp = minutesAgo(1);
      const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
      await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
      mockDispatchReview.mockRejectedValue(workerTimeout());

      const [review] = await db
        .insert(cloud_agent_code_reviews)
        .values(
          reviewValues({
            owner,
            status: 'pending',
            createdAt: recentTimestamp,
            updatedAt: recentTimestamp,
          })
        )
        .returning({ id: cloud_agent_code_reviews.id });

      if (!review) {
        throw new Error('Expected review to be inserted');
      }

      // The Worker answers with a terminal status, then a trigger makes the
      // real write fail. Drizzle puts the query and its bound values in the
      // error message; the synthetic markers prove neither the log line nor the
      // error-tracker extras copy them.
      const table = sql.identifier(tableName);
      mockGetReviewStatus.mockImplementation(async () => {
        await db.execute(sql`DROP TRIGGER IF EXISTS t126_reject_reconcile_write ON ${table}`);
        await db.execute(sql`
          CREATE OR REPLACE FUNCTION t126_reject_reconcile_write() RETURNS trigger AS $$
          BEGIN
            RAISE EXCEPTION 'reconcile write rejected by test trigger';
          END;
          $$ LANGUAGE plpgsql
        `);
        await db.execute(sql`
          CREATE TRIGGER t126_reject_reconcile_write
          BEFORE UPDATE ON ${table}
          FOR EACH ROW EXECUTE FUNCTION t126_reject_reconcile_write()
        `);
        return {
          reviewId: review.id,
          status: 'completed',
          sessionId: 'session-marker',
          errorMessage: 'error-marker',
        };
      });

      let result: Awaited<ReturnType<typeof tryDispatchPendingReviews>>;
      try {
        result = await tryDispatchPendingReviews({
          type: 'user',
          id: testUser.id,
          userId: testUser.id,
        });
      } finally {
        await db.execute(sql`DROP TRIGGER IF EXISTS t126_reject_reconcile_write ON ${table}`);
        await db.execute(sql`DROP FUNCTION IF EXISTS t126_reject_reconcile_write()`);
      }

      const storedReview = await getStoredReview(review.id);

      expect(result).toEqual({
        dispatched: 0,
        notDispatched: 1,
        activeCount: 0,
      });
      // The Worker answered the probe. The real helper reports the database
      // error once, under its own operation, and the dispatch timeout is not
      // reported.
      expect(captureException).toHaveBeenCalledTimes(1);
      const [capturedError, capturedOptions] = jest.mocked(captureException).mock.calls[0] ?? [];
      expect((capturedError as Error).message).not.toBe('Request timeout after 10000ms');
      expect((capturedError as Error & { cause?: { message?: string } }).cause?.message).toContain(
        'reconcile write rejected by test trigger'
      );
      expect(capturedOptions).toMatchObject({
        tags: { operation: 'dispatch-review-probe-reconcile' },
      });
      const sentryExtras = JSON.stringify(
        (capturedOptions as { extra?: unknown } | undefined)?.extra
      );
      expect(sentryExtras).not.toContain('session-marker');
      expect(sentryExtras).not.toContain('error-marker');
      expect(sentryExtras).not.toContain('reconcile write rejected by test trigger');

      expect(dispatchProbeEvents()).toEqual([]);
      // The probe answer never landed in the database, so the dispatch outcome
      // is not definitive.
      expect(dispatchOutcomeEvents()).toEqual([]);
      const reconcileEvents = reconcileFailureEvents();
      expect(reconcileEvents).toHaveLength(1);
      expect(reconcileEvents[0]).toMatchObject({
        event: 'code_review.dispatch_probe_reconcile_failed',
        reviewId: review.id,
        platform: 'github',
        probeObservation: 'completed',
        dispatchFailure: 'timeout',
        errorName: expect.any(String),
      });
      const logLine = JSON.stringify(reconcileEvents[0]);
      expect(logLine).not.toContain('session-marker');
      expect(logLine).not.toContain('error-marker');
      expect(logLine).not.toContain('reconcile write rejected by test trigger');
      expect(logLine).not.toContain('params:');
      // The failed write leaves the claim in place for stale-queued recovery.
      expect(storedReview).toEqual(
        expect.objectContaining({
          status: 'queued',
          dispatchReservationId: expect.any(String),
        })
      );
    }
  );

  it('fails a manual review when the worker refuses both the dispatch and the status probe', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockDispatchReview.mockRejectedValue(workerConnectionRefused());
    mockGetReviewStatus.mockRejectedValue(workerConnectionRefused());

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
          manualConfig: manualReviewConfig(),
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected review to be inserted');
    }

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedReview = await getStoredReview(review.id);

    expect(result).toEqual({
      dispatched: 0,
      notDispatched: 1,
      activeCount: 0,
    });
    // The connection was refused twice, so the worker never accepted the
    // review. The waiting user must see a retryable failure, not an eternal
    // "Queued" with the transcript sheet stuck on "Waiting". upstream_error
    // is the machine-readable cause (the review worker is the upstream service).
    expect(storedReview).toEqual(
      expect.objectContaining({
        status: 'failed',
        dispatchReservationId: null,
        terminalReason: 'upstream_error',
      })
    );
    expect(storedReview?.errorMessage).toContain('could not reach the code review service');

    // A refusal proves the worker never accepted the review, so the dispatch
    // failure is not recovered and still reaches Sentry.
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'fetch failed' }),
      expect.objectContaining({
        tags: { operation: 'dispatch-review-worker-call' },
        extra: expect.objectContaining({ reviewId: review.id }),
      })
    );
    expect(dispatchProbeEvents()).toEqual([
      expect.objectContaining({
        manual: true,
        dispatchFailure: 'connection_refused',
        probeOutcome: 'unrecovered',
      }),
    ]);
    expect(dispatchOutcomeEvents()).toEqual([
      {
        event: 'code_review.dispatch_outcome',
        outcome: 'failed',
        platform: 'github',
        reviewId: review.id,
        reason: 'connection_refused',
      },
    ]);
  });

  it('records the confirmed manual dispatch failure once when the attempt write fails', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockDispatchReview.mockRejectedValue(workerConnectionRefused());
    mockGetReviewStatus.mockRejectedValue(workerConnectionRefused());
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
          manualConfig: manualReviewConfig(),
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    try {
      await db.execute(sql`
        CREATE FUNCTION test_reject_attempt_failure() RETURNS trigger AS $$
        BEGIN
          RAISE EXCEPTION 'attempt write rejected by test trigger';
        END;
        $$ LANGUAGE plpgsql
      `);
      await db.execute(sql`
        CREATE TRIGGER test_reject_attempt_failure
        BEFORE UPDATE ON cloud_agent_code_review_attempts
        FOR EACH ROW WHEN (NEW.status = 'failed')
        EXECUTE FUNCTION test_reject_attempt_failure()
      `);
      await tryDispatchPendingReviews({ ...owner, userId: testUser.id });
    } finally {
      await db.execute(sql`
        DROP TRIGGER IF EXISTS test_reject_attempt_failure ON cloud_agent_code_review_attempts
      `);
      await db.execute(sql`DROP FUNCTION IF EXISTS test_reject_attempt_failure()`);
    }

    expect(await getStoredReview(review.id)).toMatchObject({
      status: 'queued',
      dispatchReservationId: expect.any(String),
    });
    const [attempt] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, review.id));
    expect(attempt).toEqual(
      expect.objectContaining({
        status: 'queued',
        error_message: null,
        terminal_reason: null,
        completed_at: null,
      })
    );
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: expect.objectContaining({ message: 'attempt write rejected by test trigger' }),
      }),
      expect.objectContaining({ tags: { operation: 'dispatch-pending-review' } })
    );
    expect(dispatchOutcomeEvents()).toEqual([
      {
        event: 'code_review.dispatch_outcome',
        outcome: 'failed',
        platform: 'github',
        reviewId: review.id,
        reason: 'connection_refused',
      },
    ]);
  });

  it('keeps a webhook review queued when the worker refuses both the dispatch and the status probe', async () => {
    const recentTimestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockDispatchReview.mockRejectedValue(workerConnectionRefused());
    mockGetReviewStatus.mockRejectedValue(workerConnectionRefused());

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: recentTimestamp,
          updatedAt: recentTimestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (!review) {
      throw new Error('Expected review to be inserted');
    }

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedReview = await getStoredReview(review.id);

    expect(result).toEqual({
      dispatched: 0,
      notDispatched: 1,
      activeCount: 0,
    });
    // Webhook reviews have no user waiting on the screen; the stale-queued
    // recovery cron re-dispatches them once the worker is back.
    expect(storedReview).toEqual(
      expect.objectContaining({
        status: 'queued',
        dispatchReservationId: expect.any(String),
      })
    );
    expect(dispatchOutcomeEvents()).toEqual([]);
  });

  it('sends the current attempt id to the worker dispatch payload', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const [attempt] = await db
      .select({ id: cloud_agent_code_review_attempts.id })
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, review.id))
      .limit(1);

    expect(mockDispatchReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: review.id, attemptId: attempt?.id })
    );
  });

  it('snapshots analytics enrollment and appends the protocol only when enabled', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'org', id: testOrganizationId } satisfies ReviewOwner;
    await setTestOrganizationBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockGetAgentConfigForOwner.mockResolvedValue({
      id: 'test-agent-config',
      config: { review_analytics_enabled: true },
      is_enabled: true,
      runtime_state: {},
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await tryDispatchPendingReviews({
      type: 'org',
      id: testOrganizationId,
      userId: testUser.id,
    });

    const [attempt] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, review.id));
    const dispatchedPayload = mockDispatchReview.mock.calls[0]?.[0];

    expect(attempt?.analytics_enabled_at_dispatch).toBe(true);
    expect(dispatchedPayload.sessionInput.prompt).toContain('kilo-review-analytics:v1');
    expect(dispatchedPayload.sessionInput.prompt.match(/kilo-review-analytics:v1/g)).toHaveLength(
      1
    );
  });

  it('forces analytics off for Bitbucket even when its stored config enables collection', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'org', id: testOrganizationId } satisfies ReviewOwner;
    await setTestOrganizationBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockGetAgentConfigForOwner.mockResolvedValue({
      id: 'test-bitbucket-agent-config',
      config: { review_analytics_enabled: true },
      is_enabled: true,
      runtime_state: {},
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          platform: 'bitbucket',
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await tryDispatchPendingReviews({
      type: 'org',
      id: testOrganizationId,
      userId: testUser.id,
    });

    const [attempt] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, review.id));
    const dispatchedPayload = mockDispatchReview.mock.calls[0]?.[0];

    expect(attempt?.analytics_enabled_at_dispatch).toBe(false);
    expect(dispatchedPayload.sessionInput.prompt).toBe('Review this change.');
  });

  it('ignores enabled analytics config for personal reviews', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockGetAgentConfigForOwner.mockResolvedValue({
      id: 'test-agent-config',
      config: { review_analytics_enabled: true },
      is_enabled: true,
      runtime_state: {},
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const [attempt] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, review.id));
    const dispatchedPayload = mockDispatchReview.mock.calls[0]?.[0];

    expect(attempt?.analytics_enabled_at_dispatch).toBe(false);
    expect(dispatchedPayload.sessionInput.prompt).toBe('Review this change.');
  });

  it('ignores a legacy enabled analytics snapshot for personal reviews', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });
    await db.insert(cloud_agent_code_review_attempts).values({
      code_review_id: review.id,
      attempt_number: 1,
      status: 'pending',
      analytics_enabled_at_dispatch: true,
    });

    await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const dispatchedPayload = mockDispatchReview.mock.calls[0]?.[0];
    expect(dispatchedPayload.sessionInput.prompt).toBe('Review this change.');
  });

  it('keeps an existing organization analytics snapshot after collection is disabled', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'org', id: testOrganizationId } satisfies ReviewOwner;
    await setTestOrganizationBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });
    await db.insert(cloud_agent_code_review_attempts).values({
      code_review_id: review.id,
      attempt_number: 1,
      status: 'pending',
      analytics_enabled_at_dispatch: true,
    });

    await tryDispatchPendingReviews({
      type: 'org',
      id: testOrganizationId,
      userId: testUser.id,
    });

    const dispatchedPayload = mockDispatchReview.mock.calls[0]?.[0];
    expect(dispatchedPayload.sessionInput.prompt).toContain('kilo-review-analytics:v1');
  });

  it('mirrors terminal worker dispatch responses', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockDispatchReview.mockRejectedValue(
      new Error("Dispatch returned terminal status 'failed' for review terminal-review")
    );
    mockGetReviewStatus.mockResolvedValue({ reviewId: 'unused', status: 'failed' });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    const storedReview = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, review.id),
    });
    const storedAttempt = await db.query.cloud_agent_code_review_attempts.findFirst({
      where: eq(cloud_agent_code_review_attempts.code_review_id, review.id),
    });

    expect(result).toEqual({
      dispatched: 1,
      notDispatched: 0,
      activeCount: 1,
    });
    expect(storedReview?.status).toBe('failed');
    expect(storedAttempt?.status).toBe('failed');
    // The Worker answered the probe, so the dispatch itself is counted once even
    // though the review immediately reached a terminal failure.
    expect(dispatchOutcomeEvents()).toEqual([
      {
        event: 'code_review.dispatch_outcome',
        outcome: 'dispatched',
        platform: 'github',
        reviewId: review.id,
      },
    ]);
  });

  it('dispatches a funded review on a paid model without the balance skip', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    expect(result).toEqual({ dispatched: 1, notDispatched: 0, activeCount: 1 });
    expect(mockDispatchReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: review.id, skipBalanceCheck: false })
    );
    expect(dispatchOutcomeEvents()).toEqual([
      {
        event: 'code_review.dispatch_outcome',
        outcome: 'dispatched',
        platform: 'github',
        reviewId: review.id,
      },
    ]);
    expect(await getStoredReview(review.id)).toEqual(expect.objectContaining({ status: 'queued' }));
  });

  it('refuses a paid review without credits and records a billing failure', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(0);
    mockGetIntegrationById.mockResolvedValue({
      id: userIntegrationId,
      platform: 'github',
      owned_by_user_id: testUser.id,
      owned_by_organization_id: null,
      platform_installation_id: 'inst-1',
      github_app_type: 'standard',
      integration_status: 'active',
      suspended_at: null,
      auth_invalid_at: null,
      github_disconnected_at: null,
      github_connection_role: 'workflow',
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
          checkRunId: 42,
        })
      )
      .returning({
        id: cloud_agent_code_reviews.id,
        prNumber: cloud_agent_code_reviews.pr_number,
      });

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    expect(result).toEqual({ dispatched: 0, notDispatched: 1, activeCount: 0 });
    expect(mockPrepareReviewPayload).not.toHaveBeenCalled();
    expect(mockDispatchReview).not.toHaveBeenCalled();
    expect(dispatchOutcomeEvents()).toEqual([
      {
        event: 'code_review.dispatch_outcome',
        outcome: 'refused',
        platform: 'github',
        reviewId: review.id,
        reason: 'insufficient_credits',
      },
    ]);
    expect(await getStoredReview(review.id)).toEqual(
      expect.objectContaining({
        status: 'failed',
        terminalReason: 'billing',
        errorMessage: expect.stringContaining('insufficient credits'),
        dispatchReservationId: null,
      })
    );

    const [attempt] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, review.id));
    expect(attempt).toEqual(
      expect.objectContaining({
        attempt_number: 1,
        status: 'failed',
        terminal_reason: 'billing',
      })
    );

    const [repoOwner, repoName] = REPO.split('/');
    expect(mockUpdateCheckRun).toHaveBeenCalledWith(
      'inst-1',
      repoOwner,
      repoName,
      42,
      expect.objectContaining({ conclusion: 'action_required' }),
      'standard',
      userIntegrationId,
      'workflow'
    );
    expect(mockCreatePRComment).toHaveBeenCalledWith(
      'inst-1',
      repoOwner,
      repoName,
      review.prNumber,
      expect.stringContaining('out of credits'),
      'standard',
      userIntegrationId,
      'workflow'
    );
  });

  it('releases a billing-refused review claim when its attempt write is rejected', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(0);
    mockGetIntegrationById.mockResolvedValue({
      id: userIntegrationId,
      platform: 'github',
      owned_by_user_id: testUser.id,
      owned_by_organization_id: null,
      platform_installation_id: 'inst-1',
      github_app_type: 'standard',
      integration_status: 'active',
      suspended_at: null,
      auth_invalid_at: null,
      github_disconnected_at: null,
      github_connection_role: 'workflow',
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
          checkRunId: 44,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });
    if (!review) {
      throw new Error('Expected review to be inserted');
    }
    const [attempt] = await db
      .insert(cloud_agent_code_review_attempts)
      .values({
        code_review_id: review.id,
        attempt_number: 1,
        status: 'queued',
      })
      .returning({ id: cloud_agent_code_review_attempts.id });

    try {
      await db.execute(sql`
        CREATE FUNCTION test_reject_billing_attempt_failure() RETURNS trigger AS $$
        BEGIN
          RAISE EXCEPTION 'billing attempt write rejected by test trigger';
        END;
        $$ LANGUAGE plpgsql
      `);
      await db.execute(sql`
        CREATE TRIGGER test_reject_billing_attempt_failure
        BEFORE UPDATE ON cloud_agent_code_review_attempts
        FOR EACH ROW WHEN (NEW.status = 'failed')
        EXECUTE FUNCTION test_reject_billing_attempt_failure()
      `);
      const result = await tryDispatchPendingReviews({
        type: 'user',
        id: testUser.id,
        userId: testUser.id,
      });
      expect(result).toEqual({ dispatched: 0, notDispatched: 1, activeCount: 0 });
    } finally {
      await db.execute(sql`
        DROP TRIGGER IF EXISTS test_reject_billing_attempt_failure
        ON cloud_agent_code_review_attempts
      `);
      await db.execute(sql`DROP FUNCTION IF EXISTS test_reject_billing_attempt_failure()`);
    }

    expect(await getStoredReview(review.id)).toEqual(
      expect.objectContaining({
        status: 'pending',
        dispatchReservationId: null,
        terminalReason: null,
      })
    );
    const storedAttempt = await db.query.cloud_agent_code_review_attempts.findFirst({
      where: eq(cloud_agent_code_review_attempts.id, attempt?.id ?? ''),
    });
    expect(storedAttempt).toEqual(
      expect.objectContaining({
        status: 'queued',
        error_message: null,
        terminal_reason: null,
        completed_at: null,
      })
    );
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: expect.objectContaining({
          message: 'billing attempt write rejected by test trigger',
        }),
      }),
      expect.objectContaining({ tags: { operation: 'dispatch-review-insufficient-credits' } })
    );
  });

  it('refuses a funded organization review whose Claude billing link needs a reconnect', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'org', id: testOrganizationId } satisfies ReviewOwner;
    // A funded organization proves the reconnect requirement decides the review,
    // not the balance. The review explicitly uses a Claude model so the default
    // model choice cannot bypass the Claude billing check.
    await setTestOrganizationBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    mockGetAgentConfigForOwner.mockResolvedValue({
      id: 'test-claude-reconnect-config',
      config: { model_slug: 'anthropic/claude-sonnet-4.6' },
      is_enabled: true,
      runtime_state: {},
    });
    mockGetIntegrationById.mockResolvedValue({
      id: organizationIntegrationId,
      platform: 'github',
      owned_by_user_id: null,
      owned_by_organization_id: testOrganizationId,
      platform_installation_id: 'inst-org-1',
      github_app_type: 'standard',
      integration_status: 'active',
      suspended_at: null,
      auth_invalid_at: null,
      github_disconnected_at: null,
      github_connection_role: 'workflow',
    });

    const connector = await insertTestUser();
    await db.insert(claude_billing_connections).values({
      kilo_user_id: null,
      organization_id: testOrganizationId,
      user_profile_id: `uprof_${crypto.randomUUID()}`,
      status: 'connected',
      connection_id: `ocon_${crypto.randomUUID()}`,
      connected_at: new Date().toISOString(),
      created_by: connector.id,
    });
    await db
      .update(kilocode_users)
      .set({
        google_user_email: `deleted+${connector.id}@deleted.invalid`,
        blocked_reason: `soft-deleted at ${new Date().toISOString()}`,
      })
      .where(eq(kilocode_users.id, connector.id));

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
          checkRunId: 43,
        })
      )
      .returning({
        id: cloud_agent_code_reviews.id,
        prNumber: cloud_agent_code_reviews.pr_number,
      });

    const result = await tryDispatchPendingReviews({
      type: 'org',
      id: testOrganizationId,
      userId: testUser.id,
    });

    expect(result).toEqual({ dispatched: 0, notDispatched: 1, activeCount: 0 });
    expect(mockPrepareReviewPayload).not.toHaveBeenCalled();
    expect(mockDispatchReview).not.toHaveBeenCalled();
    expect(dispatchOutcomeEvents()).toEqual([
      {
        event: 'code_review.dispatch_outcome',
        outcome: 'refused',
        platform: 'github',
        reviewId: review.id,
        reason: 'reconnect_required',
      },
    ]);
    expect(await getStoredReview(review.id)).toEqual(
      expect.objectContaining({
        status: 'failed',
        terminalReason: 'billing',
        errorMessage: expect.stringContaining('no longer available'),
        dispatchReservationId: null,
      })
    );

    const [attempt] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, review.id));
    expect(attempt?.error_message).toContain('no longer available');

    const [repoOwner, repoName] = REPO.split('/');
    expect(mockUpdateCheckRun).toHaveBeenCalledWith(
      'inst-org-1',
      repoOwner,
      repoName,
      43,
      expect.objectContaining({
        conclusion: 'action_required',
        output: expect.objectContaining({ title: 'Link Claude billing again to run this review' }),
      }),
      'standard',
      organizationIntegrationId,
      'workflow'
    );
    // The credits notice names credits, which do not fix a reconnect.
    expect(mockCreatePRComment).not.toHaveBeenCalled();

    await db
      .delete(claude_billing_connections)
      .where(eq(claude_billing_connections.organization_id, testOrganizationId));
  });

  it('finds the reconnect requirement behind a paid review model in a council', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'org', id: testOrganizationId } satisfies ReviewOwner;
    await setTestOrganizationBalance(DEFAULT_TIER_BALANCE_MICRODOLLARS);
    // The review model comes first and cannot bill without credits; the Claude
    // specialist carries the reconnect requirement that decides the review.
    mockGetAgentConfigForOwner.mockResolvedValue({
      id: 'test-council-reconnect-config',
      config: {
        model_slug: 'openai/gpt-5',
        council: {
          enabled: true,
          aggregation_strategy: 'advisory',
          specialists: [
            {
              id: 'security-review',
              role: 'security',
              name: 'Security',
              enabled: true,
              required: false,
              lens: 'Security issues',
              model_slug: 'openai/gpt-5',
            },
            {
              id: 'performance-review',
              role: 'performance',
              name: 'Performance',
              enabled: true,
              required: false,
              lens: 'Performance issues',
              model_slug: 'anthropic/claude-sonnet-4.6',
            },
          ],
        },
      },
      is_enabled: true,
      runtime_state: {},
    });

    const connector = await insertTestUser();
    await db.insert(claude_billing_connections).values({
      kilo_user_id: null,
      organization_id: testOrganizationId,
      user_profile_id: `uprof_${crypto.randomUUID()}`,
      status: 'connected',
      connection_id: `ocon_${crypto.randomUUID()}`,
      connected_at: new Date().toISOString(),
      created_by: connector.id,
    });
    await db
      .update(kilocode_users)
      .set({
        google_user_email: `deleted+${connector.id}@deleted.invalid`,
        blocked_reason: `soft-deleted at ${new Date().toISOString()}`,
      })
      .where(eq(kilocode_users.id, connector.id));

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
          reviewType: 'council',
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const result = await tryDispatchPendingReviews({
      type: 'org',
      id: testOrganizationId,
      userId: testUser.id,
    });

    expect(result).toEqual({ dispatched: 0, notDispatched: 1, activeCount: 0 });
    expect(mockPrepareReviewPayload).not.toHaveBeenCalled();
    expect(mockDispatchReview).not.toHaveBeenCalled();
    expect(await getStoredReview(review.id)).toEqual(
      expect.objectContaining({
        status: 'failed',
        terminalReason: 'billing',
        errorMessage: expect.stringContaining('no longer available'),
      })
    );

    await db
      .delete(claude_billing_connections)
      .where(eq(claude_billing_connections.organization_id, testOrganizationId));
  });

  it('dispatches a review without credits when the model is free', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(0);
    mockGetAgentConfigForOwner.mockResolvedValue({
      id: 'test-free-model-config',
      config: { model_slug: 'kilo-auto/free' },
      is_enabled: true,
      runtime_state: {},
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    expect(result).toEqual({ dispatched: 1, notDispatched: 0, activeCount: 1 });
    expect(mockDispatchReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: review.id, skipBalanceCheck: true })
    );
  });

  it('refuses a council review when any specialist model is paid and the payer has no credits', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'user', id: testUser.id } satisfies ReviewOwner;
    await setTestUserBalance(0);
    mockGetAgentConfigForOwner.mockResolvedValue({
      id: 'test-council-config',
      config: {
        model_slug: 'kilo-auto/free',
        council: {
          enabled: true,
          aggregation_strategy: 'advisory',
          specialists: [
            {
              id: 'security-review',
              role: 'security',
              name: 'Security',
              enabled: true,
              required: false,
              lens: 'Security issues',
              model_slug: 'kilo-auto/free',
            },
            {
              id: 'performance-review',
              role: 'performance',
              name: 'Performance',
              enabled: true,
              required: false,
              lens: 'Performance issues',
              model_slug: 'anthropic/claude-sonnet-4.6',
            },
          ],
        },
      },
      is_enabled: true,
      runtime_state: {},
    });

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
          reviewType: 'council',
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const result = await tryDispatchPendingReviews({
      type: 'user',
      id: testUser.id,
      userId: testUser.id,
    });

    expect(result).toEqual({ dispatched: 0, notDispatched: 1, activeCount: 0 });
    expect(mockPrepareReviewPayload).not.toHaveBeenCalled();
    expect(mockDispatchReview).not.toHaveBeenCalled();
    expect(await getStoredReview(review.id)).toEqual(
      expect.objectContaining({ status: 'failed', terminalReason: 'billing' })
    );
  });

  it('dispatches a sponsored organization review without an organization balance', async () => {
    const timestamp = minutesAgo(1);
    const owner = { type: 'org', id: testOrganizationId } satisfies ReviewOwner;
    await setTestOrganizationBalance(0);
    await db
      .update(organizations)
      .set({ settings: { oss_sponsorship_tier: 1 } })
      .where(eq(organizations.id, testOrganizationId));

    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(
        reviewValues({
          owner,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
        })
      )
      .returning({ id: cloud_agent_code_reviews.id });

    const result = await tryDispatchPendingReviews({
      type: 'org',
      id: testOrganizationId,
      userId: testUser.id,
    });

    expect(result).toEqual({ dispatched: 1, notDispatched: 0, activeCount: 1 });
    expect(mockDispatchReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: review.id, skipBalanceCheck: true })
    );
  });
});
