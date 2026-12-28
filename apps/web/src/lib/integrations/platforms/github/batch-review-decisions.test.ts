import { db } from '@kilocode/web-shared/lib/drizzle';
import { cli_sessions_v2, github_branch_pull_requests } from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { PullRequestReviewPayload } from './webhook-schemas';
import { upsertCliSessionPullRequestReviewFromWebhook } from './webhook-handlers/upsert-cli-session-pull-request-review';
import {
  executeBatchReviewDecisionFetch,
  REVIEW_DECISION_BATCH_SIZE,
  triggerBatchReviewDecisionFetchIfNeeded,
  type TenantOwner,
} from './batch-review-decisions';

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  fetchBatchedReviewDecisions: jest.fn(),
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationForOwner: jest.fn(),
}));

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/utils.server'),
  logExceptInTest: jest.fn(),
}));

import { fetchBatchedReviewDecisions } from '@/lib/integrations/platforms/github/adapter';
import { getIntegrationForOwner } from '@/lib/integrations/db/platform-integrations';

const mockFetchBatch = fetchBatchedReviewDecisions as jest.MockedFunction<
  typeof fetchBatchedReviewDecisions
>;
const mockGetIntegration = getIntegrationForOwner as jest.MockedFunction<
  typeof getIntegrationForOwner
>;

const REPO = 'acme/batch-test';
const GIT_URL = `https://github.com/${REPO}`;

function graphQl403() {
  return Object.assign(
    new Error('GitHub GraphQL request failed while reading review decisions (403)'),
    {
      name: 'GitHubGraphQlError',
      status: 403,
    }
  );
}

