import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_configs,
  cloud_agent_code_reviews,
  kilocode_users,
  operation_ledgers,
  platform_integrations,
  webhook_event_signatures,
} from '@kilocode/db/schema';
import type { ManualCodeReviewConfig } from '@kilocode/db/schema-types';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { handleGitHubWebhook } from '@/lib/integrations/platforms/github/webhook-handler';
import { createCodeReview } from '@/lib/code-reviews/db/code-reviews';
import type * as GitHubAdapter from '@/lib/integrations/platforms/github/adapter';
import type * as ReviewsDb from '@/lib/code-reviews/db/code-reviews';

const mockCreateCheckRun = jest.fn();
const mockUpdateCheckRun = jest.fn();
const mockGetPRHeadCommit = jest.fn();
const mockResolveMergeHeadContent = jest.fn();
const mockAddReactionToPR = jest.fn();
const mockFindLatestCheckRunId = jest.fn();
const mockGetCheckRunConclusion = jest.fn();
const mockCancelReview = jest.fn();
const mockFindActiveReviewsForPR = jest.fn();
const mockLogExceptInTest = jest.fn();

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/utils.server'),
  logExceptInTest: (...args: unknown[]) => mockLogExceptInTest(...args),
}));

jest.mock('@/lib/code-reviews/db/code-reviews', () => {
  const actual = jest.requireActual<typeof ReviewsDb>('@/lib/code-reviews/db/code-reviews');
  return {
    ...actual,
    // The preflight read is the only call a test may fake, to widen the race
    // window between "no active review" and the insert that follows it.
    findActiveReviewsForPR: (...args: Parameters<typeof actual.findActiveReviewsForPR>) =>
      mockFindActiveReviewsForPR(...args),
  };
});

const realFindActiveReviewsForPR = jest.requireActual<typeof ReviewsDb>(
  '@/lib/code-reviews/db/code-reviews'
).findActiveReviewsForPR;

jest.mock('@/lib/integrations/platforms/github/adapter', () => {
  const actual = jest.requireActual<typeof GitHubAdapter>(
    '@/lib/integrations/platforms/github/adapter'
  );
  return {
    ...actual,
    verifyGitHubWebhookSignature: () => 'valid',
    createCheckRun: (...args: Parameters<typeof actual.createCheckRun>) =>
      mockCreateCheckRun(...args),
    updateCheckRun: (...args: Parameters<typeof actual.updateCheckRun>) =>
      mockUpdateCheckRun(...args),
    getPRHeadCommit: (...args: Parameters<typeof actual.getPRHeadCommit>) =>
      mockGetPRHeadCommit(...args),
    resolveMergeHeadContent: (...args: Parameters<typeof actual.resolveMergeHeadContent>) =>
      mockResolveMergeHeadContent(...args),
    addReactionToPR: (...args: Parameters<typeof actual.addReactionToPR>) =>
      mockAddReactionToPR(...args),
    findLatestCheckRunId: (...args: Parameters<typeof actual.findLatestCheckRunId>) =>
      mockFindLatestCheckRunId(...args),
    getCheckRunConclusion: (...args: Parameters<typeof actual.getCheckRunConclusion>) =>
      mockGetCheckRunConclusion(...args),
  };
});

jest.mock('@/lib/code-reviews/client/code-review-worker-client', () => ({
  codeReviewWorkerClient: {
    cancelReview: (...args: unknown[]) => mockCancelReview(...args),
  },
}));

jest.mock('@/lib/code-reviews/dispatch/dispatch-pending-reviews', () => ({
  tryDispatchPendingReviews: jest.fn(async () => ({
    dispatched: 0,
    notDispatched: 0,
    activeCount: 0,
  })),
}));

// `after()` callbacks scheduled by the handler run outside a request context.
const pendingAfterCallbacks: Promise<void>[] = [];

async function flushAfter() {
  await Promise.all(pendingAfterCallbacks.splice(0));
}

jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: (fn: () => Promise<void>) => {
    pendingAfterCallbacks.push(fn());
  },
}));

// installation-handler.ts transitively imports `chat` (via @/lib/bot and
// @/lib/bot-identity), which is not resolvable in the test environment.
jest.mock('@/lib/bot', () => ({ getBot: async () => ({}) }));
jest.mock('@/lib/bot-identity', () => ({
  unlinkTeamKiloUsers: jest.fn(),
  resolveKiloUserId: jest.fn(),
  unlinkKiloUser: jest.fn(),
}));

const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
const REPO = 'acme/review-conflict';
const REPO_ID = 9001;
const INSTALLATION_ID = '445566';
const PR_NUMBER = 812;

const manualProviderConfig: ManualCodeReviewConfig = {
  agentConfig: {
    review_style: 'balanced',
    focus_areas: [],
    model_slug: 'anthropic/claude-sonnet-4.6',
  },
  instructions: null,
  outputMode: 'provider',
};

let deliverySequence = 0;

function reviewWebhookRequest(headSha: string, deliveryId?: string): NextRequest {
  deliverySequence += 1;
  const resolvedDeliveryId = deliveryId ?? `delivery-review-conflict-${deliverySequence}`;
  const payload = {
    action: 'synchronize',
    pull_request: {
      number: PR_NUMBER,
      title: 'Review conflict',
      state: 'open',
      draft: false,
      html_url: `https://github.com/${REPO}/pull/${PR_NUMBER}`,
      user: { id: 1, login: 'test-user', avatar_url: 'https://example.com/a.png', type: 'User' },
      head: { sha: headSha, ref: 'feature/review-conflict', repo: { full_name: REPO } },
      base: { sha: sha('sha-base'), ref: 'main' },
    },
    repository: {
      id: REPO_ID,
      name: 'review-conflict',
      full_name: REPO,
      owner: { login: 'acme' },
    },
    installation: { id: Number(INSTALLATION_ID) },
  };

  return new NextRequest('http://localhost/api/webhooks/github', {
    method: 'POST',
    headers: {
      'x-github-event': 'pull_request',
      'x-github-delivery': resolvedDeliveryId,
      'x-hub-signature-256': 'sha256=mocked',
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
}

async function sendDelivery(headSha: string, deliveryId?: string) {
  const request = reviewWebhookRequest(headSha, deliveryId);
  const usedDeliveryId = request.headers.get('x-github-delivery') as string;
  const response = await handleGitHubWebhook(request, 'standard');
  const body = (await response.json()) as { message?: string; reviewId?: string };
  await flushAfter();
  return { response, body, deliveryId: usedDeliveryId };
}

async function reviewRows() {
  return db
    .select({
      id: cloud_agent_code_reviews.id,
      headSha: cloud_agent_code_reviews.head_sha,
      status: cloud_agent_code_reviews.status,
      terminalReason: cloud_agent_code_reviews.terminal_reason,
      checkRunId: cloud_agent_code_reviews.check_run_id,
    })
    .from(cloud_agent_code_reviews)
    .where(
      and(
        eq(cloud_agent_code_reviews.repo_full_name, REPO),
        eq(cloud_agent_code_reviews.pr_number, PR_NUMBER)
      )
    );
}

async function ledgerStatus(reviewId: string): Promise<string | null> {
  const [row] = await db
    .select({ status: operation_ledgers.status })
    .from(operation_ledgers)
    .where(eq(operation_ledgers.operation_key, `review:${reviewId}`));
  return row?.status ?? null;
}

describe('handleGitHubWebhook — reviews at different commits', () => {
  let userId: string;
  let integrationId: string;

  beforeAll(async () => {
    const user = await insertTestUser();
    userId = user.id;

    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: userId,
        platform: 'github',
        github_connection_role: 'workflow',
        integration_type: 'app',
        platform_installation_id: INSTALLATION_ID,
        github_app_type: 'standard',
        repository_access: 'all',
        integration_status: 'active',
      })
      .returning({ id: platform_integrations.id });
    integrationId = integration.id;

    await db.insert(agent_configs).values({
      owned_by_user_id: userId,
      agent_type: 'code_review',
      platform: 'github',
      config: {},
      is_enabled: true,
      created_by: userId,
    });
  });

  afterAll(async () => {
    await db.delete(operation_ledgers).where(eq(operation_ledgers.kilo_user_id, userId));
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, REPO));
    await db.delete(agent_configs).where(eq(agent_configs.owned_by_user_id, userId));
    await db.delete(platform_integrations).where(eq(platform_integrations.id, integrationId));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    pendingAfterCallbacks.length = 0;

    mockCreateCheckRun.mockResolvedValue(7001);
    mockUpdateCheckRun.mockResolvedValue(undefined);
    mockAddReactionToPR.mockResolvedValue(undefined);
    mockResolveMergeHeadContent.mockResolvedValue({ kind: 'not_merge' });
    mockFindLatestCheckRunId.mockResolvedValue(undefined);
    mockGetCheckRunConclusion.mockResolvedValue(undefined);
    mockCancelReview.mockResolvedValue({ success: true, reviewId: 'review' });
    mockGetPRHeadCommit.mockReset();
    mockFindActiveReviewsForPR.mockReset();
    mockFindActiveReviewsForPR.mockImplementation(
      (...args: Parameters<typeof realFindActiveReviewsForPR>) =>
        realFindActiveReviewsForPR(...args)
    );
  });

  async function seedReview(input: {
    headSha: string;
    status: 'pending' | 'queued' | 'running';
    checkRunId?: number;
    manual?: boolean;
  }): Promise<string> {
    const reviewId = await createCodeReview({
      owner: { type: 'user', id: userId, userId },
      platformIntegrationId: integrationId,
      repoFullName: REPO,
      prNumber: PR_NUMBER,
      prUrl: `https://github.com/${REPO}/pull/${PR_NUMBER}`,
      prTitle: 'Review conflict',
      prAuthor: 'test-user',
      baseRef: 'main',
      headRef: 'feature/review-conflict',
      headSha: input.headSha,
      platform: 'github',
      providerRepositoryId: String(REPO_ID),
      triggerSource: 'webhook',
      ...(input.manual ? { manualConfig: manualProviderConfig } : {}),
    });

    if (input.status !== 'pending' || input.checkRunId !== undefined) {
      await db
        .update(cloud_agent_code_reviews)
        .set({
          status: input.status,
          ...(input.status === 'running' ? { started_at: new Date().toISOString() } : {}),
          ...(input.checkRunId === undefined ? {} : { check_run_id: input.checkRunId }),
        })
        .where(eq(cloud_agent_code_reviews.id, reviewId));
    }

    return reviewId;
  }

  afterEach(async () => {
    const rows = await db
      .select({ id: cloud_agent_code_reviews.id })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, REPO));
    if (rows.length === 0) return;
    await db.delete(operation_ledgers).where(
      inArray(
        operation_ledgers.operation_key,
        rows.map(row => `review:${row.id}`)
      )
    );
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, REPO));
  });

  it('cancels the review at the earlier commit and creates the current one when the older commit arrived first', async () => {
    const olderReviewId = await seedReview({
      headSha: sha('sha-older'),
      status: 'running',
      checkRunId: 5001,
    });
    // The preflight read misses the review that a parallel delivery is about to
    // commit, so this delivery reaches the insert with the row already present.
    mockFindActiveReviewsForPR.mockImplementationOnce(async () => []);
    mockGetPRHeadCommit.mockResolvedValue(sha('sha-newer'));

    const { response, body } = await sendDelivery(sha('sha-newer'));

    expect(response.status).toBe(202);
    const rows = await reviewRows();
    const older = rows.find(row => row.id === olderReviewId);
    const newer = rows.find(row => row.headSha === sha('sha-newer'));
    expect(older).toMatchObject({ status: 'cancelled', terminalReason: 'superseded' });
    expect(newer).toMatchObject({ status: 'pending' });
    expect(body.reviewId).toBe(newer?.id);
    expect(await ledgerStatus(olderReviewId)).toBe('superseded');
    expect(await ledgerStatus(newer?.id as string)).toBe('admitted');
    expect(mockCancelReview).toHaveBeenCalledWith(
      olderReviewId,
      'Superseded by new push',
      undefined,
      'superseded'
    );
    expect(mockUpdateCheckRun).toHaveBeenCalledWith(
      INSTALLATION_ID,
      'acme',
      'review-conflict',
      5001,
      expect.objectContaining({ status: 'completed', conclusion: 'cancelled' }),
      'standard'
    );
    expect(mockCreateCheckRun).toHaveBeenCalledTimes(1);
    expect(mockCreateCheckRun).toHaveBeenCalledWith(
      INSTALLATION_ID,
      'acme',
      'review-conflict',
      sha('sha-newer'),
      expect.anything(),
      'standard',
      integrationId,
      'workflow',
      expect.anything()
    );
  });

  it('cancels the earlier commit review before inserting the current one when the head is confirmed', async () => {
    const earlierReviewId = await seedReview({
      headSha: sha('sha-earlier'),
      status: 'queued',
      checkRunId: 5002,
    });
    mockGetPRHeadCommit.mockResolvedValue(sha('sha-current'));

    const { response, body } = await sendDelivery(sha('sha-current'));

    expect(response.status).toBe(202);
    const rows = await reviewRows();
    const earlier = rows.find(row => row.id === earlierReviewId);
    const current = rows.find(row => row.headSha === sha('sha-current'));
    expect(earlier).toMatchObject({ status: 'cancelled', terminalReason: 'superseded' });
    expect(current).toMatchObject({ status: 'pending' });
    expect(body.reviewId).toBe(current?.id);
    expect(await ledgerStatus(earlierReviewId)).toBe('superseded');
    expect(await ledgerStatus(current?.id as string)).toBe('admitted');
    expect(mockCancelReview).toHaveBeenCalledWith(
      earlierReviewId,
      'Superseded by new push',
      undefined,
      'superseded'
    );
    expect(mockUpdateCheckRun).toHaveBeenCalledWith(
      INSTALLATION_ID,
      'acme',
      'review-conflict',
      5002,
      expect.objectContaining({ status: 'completed', conclusion: 'cancelled' }),
      'standard'
    );
  });

  it('keeps the current commit review when a delayed delivery for an older commit loses the insert race', async () => {
    const currentReviewId = await seedReview({
      headSha: sha('sha-current'),
      status: 'running',
      checkRunId: 5003,
    });
    mockFindActiveReviewsForPR.mockImplementationOnce(async () => []);
    mockGetPRHeadCommit.mockResolvedValue(sha('sha-current'));

    const { response, body } = await sendDelivery(sha('sha-delayed'));

    expect(response.status).toBe(200);
    expect(body).toEqual({ message: 'Stale delivery for an older commit' });
    const rows = await reviewRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: currentReviewId, status: 'running' });
    expect(await ledgerStatus(currentReviewId)).toBe('admitted');
    expect(mockCancelReview).not.toHaveBeenCalled();
    expect(mockUpdateCheckRun).not.toHaveBeenCalled();
    expect(mockCreateCheckRun).not.toHaveBeenCalled();
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      'github.review_webhook_stale_delivery',
      expect.objectContaining({ event: 'github.review_webhook_stale_delivery' })
    );
  });

  it('reuses the review at the same commit for a repeated delivery', async () => {
    const first = await sendDelivery(sha('sha-same'));
    expect(first.response.status).toBe(202);

    const second = await sendDelivery(sha('sha-same'));
    expect(second.response.status).toBe(200);
    expect(second.body).toMatchObject({
      message: 'Review already exists for this commit',
      reviewId: first.body.reviewId,
    });

    const rows = await reviewRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ headSha: sha('sha-same'), status: 'pending' });
    expect(mockCreateCheckRun).toHaveBeenCalledTimes(1);
  });

  it('reuses a manual review at the same commit without cancelling it', async () => {
    const manualReviewId = await seedReview({
      headSha: sha('sha-manual-same'),
      status: 'pending',
      manual: true,
    });

    const { response, body } = await sendDelivery(sha('sha-manual-same'));

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      message: 'Review already exists for this commit',
      reviewId: manualReviewId,
    });
    const rows = await reviewRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: manualReviewId, status: 'pending' });
    expect(await ledgerStatus(manualReviewId)).toBe('admitted');
    expect(mockGetPRHeadCommit).not.toHaveBeenCalled();
    expect(mockCancelReview).not.toHaveBeenCalled();
    expect(mockUpdateCheckRun).not.toHaveBeenCalled();
    expect(mockCreateCheckRun).not.toHaveBeenCalled();
  });

  it('never cancels a manual review that blocks the insert and answers 409', async () => {
    const manualReviewId = await seedReview({
      headSha: sha('sha-manual'),
      status: 'pending',
      manual: true,
    });
    // A manual provider review is not part of the automatic review scope, so
    // the real preflight already misses it; the insert still conflicts on the
    // active-publisher index.
    mockGetPRHeadCommit.mockResolvedValue(sha('sha-current'));

    const { response, body } = await sendDelivery(sha('sha-current'));

    expect(response.status).toBe(409);
    expect(body).toEqual({ message: 'Another review is still active for this pull request' });
    const rows = await reviewRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: manualReviewId, status: 'pending' });
    expect(await ledgerStatus(manualReviewId)).toBe('admitted');
    expect(mockGetPRHeadCommit).not.toHaveBeenCalled();
    expect(mockCancelReview).not.toHaveBeenCalled();
    expect(mockUpdateCheckRun).not.toHaveBeenCalled();
    expect(mockCreateCheckRun).not.toHaveBeenCalled();
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      'github.review_webhook_supersession_contention',
      expect.objectContaining({
        event: 'github.review_webhook_supersession_contention',
        retried: false,
      })
    );
  });

  it('answers 503 without cancelling when GitHub cannot confirm the head, and lets the retry through', async () => {
    const activeReviewId = await seedReview({
      headSha: sha('sha-active'),
      status: 'running',
      checkRunId: 5004,
    });
    mockGetPRHeadCommit.mockRejectedValue(new Error('GitHub unavailable'));

    const first = await sendDelivery(sha('sha-current'));

    expect(first.response.status).toBe(503);
    const rows = await reviewRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: activeReviewId, status: 'running' });
    expect(await ledgerStatus(activeReviewId)).toBe('admitted');
    expect(mockCancelReview).not.toHaveBeenCalled();
    expect(mockUpdateCheckRun).not.toHaveBeenCalled();
    expect(mockCreateCheckRun).not.toHaveBeenCalled();
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      'github.review_webhook_head_unconfirmed',
      expect.objectContaining({ event: 'github.review_webhook_head_unconfirmed' })
    );

    // The delivery left no side effect, so its claim is released and GitHub's
    // retry (same delivery ID) is processed instead of being deduplicated.
    const [claim] = await db
      .select({ signature: webhook_event_signatures.event_signature })
      .from(webhook_event_signatures)
      .where(eq(webhook_event_signatures.event_signature, first.deliveryId));
    expect(claim).toBeUndefined();

    mockGetPRHeadCommit.mockResolvedValue(sha('sha-current'));
    const retry = await sendDelivery(sha('sha-current'), first.deliveryId);

    expect(retry.response.status).toBe(202);
    const retriedRows = await reviewRows();
    expect(retriedRows.find(row => row.id === activeReviewId)).toMatchObject({
      status: 'cancelled',
      terminalReason: 'superseded',
    });
    expect(retriedRows.find(row => row.headSha === sha('sha-current'))).toMatchObject({
      status: 'pending',
    });
  });
});
