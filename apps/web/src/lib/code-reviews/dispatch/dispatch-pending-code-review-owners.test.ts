const mockTryDispatchPendingReviews = jest.fn();
const mockEnsureBotUserForOrg = jest.fn();
const mockGetBotUserStatusesForOrgs = jest.fn();

jest.mock('./dispatch-pending-reviews', () => ({
  tryDispatchPendingReviews: (...args: unknown[]) => mockTryDispatchPendingReviews(...args),
}));

jest.mock('@/lib/bot-users/bot-user-service', () => ({
  ensureBotUserForOrg: (...args: unknown[]) => mockEnsureBotUserForOrg(...args),
  getBotUserStatusesForOrgs: (...args: unknown[]) => mockGetBotUserStatusesForOrgs(...args),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  cloud_agent_code_reviews,
  kilocode_users,
  organizations,
  type User,
} from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { listDispatchableCodeReviewOwnerCandidates } from '../db/code-reviews';
import {
  CRON_PENDING_CODE_REVIEW_MAX_AGE_HOURS,
  cronPendingCodeReviewCreatedAtWindowSql,
} from './dispatch-constants';
import { dispatchPendingCodeReviewOwners } from './dispatch-pending-code-review-owners';

const REPO = `test-org/dispatch-owner-drain-${Date.now()}`;

type ReviewOwner = { type: 'user'; id: string } | { type: 'org'; id: string };

function minutesAgo(minutes: number) {
  return new Date(Date.now() - minutes * 60 * 1000).toISOString();
}

describe('dispatch pending code review owners', () => {
  let firstUser: User;
  let secondUser: User;
  let firstOrganizationId = '';
  let secondOrganizationId = '';
  let reviewSequence = 0;

  beforeAll(async () => {
    firstUser = await insertTestUser();
    secondUser = await insertTestUser();
    const [firstOrganization, secondOrganization] = await db
      .insert(organizations)
      .values([
        { name: `Dispatch Owner Drain A ${Date.now()}` },
        { name: `Dispatch Owner Drain B ${Date.now()}` },
      ])
      .returning({ id: organizations.id });

    if (!firstOrganization || !secondOrganization) {
      throw new Error('Expected owner-drain test organizations to be inserted');
    }

    firstOrganizationId = firstOrganization.id;
    secondOrganizationId = secondOrganization.id;
  });

  beforeEach(() => {
    mockTryDispatchPendingReviews.mockReset();
    mockEnsureBotUserForOrg.mockReset();
    mockGetBotUserStatusesForOrgs.mockReset();
    mockGetBotUserStatusesForOrgs.mockResolvedValue(new Map());
  });

  afterEach(async () => {
    await db
      .delete(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, REPO));
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, firstOrganizationId));
    await db.delete(organizations).where(eq(organizations.id, secondOrganizationId));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, firstUser.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, secondUser.id));
  });

  function reviewValues(params: {
    owner: ReviewOwner;
    status: 'pending' | 'queued' | 'running' | 'completed';
    createdAt: string;
    updatedAt?: string;
    startedAt?: string | null;
    platform?: 'github' | 'gitlab' | 'bitbucket';
  }) {
    const sequence = reviewSequence++;
    return {
      owned_by_user_id: params.owner.type === 'user' ? params.owner.id : null,
      owned_by_organization_id: params.owner.type === 'org' ? params.owner.id : null,
      repo_full_name: REPO,
      pr_number: sequence + 1,
      pr_url: `https://github.com/${REPO}/pull/${sequence + 1}`,
      pr_title: `Owner drain PR ${sequence + 1}`,
      pr_author: 'octocat',
      base_ref: 'main',
      head_ref: `feature/owner-drain-${sequence}`,
      head_sha: `owner-drain-sha-${sequence}`,
      platform: params.platform ?? 'github',
      status: params.status,
      created_at: params.createdAt,
      updated_at: params.updatedAt ?? params.createdAt,
      started_at: params.startedAt ?? null,
    };
  }

  it('discovers unique eligible owners oldest-first with truncation and capacity prefiltering', async () => {
    const oldestBlockedTimestamp = minutesAgo(40);
    const oldestEligibleTimestamp = minutesAgo(30);
    const organizationTimestamp = minutesAgo(20);
    const freshTimestamp = minutesAgo(1);
    const staleQueuedTimestamp = minutesAgo(6);

    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner: { type: 'user', id: secondUser.id },
        status: 'pending',
        createdAt: oldestBlockedTimestamp,
      }),
      reviewValues({
        owner: { type: 'user', id: secondUser.id },
        status: 'queued',
        createdAt: freshTimestamp,
        updatedAt: freshTimestamp,
      }),
      reviewValues({
        owner: { type: 'user', id: firstUser.id },
        status: 'pending',
        createdAt: oldestEligibleTimestamp,
      }),
      reviewValues({
        owner: { type: 'user', id: firstUser.id },
        status: 'pending',
        createdAt: minutesAgo(10),
      }),
      reviewValues({
        owner: { type: 'org', id: firstOrganizationId },
        status: 'queued',
        createdAt: organizationTimestamp,
        updatedAt: staleQueuedTimestamp,
      }),
      reviewValues({
        owner: { type: 'org', id: secondOrganizationId },
        status: 'running',
        createdAt: freshTimestamp,
        updatedAt: freshTimestamp,
        startedAt: freshTimestamp,
      }),
      reviewValues({
        owner: { type: 'org', id: secondOrganizationId },
        status: 'completed',
        createdAt: minutesAgo(5),
      }),
    ]);

    const firstPage = await listDispatchableCodeReviewOwnerCandidates({ limit: 1 });
    const fullPage = await listDispatchableCodeReviewOwnerCandidates({ limit: 10 });

    expect(firstPage).toEqual({
      owners: [{ type: 'user', id: firstUser.id }],
      hasMore: true,
    });
    expect(fullPage).toEqual({
      owners: [
        { type: 'user', id: firstUser.id },
        { type: 'org', id: firstOrganizationId },
      ],
      hasMore: false,
    });
  });

  it('excludes Bitbucket owners before applying the candidate limit', async () => {
    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner: { type: 'user', id: firstUser.id },
        status: 'pending',
        platform: 'bitbucket',
        createdAt: minutesAgo(30),
      }),
      reviewValues({
        owner: { type: 'user', id: secondUser.id },
        status: 'pending',
        platform: 'github',
        createdAt: minutesAgo(20),
      }),
    ]);

    const result = await listDispatchableCodeReviewOwnerCandidates({
      limit: 1,
      excludeBitbucket: true,
    });

    expect(result).toEqual({
      owners: [{ type: 'user', id: secondUser.id }],
      hasMore: false,
    });
  });

  it('selects owners with pending work past the cron minimum age while still recovering stale queued work', async () => {
    const tooRecentPendingTimestamp = minutesAgo(30);
    const eligiblePendingTimestamp = minutesAgo(65);
    const oldPendingTimestamp = minutesAgo(90);
    const recentlyUpdatedAt = minutesAgo(5);
    const oldQueuedCreatedAt = minutesAgo(360);
    const staleQueuedUpdatedAt = minutesAgo(10);

    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner: { type: 'user', id: firstUser.id },
        status: 'pending',
        createdAt: tooRecentPendingTimestamp,
        updatedAt: tooRecentPendingTimestamp,
      }),
      reviewValues({
        owner: { type: 'user', id: secondUser.id },
        status: 'pending',
        createdAt: eligiblePendingTimestamp,
        updatedAt: recentlyUpdatedAt,
      }),
      reviewValues({
        owner: { type: 'org', id: firstOrganizationId },
        status: 'pending',
        createdAt: oldPendingTimestamp,
        updatedAt: recentlyUpdatedAt,
      }),
      reviewValues({
        owner: { type: 'org', id: secondOrganizationId },
        status: 'queued',
        createdAt: oldQueuedCreatedAt,
        updatedAt: staleQueuedUpdatedAt,
      }),
    ]);

    const result = await listDispatchableCodeReviewOwnerCandidates({
      limit: 10,
      pendingCreatedAtWindow: cronPendingCodeReviewCreatedAtWindowSql(),
    });

    expect(result).toEqual({
      owners: [
        { type: 'org', id: secondOrganizationId },
        { type: 'org', id: firstOrganizationId },
        { type: 'user', id: secondUser.id },
      ],
      hasMore: false,
    });
  });

  it('drains Bitbucket owners during cron dispatch', async () => {
    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner: { type: 'user', id: firstUser.id },
        status: 'pending',
        platform: 'bitbucket',
        createdAt: minutesAgo(68),
      }),
      reviewValues({
        owner: { type: 'user', id: secondUser.id },
        status: 'pending',
        platform: 'github',
        createdAt: minutesAgo(65),
      }),
    ]);
    mockTryDispatchPendingReviews.mockResolvedValue({
      dispatched: 1,
      notDispatched: 0,
      activeCount: 1,
    });

    const summary = await dispatchPendingCodeReviewOwners();

    expect(summary).toEqual({
      ownersConsidered: 2,
      ownersProcessed: 2,
      ownersWithNoNewDispatch: 0,
      ownersSkippedMissingBotUsers: 0,
      coordinatorFailures: 0,
      reviewsDispatched: 2,
      hasMoreCandidateOwners: false,
    });
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(2);
    expect(mockTryDispatchPendingReviews).toHaveBeenNthCalledWith(
      1,
      {
        type: 'user',
        id: firstUser.id,
        userId: firstUser.id,
      },
      expect.objectContaining({ pendingCreatedAtWindow: expect.anything() })
    );
    expect(mockTryDispatchPendingReviews).toHaveBeenNthCalledWith(
      2,
      {
        type: 'user',
        id: secondUser.id,
        userId: secondUser.id,
      },
      expect.objectContaining({ pendingCreatedAtWindow: expect.anything() })
    );
  });

  it('stops selecting pending work at the reaper boundary', async () => {
    const pastReaperTimestamp = new Date(
      Date.now() - (CRON_PENDING_CODE_REVIEW_MAX_AGE_HOURS + 1) * 60 * 60 * 1000
    ).toISOString();
    const insideReaperTimestamp = new Date(
      Date.now() - (CRON_PENDING_CODE_REVIEW_MAX_AGE_HOURS - 1) * 60 * 60 * 1000
    ).toISOString();

    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner: { type: 'user', id: firstUser.id },
        status: 'pending',
        createdAt: pastReaperTimestamp,
        updatedAt: minutesAgo(5),
      }),
      reviewValues({
        owner: { type: 'user', id: secondUser.id },
        status: 'pending',
        createdAt: insideReaperTimestamp,
        updatedAt: minutesAgo(5),
      }),
    ]);

    const result = await listDispatchableCodeReviewOwnerCandidates({
      limit: 10,
      pendingCreatedAtWindow: cronPendingCodeReviewCreatedAtWindowSql(),
    });

    expect(result).toEqual({
      owners: [{ type: 'user', id: secondUser.id }],
      hasMore: false,
    });
  });

  it('selects the owner of a 90-minute-old pending review for the scheduled drain', async () => {
    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner: { type: 'user', id: firstUser.id },
        status: 'pending',
        createdAt: minutesAgo(90),
        updatedAt: minutesAgo(5),
      }),
      reviewValues({
        owner: { type: 'user', id: secondUser.id },
        status: 'pending',
        createdAt: minutesAgo(65),
        updatedAt: minutesAgo(5),
      }),
      reviewValues({
        owner: { type: 'org', id: firstOrganizationId },
        status: 'pending',
        createdAt: minutesAgo(30),
        updatedAt: minutesAgo(1),
      }),
    ]);

    mockTryDispatchPendingReviews.mockResolvedValue({
      dispatched: 1,
      notDispatched: 0,
      activeCount: 1,
    });

    const summary = await dispatchPendingCodeReviewOwners();

    expect(summary).toEqual({
      ownersConsidered: 2,
      ownersProcessed: 2,
      ownersWithNoNewDispatch: 0,
      ownersSkippedMissingBotUsers: 0,
      coordinatorFailures: 0,
      reviewsDispatched: 2,
      hasMoreCandidateOwners: false,
    });
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(2);
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledWith(
      {
        type: 'user',
        id: firstUser.id,
        userId: firstUser.id,
      },
      expect.objectContaining({ pendingCreatedAtWindow: expect.anything() })
    );
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledWith(
      {
        type: 'user',
        id: secondUser.id,
        userId: secondUser.id,
      },
      expect.objectContaining({ pendingCreatedAtWindow: expect.anything() })
    );
  });

  it('uses preloaded batch bot statuses without per-org lookups and isolates blocked organizations', async () => {
    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner: { type: 'org', id: firstOrganizationId },
        status: 'pending',
        createdAt: minutesAgo(66),
      }),
      reviewValues({
        owner: { type: 'org', id: secondOrganizationId },
        status: 'pending',
        createdAt: minutesAgo(65),
      }),
    ]);

    const preloadedBotId = `preloaded-bot-${secondOrganizationId}`;
    mockGetBotUserStatusesForOrgs.mockResolvedValue(
      new Map([
        [
          firstOrganizationId,
          { status: 'blocked', botUserId: `code-review-bot-${firstOrganizationId}` },
        ],
        [secondOrganizationId, { status: 'ready', botUser: { id: preloadedBotId } as User }],
      ])
    );
    mockTryDispatchPendingReviews.mockResolvedValue({
      dispatched: 1,
      notDispatched: 0,
      activeCount: 1,
    });

    const summary = await dispatchPendingCodeReviewOwners();

    expect(mockGetBotUserStatusesForOrgs).toHaveBeenCalledTimes(1);
    expect(mockGetBotUserStatusesForOrgs).toHaveBeenCalledWith(
      expect.arrayContaining([firstOrganizationId, secondOrganizationId]),
      'code-review'
    );
    expect(mockEnsureBotUserForOrg).not.toHaveBeenCalled();
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(1);
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledWith(
      { type: 'org', id: secondOrganizationId, userId: preloadedBotId },
      expect.objectContaining({ pendingCreatedAtWindow: expect.anything() })
    );
    expect(summary).toEqual({
      ownersConsidered: 2,
      ownersProcessed: 1,
      ownersWithNoNewDispatch: 0,
      ownersSkippedMissingBotUsers: 0,
      coordinatorFailures: 1,
      reviewsDispatched: 1,
      hasMoreCandidateOwners: false,
    });
  });

  it('falls back to ensureBotUserForOrg when an organization is omitted from preloaded statuses', async () => {
    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner: { type: 'org', id: firstOrganizationId },
        status: 'pending',
        createdAt: minutesAgo(65),
      }),
    ]);

    mockEnsureBotUserForOrg.mockResolvedValue({ id: 'provisioned-bot-user' });
    mockTryDispatchPendingReviews.mockResolvedValue({
      dispatched: 1,
      notDispatched: 0,
      activeCount: 1,
    });

    const summary = await dispatchPendingCodeReviewOwners();

    expect(mockGetBotUserStatusesForOrgs).toHaveBeenCalledTimes(1);
    expect(mockEnsureBotUserForOrg).toHaveBeenCalledTimes(1);
    expect(mockEnsureBotUserForOrg).toHaveBeenCalledWith(firstOrganizationId, 'code-review');
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledWith(
      { type: 'org', id: firstOrganizationId, userId: 'provisioned-bot-user' },
      expect.objectContaining({ pendingCreatedAtWindow: expect.anything() })
    );
    expect(summary).toEqual({
      ownersConsidered: 1,
      ownersProcessed: 1,
      ownersWithNoNewDispatch: 0,
      ownersSkippedMissingBotUsers: 0,
      coordinatorFailures: 0,
      reviewsDispatched: 1,
      hasMoreCandidateOwners: false,
    });
  });

  it('isolates a batch bot-status lookup failure and falls back to per-owner lookups', async () => {
    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner: { type: 'user', id: firstUser.id },
        status: 'pending',
        createdAt: minutesAgo(66),
      }),
      reviewValues({
        owner: { type: 'org', id: firstOrganizationId },
        status: 'pending',
        createdAt: minutesAgo(65),
      }),
    ]);

    mockGetBotUserStatusesForOrgs.mockRejectedValue(new Error('transient bot lookup failure'));
    mockEnsureBotUserForOrg.mockResolvedValue({ id: 'recovered-bot-user' });
    mockTryDispatchPendingReviews.mockResolvedValue({
      dispatched: 1,
      notDispatched: 0,
      activeCount: 1,
    });

    const summary = await dispatchPendingCodeReviewOwners();

    expect(mockGetBotUserStatusesForOrgs).toHaveBeenCalledTimes(1);
    expect(mockEnsureBotUserForOrg).toHaveBeenCalledTimes(1);
    expect(mockEnsureBotUserForOrg).toHaveBeenCalledWith(firstOrganizationId, 'code-review');
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledWith(
      { type: 'user', id: firstUser.id, userId: firstUser.id },
      expect.objectContaining({ pendingCreatedAtWindow: expect.anything() })
    );
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledWith(
      { type: 'org', id: firstOrganizationId, userId: 'recovered-bot-user' },
      expect.objectContaining({ pendingCreatedAtWindow: expect.anything() })
    );
    expect(summary).toEqual({
      ownersConsidered: 2,
      ownersProcessed: 2,
      ownersWithNoNewDispatch: 0,
      ownersSkippedMissingBotUsers: 0,
      coordinatorFailures: 0,
      reviewsDispatched: 2,
      hasMoreCandidateOwners: false,
    });
  });

  it('does not run the bot-user batch lookup when there are no organization candidates', async () => {
    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner: { type: 'user', id: firstUser.id },
        status: 'pending',
        createdAt: minutesAgo(65),
      }),
    ]);

    mockTryDispatchPendingReviews.mockResolvedValue({
      dispatched: 1,
      notDispatched: 0,
      activeCount: 1,
    });

    await dispatchPendingCodeReviewOwners();

    expect(mockGetBotUserStatusesForOrgs).not.toHaveBeenCalled();
    expect(mockEnsureBotUserForOrg).not.toHaveBeenCalled();
  });

  it('summarizes dispatch, recovered bot owners, no-op owners, and isolated owner failures', async () => {
    const waitingTimestamp = minutesAgo(65);
    await db.insert(cloud_agent_code_reviews).values([
      reviewValues({
        owner: { type: 'user', id: firstUser.id },
        status: 'pending',
        createdAt: waitingTimestamp,
      }),
      reviewValues({
        owner: { type: 'user', id: secondUser.id },
        status: 'pending',
        createdAt: minutesAgo(66),
      }),
      reviewValues({
        owner: { type: 'org', id: firstOrganizationId },
        status: 'pending',
        createdAt: minutesAgo(67),
      }),
      reviewValues({
        owner: { type: 'org', id: secondOrganizationId },
        status: 'pending',
        createdAt: minutesAgo(68),
      }),
    ]);

    mockEnsureBotUserForOrg.mockResolvedValue({ id: 'code-review-bot-user' });
    mockTryDispatchPendingReviews.mockImplementation(async (owner: { id: string }) => {
      if (owner.id === secondUser.id) {
        throw new Error('owner dispatch failed');
      }
      return {
        dispatched: owner.id === firstUser.id ? 2 : 0,
        notDispatched: 0,
        activeCount: 0,
      };
    });

    const summary = await dispatchPendingCodeReviewOwners();

    expect(summary).toEqual({
      ownersConsidered: 4,
      ownersProcessed: 3,
      ownersWithNoNewDispatch: 2,
      ownersSkippedMissingBotUsers: 0,
      coordinatorFailures: 1,
      reviewsDispatched: 2,
      hasMoreCandidateOwners: false,
    });
    expect(mockTryDispatchPendingReviews).toHaveBeenCalledTimes(4);
    expect(mockEnsureBotUserForOrg).toHaveBeenCalledWith(firstOrganizationId, 'code-review');
    expect(mockEnsureBotUserForOrg).toHaveBeenCalledWith(secondOrganizationId, 'code-review');
  });
});