describe('batch-review-decisions', () => {
  let testUserId: string;
  let testOwner: TenantOwner;
  const userIdsToCleanup: string[] = [];
  const sessionIdsToCleanup: string[] = [];
  let counter = 0;

  async function seedSession(branch: string) {
    const sessionId = `ses_batch_test_${Date.now()}_${counter++}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: testUserId,
      organization_id: null,
      git_url: GIT_URL,
      git_branch: branch,
      created_on_platform: 'cloud-agent-web',
    });
    sessionIdsToCleanup.push(sessionId);
  }

  async function seedPrRow(
    branch: string,
    prNumber: number,
    opts: {
      pending?: boolean;
      fetchingAt?: string;
      reviewDecision?: 'approved' | 'changes_requested' | 'review_required' | null;
    } = {}
  ) {
    await db.insert(github_branch_pull_requests).values({
      git_url: GIT_URL,
      git_branch: branch,
      owned_by_user_id: testUserId,
      pr_number: prNumber,
      pr_state: 'open',
      pr_review_decision: opts.reviewDecision ?? null,
      review_decision_pending: opts.pending ?? true,
      review_decision_fetching_at: opts.fetchingAt ?? null,
    });
  }

  async function readRow(prNumber: number) {
    const rows = await db
      .select()
      .from(github_branch_pull_requests)
      .where(
        and(
          eq(github_branch_pull_requests.git_url, GIT_URL),
          eq(github_branch_pull_requests.pr_number, prNumber),
          eq(github_branch_pull_requests.owned_by_user_id, testUserId)
        )
      );
    return rows[0] ?? null;
  }

  async function readRowByBranch(branch: string) {
    const rows = await db
      .select()
      .from(github_branch_pull_requests)
      .where(
        and(
          eq(github_branch_pull_requests.git_url, GIT_URL),
          eq(github_branch_pull_requests.git_branch, branch),
          eq(github_branch_pull_requests.owned_by_user_id, testUserId)
        )
      );
    return rows[0] ?? null;
  }

  function fakeIntegration(installationId = '42') {
    return {
      platform_installation_id: installationId,
      github_app_type: 'standard',
    } as ReturnType<typeof getIntegrationForOwner> extends Promise<infer T> ? T : never;
  }

  beforeAll(async () => {
    const user = await insertTestUser();
    testUserId = user.id;
    testOwner = { userId: testUserId, organizationId: null };
    userIdsToCleanup.push(testUserId);
  });

  afterAll(async () => {
    if (sessionIdsToCleanup.length > 0) {
      await db
        .delete(cli_sessions_v2)
        .where(inArray(cli_sessions_v2.session_id, sessionIdsToCleanup));
    }
    if (userIdsToCleanup.length > 0) {
      await db
        .delete(github_branch_pull_requests)
        .where(inArray(github_branch_pull_requests.owned_by_user_id, userIdsToCleanup));
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('executeBatchReviewDecisionFetch', () => {
    it('does nothing when no pending rows exist', async () => {
      const branch = 'batch/no-pending';
      await seedSession(branch);
      await seedPrRow(branch, 1, { pending: false });

      await executeBatchReviewDecisionFetch(testOwner);

      expect(mockFetchBatch).not.toHaveBeenCalled();
    });

    it('clears pending when no GitHub integration is found so the client stops polling', async () => {
      const branch = 'batch/no-integration';
      await seedSession(branch);
      await seedPrRow(branch, 2, { pending: true });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockGetIntegration.mockResolvedValue(null as any);

      await executeBatchReviewDecisionFetch(testOwner);

      expect(mockFetchBatch).not.toHaveBeenCalled();
      // Without abandonment the row would stay pending=true forever, causing the
      // sidebar to poll review decisions indefinitely. We give up so the badge
      // settles to its existing (possibly null) decision.
      const row = await readRow(2);
      expect(row?.review_decision_pending).toBe(false);
      expect(row?.review_decision_fetching_at).toBeNull();
    });

    it('claims and updates a pending row with the fetched decision', async () => {
      const branch = 'batch/fetch-success';
      await seedSession(branch);
      await seedPrRow(branch, 10, { pending: true });

      mockGetIntegration.mockResolvedValue(fakeIntegration());
      mockFetchBatch.mockResolvedValue(new Map([['pr0', 'approved']]));

      await executeBatchReviewDecisionFetch(testOwner);

      const row = await readRow(10);
      expect(row?.pr_review_decision).toBe('approved');
      expect(row?.review_decision_pending).toBe(false);
      expect(row?.review_decision_fetching_at).toBeNull();
    });

    it('stores null decision when GitHub returns null', async () => {
      const branch = 'batch/null-decision';
      await seedSession(branch);
      await seedPrRow(branch, 11, { pending: true });

      mockGetIntegration.mockResolvedValue(fakeIntegration());
      mockFetchBatch.mockResolvedValue(new Map([['pr0', null]]));

      await executeBatchReviewDecisionFetch(testOwner);

      const row = await readRow(11);
      expect(row?.pr_review_decision).toBeNull();
      expect(row?.review_decision_pending).toBe(false);
    });

    it('keeps the stored decision and pending flag when the batch read fails', async () => {
      const branch = 'batch/fetch-failure';
      await seedSession(branch);
      await seedPrRow(branch, 13, { pending: true, reviewDecision: 'review_required' });

      mockGetIntegration.mockResolvedValue(fakeIntegration());
      const error = graphQl403();
      mockFetchBatch.mockRejectedValue(error);

      const before = await readRow(13);
      await executeBatchReviewDecisionFetch(testOwner);

      expect(mockFetchBatch).toHaveBeenCalledTimes(1);
      const row = await readRow(13);
      expect(row?.pr_review_decision).toBe('review_required');
      expect(row?.review_decision_pending).toBe(true);
      expect(row?.review_decision_fetching_at).toEqual(expect.any(String));
      expect(row?.pr_last_synced_at).toEqual(before?.pr_last_synced_at);
      expect(captureException).toHaveBeenCalledWith(error, {
        tags: { source: 'batch_review_decision_graphql' },
      });
    });

    it.each([
      {
        source: 'installation token',
        prNumber: 70,
        error: Object.assign(new Error('The organization has an IP allow list enabled.'), {
          status: 403,
        }),
      },
      {
        source: 'sanitized GraphQL request',
        prNumber: 71,
        error: Object.assign(graphQl403(), { ipAllowListDenied: true }),
      },
    ])(
      'stops polling without reporting an IP allow-list denial from $source',
      async ({ prNumber, error }) => {
        await seedPrRow('batch/ip-allow-list', prNumber, { reviewDecision: 'approved' });
        mockGetIntegration.mockResolvedValue(fakeIntegration());
        mockFetchBatch.mockRejectedValue(error);
        const before = await readRow(prNumber);

        await triggerBatchReviewDecisionFetchIfNeeded(true, testOwner);

        expect(await readRow(prNumber)).toMatchObject({
          pr_review_decision: 'approved',
          pr_last_synced_at: before?.pr_last_synced_at,
          review_decision_pending: false,
          review_decision_fetching_at: null,
        });
        expect(logExceptInTest).toHaveBeenCalledWith(
          JSON.stringify({
            event: 'github.batch_review_decision_denied',
            reason: 'github_ip_allow_list',
            claimedCount: 1,
          })
        );
        expect(captureException).not.toHaveBeenCalled();
      }
    );

    it('clears pending on rows with no pr_number instead of looping on them forever', async () => {
      const branch = 'batch/no-pr-number';
      await seedSession(branch);
      // Insert a sentinel row (pr_number=null) that was somehow flagged pending.
      // Without abandonment the batch worker would keep claiming and skipping
      // this row, leaving the client polling forever.
      await db.insert(github_branch_pull_requests).values({
        git_url: GIT_URL,
        git_branch: branch,
        owned_by_user_id: testUserId,
        pr_number: null,
        pr_state: null,
        review_decision_pending: true,
      });

      mockGetIntegration.mockResolvedValue(fakeIntegration());

      await executeBatchReviewDecisionFetch(testOwner);

      // fetchBatch not called because no row with a pr_number was batch-able.
      expect(mockFetchBatch).not.toHaveBeenCalled();
      const row = await readRowByBranch(branch);
      expect(row?.review_decision_pending).toBe(false);
      expect(row?.review_decision_fetching_at).toBeNull();
    });

    it('clears pending on rows whose stored repository reference cannot name a GitHub repository', async () => {
      const branch = 'batch/unusable-reference';
      await seedSession(branch);
      // A row carrying something that is not a GitHub owner/repo cannot be
      // batched: it must settle to "no decision" instead of keeping the client
      // polling, and it must never reach the GraphQL batch.
      await db.insert(github_branch_pull_requests).values({
        git_url: 'https://github.com/acme.corp/batch-test',
        git_branch: branch,
        owned_by_user_id: testUserId,
        pr_number: 12,
        pr_state: 'open',
        review_decision_pending: true,
      });

      mockGetIntegration.mockResolvedValue(fakeIntegration());

      await executeBatchReviewDecisionFetch(testOwner);

      expect(mockFetchBatch).not.toHaveBeenCalled();
      const rows = await db
        .select()
        .from(github_branch_pull_requests)
        .where(eq(github_branch_pull_requests.git_branch, branch));
      expect(rows).toHaveLength(1);
      expect(rows[0].review_decision_pending).toBe(false);
      expect(rows[0].review_decision_fetching_at).toBeNull();
    });

    it('concurrent claim: second call within 2 minutes claims nothing', async () => {
      const branch = 'batch/dedup-claim';
      await seedSession(branch);
      await seedPrRow(branch, 20, { pending: true });

      mockGetIntegration.mockResolvedValue(fakeIntegration());
      mockFetchBatch.mockResolvedValue(new Map([['pr0', 'approved']]));

      // First call claims the row
      await executeBatchReviewDecisionFetch(testOwner);

      // Second call: row is now pending=false (already flushed), so nothing to claim
      jest.clearAllMocks();
      await executeBatchReviewDecisionFetch(testOwner);

      expect(mockFetchBatch).not.toHaveBeenCalled();
    });

    it('TOCTOU guard: does not clear pending when fetching_at was updated by a concurrent webhook', async () => {
      const branch = 'batch/toctou';
      await seedSession(branch);
      // Seed a row that already has a fetching_at claim from a previous batch
      // (simulates: we claimed it, but then a webhook reset the flag with a new claim time)
      const olderFetchingAt = new Date(Date.now() - 60_000).toISOString();
      await seedPrRow(branch, 30, { pending: true, fetchingAt: olderFetchingAt });

      mockGetIntegration.mockResolvedValue(fakeIntegration());
      // fetchBatch won't be called because the claim UPDATE won't match:
      // fetching_at is recent (< 2 minutes ago) so it's not stale, so claim skips it
      await executeBatchReviewDecisionFetch(testOwner);

      // Row was not claimed (fetching_at was set and < 2min ago), so fetch not called
      expect(mockFetchBatch).not.toHaveBeenCalled();
      const row = await readRow(30);
      // pending still true, fetching_at unchanged
      expect(row?.review_decision_pending).toBe(true);
    });
  });

  it('claims a bounded batch and leaves the remainder for the next poll', async () => {
    const total = REVIEW_DECISION_BATCH_SIZE + 3;
    for (let index = 0; index < total; index += 1) {
      await seedPrRow(`batch/bounded-${index}`, 1_000 + index, { pending: true });
    }
    mockGetIntegration.mockResolvedValue(fakeIntegration());
    mockFetchBatch.mockResolvedValue(new Map());

    await executeBatchReviewDecisionFetch(testOwner);
    await executeBatchReviewDecisionFetch(testOwner);

    expect(mockFetchBatch.mock.calls.map(([input]) => input.prs.length)).toEqual([
      REVIEW_DECISION_BATCH_SIZE,
      3,
    ]);
  });

  it('keeps a review webhook that lands during the GitHub read pending', async () => {
    const branch = 'batch/reflagged';
    const sessionId = `ses_batch_reflag_${Date.now()}`;
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: testUserId,
      git_url: GIT_URL,
      git_branch: branch,
      created_on_platform: 'cloud-agent-web',
      pr_url: `${GIT_URL}/pull/50`,
      pr_number: 50,
      pr_head_ref: branch,
    });
    sessionIdsToCleanup.push(sessionId);
    await seedPrRow(branch, 50, { pending: true });
    mockGetIntegration.mockResolvedValue(fakeIntegration());
    mockFetchBatch.mockImplementationOnce(async () => {
      const updated = await upsertCliSessionPullRequestReviewFromWebhook(
        {
          pull_request: {
            number: 50,
            head: { ref: branch, sha: 'sha-50', repo: { clone_url: `${GIT_URL}.git` } },
          },
          repository: { full_name: REPO },
        } as PullRequestReviewPayload,
        { kind: 'user', userId: testUserId }
      );
      expect(updated).toBe(1);
      return new Map([['pr0', 'review_required']]);
    });

    await executeBatchReviewDecisionFetch(testOwner);

    expect(await readRow(50)).toMatchObject({
      pr_review_decision: null,
      review_decision_pending: true,
      review_decision_fetching_at: null,
    });
    await db
      .update(github_branch_pull_requests)
      .set({ review_decision_pending: false })
      .where(eq(github_branch_pull_requests.owned_by_user_id, testUserId));
  });

  describe('triggerBatchReviewDecisionFetchIfNeeded', () => {
    it('does not look up the integration when no rows are pending', async () => {
      await triggerBatchReviewDecisionFetchIfNeeded(false, testOwner);
      expect(mockGetIntegration).not.toHaveBeenCalled();
    });

    it('waits for pending decisions to be stored', async () => {
      const branch = 'batch/trigger-true';
      await seedSession(branch);
      await seedPrRow(branch, 40, { pending: true });

      mockGetIntegration.mockResolvedValue(fakeIntegration());
      mockFetchBatch.mockResolvedValue(new Map([['pr0', 'review_required']]));

      await triggerBatchReviewDecisionFetchIfNeeded(true, testOwner);

      expect(await readRow(40)).toMatchObject({
        pr_review_decision: 'review_required',
        review_decision_pending: false,
      });
    });
  });
});
