import { NextRequest } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_configs,
  cloud_agent_code_reviews,
  kilocode_users,
  platform_integrations,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { handleGitHubWebhook } from '@/lib/integrations/platforms/github/webhook-handler';
import type * as GitHubAdapter from '@/lib/integrations/platforms/github/adapter';

const mockCreateCheckRun = jest.fn();
const mockGetPRHeadCommit = jest.fn();

jest.mock('@/lib/integrations/platforms/github/adapter', () => {
  const actual = jest.requireActual<typeof GitHubAdapter>(
    '@/lib/integrations/platforms/github/adapter'
  );
  return {
    ...actual,
    createCheckRun: (...args: Parameters<typeof actual.createCheckRun>) =>
      mockCreateCheckRun(...args),
    getPRHeadCommit: (...args: Parameters<typeof actual.getPRHeadCommit>) =>
      mockGetPRHeadCommit(...args),
  };
});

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

jest.mock('@/lib/code-reviews/dispatch/dispatch-pending-reviews', () => ({
  tryDispatchPendingReviews: jest.fn(async () => ({
    dispatched: 0,
    notDispatched: 0,
    activeCount: 0,
  })),
}));

const REPO = 'acme/review-idempotency';
const INSTALLATION_ID = '887766';
const PR_NUMBER = 731;
const HEAD_SHA = 'abc1230000000000000000000000000000000000';

function reviewWebhookRequest(deliveryId: string): NextRequest {
  const payload = {
    action: 'synchronize',
    pull_request: {
      number: PR_NUMBER,
      title: 'Review idempotency',
      state: 'open',
      draft: false,
      html_url: `https://github.com/${REPO}/pull/${PR_NUMBER}`,
      user: { id: 1, login: 'octocat', avatar_url: 'https://example.com/a.png', type: 'User' },
      head: {
        sha: HEAD_SHA,
        ref: 'feature/review-idempotency',
        repo: { full_name: REPO },
      },
      base: { sha: 'sha-base', ref: 'main' },
    },
    repository: {
      id: 1,
      name: 'review-idempotency',
      full_name: REPO,
      owner: { login: 'acme' },
    },
    installation: { id: Number(INSTALLATION_ID) },
  };

  return new NextRequest('http://localhost/api/webhooks/github', {
    method: 'POST',
    headers: {
      'x-github-event': 'pull_request',
      'x-github-delivery': deliveryId,
      'x-hub-signature-256': 'sha256=mocked',
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
}

describe('handleGitHubWebhook — pull_request review creation idempotency', () => {
  let userId: string;
  let integrationId: string;

  beforeAll(async () => {
    const user = await insertTestUser();
    userId = user.id;
    mockGetPRHeadCommit.mockResolvedValue(HEAD_SHA);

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
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, REPO));
    await db.delete(agent_configs).where(eq(agent_configs.owned_by_user_id, userId));
    await db.delete(platform_integrations).where(eq(platform_integrations.id, integrationId));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
  });

  it('resolves two distinct deliveries at one head to one review and one check run', async () => {
    mockCreateCheckRun.mockResolvedValue(0);

    // Distinct `x-github-delivery` IDs, so the delivery dedup above the review path
    // does not answer; both deliveries reach review creation for the same head.
    const [first, second] = await Promise.all([
      handleGitHubWebhook(reviewWebhookRequest('delivery-review-idempotency-a'), 'standard'),
      handleGitHubWebhook(reviewWebhookRequest('delivery-review-idempotency-b'), 'standard'),
    ]);
    await flushAfter();

    const [firstBody, secondBody] = await Promise.all([first.json(), second.json()]);
    const rows = await db
      .select({
        id: cloud_agent_code_reviews.id,
        checkRunId: cloud_agent_code_reviews.check_run_id,
      })
      .from(cloud_agent_code_reviews)
      .where(
        and(
          eq(cloud_agent_code_reviews.repo_full_name, REPO),
          eq(cloud_agent_code_reviews.pr_number, PR_NUMBER),
          eq(cloud_agent_code_reviews.head_sha, HEAD_SHA)
        )
      );

    console.log(
      JSON.stringify(
        {
          statuses: [first.status, second.status],
          messages: [firstBody.message, secondBody.message],
          reviewIds: [firstBody.reviewId, secondBody.reviewId],
          reviewRows: rows.length,
          checkRuns: mockCreateCheckRun.mock.calls.length,
        },
        null,
        2
      )
    );

    expect([first.status, second.status].sort()).toEqual([200, 202]);
    expect(rows).toHaveLength(1);
    expect([firstBody.reviewId, secondBody.reviewId]).toEqual([rows[0].id, rows[0].id]);
    expect(mockCreateCheckRun).toHaveBeenCalledTimes(1);
  });
});
