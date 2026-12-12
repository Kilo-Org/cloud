/**
 * Whether a pending review still matches the pull request it was created for.
 *
 * The scheduled drain reconsideres a pending review at any age once it is past
 * its inline-dispatch window, so a row can outlive the commit it was created
 * for. Dispatching it would review code the pull request no longer carries,
 * and for a merged or closed pull request it would publish a review nobody is
 * waiting for. The drain reads the provider once per row, immediately before it
 * dispatches.
 *
 * The check is best effort by contract: a missing integration, an unsupported
 * platform, or a failed provider read answers `unknown`, and the caller
 * dispatches. A check that cannot answer must never become a new way for a
 * review to stay pending.
 */

import type { CloudAgentCodeReview, PlatformIntegration } from '@kilocode/db/schema';
import { captureException } from '@sentry/nextjs';
import { fetchPullRequestByNumber } from '@/lib/integrations/platforms/github/adapter';
import type { GitHubAppType } from '@/lib/integrations/platforms/github/app-selector';
import { fetchGitLabMergeRequest } from '@/lib/integrations/platforms/gitlab/adapter';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { cancelActiveCodeReviewsById } from '../db/code-reviews';
import { resolveReviewProviderIntegration } from '../provider-integration';
import { ensureGitLabReviewInstance, resolveGitLabAccessToken } from '../platform/gitlab-access';
import type { Owner } from '../core';

export type LateReviewHeadStatus =
  | { status: 'current' }
  | { status: 'unknown' }
  | { status: 'stale'; reason: 'head-moved' | 'pull-request-closed' };

function classifyReviewHead(params: {
  expectedHeadSha: string;
  currentHeadSha: string;
  pullRequestClosed: boolean;
}): LateReviewHeadStatus {
  if (params.expectedHeadSha !== params.currentHeadSha) {
    return { status: 'stale', reason: 'head-moved' };
  }
  if (params.pullRequestClosed) {
    return { status: 'stale', reason: 'pull-request-closed' };
  }
  return { status: 'current' };
}

async function readGitHubHeadStatus(
  review: CloudAgentCodeReview,
  integration: PlatformIntegration
): Promise<LateReviewHeadStatus> {
  if (!integration.platform_installation_id) return { status: 'unknown' };

  const [repoOwner, repoName, extra] = review.repo_full_name.split('/');
  if (!repoOwner || !repoName || extra !== undefined) return { status: 'unknown' };

  const installationId = Number(integration.platform_installation_id);
  if (!Number.isInteger(installationId) || installationId <= 0) return { status: 'unknown' };

  const pullRequest = await fetchPullRequestByNumber({
    installationId,
    owner: repoOwner,
    repo: repoName,
    number: review.pr_number,
    appType: (integration.github_app_type ?? 'standard') as GitHubAppType,
  });
  if (!pullRequest) return { status: 'unknown' };

  return classifyReviewHead({
    expectedHeadSha: review.head_sha,
    currentHeadSha: pullRequest.headSha,
    pullRequestClosed: pullRequest.state === 'closed' || pullRequest.state === 'merged',
  });
}

async function readGitLabHeadStatus(
  review: CloudAgentCodeReview,
  integration: PlatformIntegration
): Promise<LateReviewHeadStatus> {
  const instanceUrl = await ensureGitLabReviewInstance(integration, review);
  if (!instanceUrl) return { status: 'unknown' };

  const accessToken = await resolveGitLabAccessToken(
    integration,
    review.platform_project_id,
    instanceUrl
  );
  const mergeRequest = await fetchGitLabMergeRequest({
    accessToken,
    projectId: review.platform_project_id ?? review.repo_full_name,
    mrIid: review.pr_number,
    instanceUrl,
  });

  return classifyReviewHead({
    expectedHeadSha: review.head_sha,
    currentHeadSha: mergeRequest.sha,
    pullRequestClosed: mergeRequest.state !== 'opened',
  });
}

export async function readLateReviewHeadStatus(
  review: CloudAgentCodeReview,
  owner: Owner
): Promise<LateReviewHeadStatus> {
  try {
    const integration = await resolveReviewProviderIntegration(review, owner);
    if (!integration) return { status: 'unknown' };

    if (review.platform === PLATFORM.GITHUB) {
      return await readGitHubHeadStatus(review, integration);
    }
    if (review.platform === PLATFORM.GITLAB) {
      return await readGitLabHeadStatus(review, integration);
    }
    return { status: 'unknown' };
  } catch (error) {
    logExceptInTest('[lateReviewHeadStatus] Could not confirm the pull request head', {
      reviewId: review.id,
      platform: review.platform,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return { status: 'unknown' };
  }
}

const STALE_LATE_REVIEW_MESSAGES = {
  'head-moved': 'Superseded by new push',
  'pull-request-closed': 'Pull request is no longer open',
} as const;

/**
 * Cancel reserved reviews whose pull request moved on, and return the rest.
 *
 * Only the scheduled drain calls this: it can dispatch a review long after its
 * pull request changed, while an inline dispatch follows an event for the same
 * head. The rows are already reserved, so a row cancelled here gets no worker
 * call and no dispatch outcome. A failed cancellation keeps the row out of this
 * run and leaves it queued for stale-queued recovery, which runs this check
 * again.
 */
export async function dropStaleLateReservations<T extends { review: CloudAgentCodeReview }>(
  reservations: T[],
  owner: Owner
): Promise<T[]> {
  const checks = await Promise.all(
    reservations.map(async reservation => ({
      reservation,
      headStatus: await readLateReviewHeadStatus(reservation.review, owner),
    }))
  );

  const stale = checks.flatMap(check =>
    check.headStatus.status === 'stale'
      ? [{ reservation: check.reservation, reason: check.headStatus.reason }]
      : []
  );
  if (stale.length === 0) {
    return reservations;
  }

  for (const reason of new Set(stale.map(entry => entry.reason))) {
    const reviewIds = stale
      .filter(entry => entry.reason === reason)
      .map(entry => entry.reservation.review.id);
    try {
      await cancelActiveCodeReviewsById(reviewIds, STALE_LATE_REVIEW_MESSAGES[reason]);
    } catch (error) {
      errorExceptInTest('[lateReviewHeadStatus] Failed to cancel a stale late review', {
        owner,
        reviewIds,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      captureException(error, {
        tags: { operation: 'cancel-stale-late-review' },
        extra: { owner, reviewIds },
      });
    }
  }

  logExceptInTest('[lateReviewHeadStatus] Skipped stale late reviews', {
    owner,
    count: stale.length,
    headMoved: stale.filter(entry => entry.reason === 'head-moved').length,
    pullRequestClosed: stale.filter(entry => entry.reason === 'pull-request-closed').length,
  });

  return checks
    .filter(check => check.headStatus.status !== 'stale')
    .map(check => check.reservation);
}
