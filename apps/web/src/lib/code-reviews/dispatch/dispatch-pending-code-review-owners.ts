import pLimit from 'p-limit';
import { captureException } from '@sentry/nextjs';
import {
  ensureBotUserForOrg,
  getBotUserStatusesForOrgs,
  type BotUserOrgStatus,
} from '@/lib/bot-users/bot-user-service';
import {
  listDispatchableCodeReviewOwnerCandidates,
  type DispatchableCodeReviewOwnerCandidate,
} from '../db/code-reviews';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { tryDispatchPendingReviews } from './dispatch-pending-reviews';
import {
  cronPendingCodeReviewCreatedAtWindowSql,
  type PendingCodeReviewCreatedAtWindow,
} from './dispatch-constants';
import type { Owner } from '../core';

const OWNER_SCAN_LIMIT = 100;
const OWNER_DISPATCH_CONCURRENCY = 4;

export type DispatchPendingCodeReviewOwnersSummary = {
  ownersConsidered: number;
  ownersProcessed: number;
  ownersWithNoNewDispatch: number;
  ownersSkippedMissingBotUsers: number;
  coordinatorFailures: number;
  reviewsDispatched: number;
  hasMoreCandidateOwners: boolean;
};

type OwnerDrainOutcome =
  | { status: 'processed'; dispatched: number }
  | { status: 'skipped-missing-bot' }
  | { status: 'failed' };

async function resolveDispatchOwner(
  candidate: DispatchableCodeReviewOwnerCandidate,
  preloadedBotStatuses: Map<string, BotUserOrgStatus>
): Promise<Owner | null> {
  if (candidate.type === 'user') {
    return { type: 'user', id: candidate.id, userId: candidate.id };
  }

  const preloaded = preloadedBotStatuses.get(candidate.id);
  if (preloaded?.status === 'blocked') {
    throw new Error(`Cannot use blocked bot user ${preloaded.botUserId}`);
  }
  if (preloaded?.status === 'ready') {
    return { type: 'org', id: candidate.id, userId: preloaded.botUser.id };
  }

  const botUser = await ensureBotUserForOrg(candidate.id, 'code-review');
  return { type: 'org', id: candidate.id, userId: botUser.id };
}

async function preloadBotStatuses(
  organizationCandidates: Extract<DispatchableCodeReviewOwnerCandidate, { type: 'org' }>[]
): Promise<Map<string, BotUserOrgStatus>> {
  if (organizationCandidates.length === 0) {
    return new Map();
  }

  const organizationIds = organizationCandidates.map(candidate => candidate.id);
  try {
    return await getBotUserStatusesForOrgs(organizationIds, 'code-review');
  } catch (error) {
    errorExceptInTest('[dispatchPendingCodeReviewOwners] Bot-user batch preload failed', {
      organizationIds,
      error,
    });
    captureException(error, {
      tags: { operation: 'dispatch-pending-code-review-owner-preload' },
    });
    return new Map();
  }
}

async function drainOwner(
  candidate: DispatchableCodeReviewOwnerCandidate,
  pendingCreatedAtWindow: PendingCodeReviewCreatedAtWindow,
  preloadedBotStatuses: Map<string, BotUserOrgStatus>
): Promise<OwnerDrainOutcome> {
  try {
    const owner = await resolveDispatchOwner(candidate, preloadedBotStatuses);
    if (!owner) {
      return { status: 'skipped-missing-bot' };
    }

    const result = await tryDispatchPendingReviews(owner, { pendingCreatedAtWindow });
    return { status: 'processed', dispatched: result.dispatched };
  } catch (error) {
    errorExceptInTest('[dispatchPendingCodeReviewOwners] Owner drain failed', {
      candidate,
      error,
    });
    captureException(error, {
      tags: { operation: 'dispatch-pending-code-review-owner' },
      extra: { candidate },
    });
    return { status: 'failed' };
  }
}

export async function dispatchPendingCodeReviewOwners(): Promise<DispatchPendingCodeReviewOwnersSummary> {
  const pendingCreatedAtWindow = cronPendingCodeReviewCreatedAtWindowSql();
  const candidates = await listDispatchableCodeReviewOwnerCandidates({
    limit: OWNER_SCAN_LIMIT,
    pendingCreatedAtWindow,
  });
  const organizationCandidates = candidates.owners.filter(
    (candidate): candidate is Extract<DispatchableCodeReviewOwnerCandidate, { type: 'org' }> =>
      candidate.type === 'org'
  );
  const preloadedBotStatuses = await preloadBotStatuses(organizationCandidates);
  const limit = pLimit(OWNER_DISPATCH_CONCURRENCY);
  const outcomes = await Promise.all(
    candidates.owners.map(candidate =>
      limit(() => drainOwner(candidate, pendingCreatedAtWindow, preloadedBotStatuses))
    )
  );

  const summary: DispatchPendingCodeReviewOwnersSummary = {
    ownersConsidered: candidates.owners.length,
    ownersProcessed: 0,
    ownersWithNoNewDispatch: 0,
    ownersSkippedMissingBotUsers: 0,
    coordinatorFailures: 0,
    reviewsDispatched: 0,
    hasMoreCandidateOwners: candidates.hasMore,
  };

  for (const outcome of outcomes) {
    if (outcome.status === 'skipped-missing-bot') {
      summary.ownersSkippedMissingBotUsers++;
      continue;
    }

    if (outcome.status === 'failed') {
      summary.coordinatorFailures++;
      continue;
    }

    summary.ownersProcessed++;
    summary.reviewsDispatched += outcome.dispatched;
    if (outcome.dispatched === 0) {
      summary.ownersWithNoNewDispatch++;
    }
  }

  logExceptInTest('[dispatchPendingCodeReviewOwners] Drain complete', summary);
  return summary;
}
