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
 * platform, an inconclusive provider response or a failed read answers
 * `unknown`, and the caller dispatches. A check that cannot answer must never
 * become a new way for a review to stay pending.
 *
 * Only a row this run reserved from `pending` is checked. A row recovered from
 * `queued` may already have reached the worker after a dispatch timeout; that
 * path re-dispatches the same attempt and must not become a provider-side
 * cancellation.
 */

import { CODE_REVIEW_CANCELLATION_MESSAGES } from '@kilocode/app-shared/code-review';
import type { CloudAgentCodeReview, PlatformIntegration } from '@kilocode/db/schema';
import { captureException } from '@sentry/nextjs';
import { fetchPullRequestByNumber } from '@/lib/integrations/platforms/github/adapter';
import type { GitHubAppType } from '@/lib/integrations/platforms/github/app-selector';
import { fetchGitLabMergeRequest } from '@/lib/integrations/platforms/gitlab/adapter';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { cancelReservedQueuedReview, releaseQueuedReviewClaim } from '../db/code-reviews';
import { closeReviewProviderGate, type ReviewGateClosure } from '../provider-gate';
import { resolveReviewProviderIntegration } from '../provider-integration';
import { ensureGitLabReviewInstance, resolveGitLabAccessToken } from '../platform/gitlab-access';
import { CRON_PENDING_CODE_REVIEW_MIN_AGE_MINUTES } from './dispatch-constants';
import type { Owner } from '../core';

export type LateReviewHeadStatus =
  | { status: 'current' }
  | { status: 'unknown' }
  | { status: 'stale'; reason: 'head-moved' | 'merged' | 'pull-request-closed' };

type LateReviewReservation = {
  review: CloudAgentCodeReview;
  dispatchReservationId: string;
  /** False for a row recovered from `queued`; that path keeps its old behavior. */
  reservedFromPending: boolean;
};

type StaleHeadReason = Extract<LateReviewHeadStatus, { status: 'stale' }>['reason'];
type PullRequestLifecycle = 'open' | 'merged' | 'closed' | 'inconclusive';

const STALE_LATE_REVIEW_MESSAGES: Record<StaleHeadReason, string> = {
  'head-moved': CODE_REVIEW_CANCELLATION_MESSAGES.supersededByNewPush,
  merged: CODE_REVIEW_CANCELLATION_MESSAGES.pullRequestMerged,
  'pull-request-closed': CODE_REVIEW_CANCELLATION_MESSAGES.pullRequestClosed,
};

/**
 * A merged pull request is irreversible and stays superseded. An unmerged
 * closed pull request can be reopened at the same commit, so its cancellation
 * is a restartable outcome rather than supersession.
 */
const STALE_LATE_REVIEW_TERMINAL_REASONS: Record<
  StaleHeadReason,
  'superseded' | 'pull_request_closed'
> = {
  'head-moved': 'superseded',
  merged: 'superseded',
  'pull-request-closed': 'pull_request_closed',
};

const STALE_LATE_REVIEW_GATE_CLOSURES: Record<StaleHeadReason, ReviewGateClosure> = {
  'head-moved': {
    checkConclusion: 'cancelled',
    checkTitle: 'Kilo Code Review superseded',
    summary: 'A newer commit was pushed; this review was cancelled.',
  },
  merged: {
    checkConclusion: 'cancelled',
    checkTitle: 'Kilo Code Review cancelled',
    summary: 'The pull request was merged; this review was cancelled.',
  },
  'pull-request-closed': {
    checkConclusion: 'cancelled',
    checkTitle: 'Kilo Code Review cancelled',
    summary:
      'The pull request was closed before this review started. Reopen it to review this commit.',
  },
};

function normalizeHeadSha(headSha: string | null | undefined): string | null {
  if (typeof headSha !== 'string') return null;
  const trimmed = headSha.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/** Rows younger than the inline-dispatch window still belong to their event. */
function isPastInlineDispatchWindow(review: CloudAgentCodeReview): boolean {
  const createdAtMs = Date.parse(review.created_at);
  if (!Number.isFinite(createdAtMs)) return false;
  return Date.now() - createdAtMs >= CRON_PENDING_CODE_REVIEW_MIN_AGE_MINUTES * 60_000;
}

function classifyReviewHead(params: {
  expectedHeadSha: string;
  currentHeadSha: string | null | undefined;
  lifecycle: PullRequestLifecycle;
}): LateReviewHeadStatus {
  if (params.lifecycle === 'inconclusive') return { status: 'unknown' };
  // The pull request lifecycle decides the cancellation outcome even when the
  // head also moved: a closed unmerged row must stay restartable, and a merged
  // row must keep the merge copy.
  if (params.lifecycle === 'merged') {
    return { status: 'stale', reason: 'merged' };
  }
  if (params.lifecycle === 'closed') {
    return { status: 'stale', reason: 'pull-request-closed' };
  }
  const expectedHeadSha = normalizeHeadSha(params.expectedHeadSha);
  const currentHeadSha = normalizeHeadSha(params.currentHeadSha);
  if (expectedHeadSha === null || currentHeadSha === null) return { status: 'unknown' };
  if (expectedHeadSha !== currentHeadSha) {
    return { status: 'stale', reason: 'head-moved' };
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
    expectedIntegrationId: integration.id,
    purpose: integration.github_connection_role === 'agent_only' ? 'code_review' : 'workflow',
    // A hung read must not stall the owner's batch; a timeout answers unknown.
    signal: AbortSignal.timeout(10_000),
  });
  if (!pullRequest) return { status: 'unknown' };

  const lifecycle: PullRequestLifecycle =
    pullRequest.state === 'merged'
      ? 'merged'
      : pullRequest.state === 'closed'
        ? 'closed'
        : pullRequest.state === 'open' || pullRequest.state === 'draft'
          ? 'open'
          : 'inconclusive';

  return classifyReviewHead({
    expectedHeadSha: review.head_sha,
    currentHeadSha: pullRequest.headSha,
    lifecycle,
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

  // `locked` means GitLab is merging the request, not that it finished, and an
  // unknown state cannot prove either outcome. Both stay inconclusive.
  const lifecycle: PullRequestLifecycle =
    mergeRequest.state === 'merged'
      ? 'merged'
      : mergeRequest.state === 'closed'
        ? 'closed'
        : mergeRequest.state === 'opened'
          ? 'open'
          : 'inconclusive';

  return classifyReviewHead({
    expectedHeadSha: review.head_sha,
    currentHeadSha: mergeRequest.sha,
    lifecycle,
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

/**
 * Cancel one row that was found stale, but only while it still holds this
 * run's reservation at the checked head. A merge-head webhook can move the row
 * to a new head while the provider read is in flight; the moved row is the one
 * that covers the current head.
 *
 * When the guarded write does not match, the claim is released back to
 * `pending` so the next run reads the row's new head. The same release runs
 * after a failed write: a row left `queued` with a spent claim would be
 * recovered by the stale-queued path, which skips this check on purpose.
 */
async function cancelStaleLateReservation(
  reservation: LateReviewReservation,
  reason: StaleHeadReason
): Promise<boolean> {
  const { review, dispatchReservationId } = reservation;
  try {
    const cancelled = await cancelReservedQueuedReview({
      reviewId: review.id,
      dispatchReservationId,
      headSha: review.head_sha,
      errorMessage: STALE_LATE_REVIEW_MESSAGES[reason],
      terminalReason: STALE_LATE_REVIEW_TERMINAL_REASONS[reason],
    });
    if (cancelled) return true;
  } catch (error) {
    logStaleLateReviewFailure(review, 'cancel_write', error);
    captureException(error, {
      tags: { operation: 'cancel-stale-late-review' },
      extra: { reviewId: review.id, platform: review.platform },
    });
  }

  try {
    await releaseQueuedReviewClaim(review.id, dispatchReservationId);
  } catch (error) {
    logStaleLateReviewFailure(review, 'release_claim', error);
    captureException(error, {
      tags: { operation: 'release-stale-late-review' },
      extra: { reviewId: review.id, platform: review.platform },
    });
  }
  return false;
}

/**
 * One structured line per failure after a stale verdict, so the write that did
 * not land is countable without reading provider or database error text.
 */
function logStaleLateReviewFailure(
  review: CloudAgentCodeReview,
  failure: 'cancel_write' | 'release_claim',
  error: unknown
): void {
  logExceptInTest(
    JSON.stringify({
      event: 'code_review.late_review_cancel_failed',
      reviewId: review.id,
      platform: review.platform,
      failure,
      errorName: error instanceof Error ? error.name : typeof error,
    })
  );
}

async function closeStaleLateReviewGate(
  review: CloudAgentCodeReview,
  reason: StaleHeadReason
): Promise<void> {
  try {
    await closeReviewProviderGate(review, STALE_LATE_REVIEW_GATE_CLOSURES[reason]);
  } catch {
    // The review is already terminal, so a provider update failure has no
    // retry path. Log one stable event without the provider's error text.
    logExceptInTest(
      JSON.stringify({
        event: 'code_review.late_review_gate_close_failed',
        reviewId: review.id,
        platform: review.platform,
      })
    );
  }
}

/**
 * Cancel reserved reviews whose pull request moved on, and return the rest.
 *
 * Any caller that wakes a pending row at least 60 minutes old runs this. The
 * cron drain can dispatch such a row long after its pull request changed, and
 * an inline event for another review can wake the same row. Fresh rows and rows
 * recovered from `queued` pass through untouched. A cancelled row gets no
 * worker call and no dispatch outcome, and its provider gate is closed so a
 * pull request does not keep a spinning check.
 */
export async function dropStaleLateReservations<T extends LateReviewReservation>(
  reservations: T[],
  owner: Owner
): Promise<T[]> {
  const checked = reservations.filter(
    reservation => reservation.reservedFromPending && isPastInlineDispatchWindow(reservation.review)
  );
  if (checked.length === 0) {
    return reservations;
  }

  const checks = await Promise.all(
    checked.map(async reservation => ({
      reservation,
      headStatus: await readLateReviewHeadStatus(reservation.review, owner),
    }))
  );

  for (const check of checks) {
    if (check.headStatus.status !== 'unknown') continue;
    // Countable per review: the head check was inconclusive. This is not a
    // dispatch count; `code_review.dispatch_outcome` counts successful
    // dispatches.
    logExceptInTest(
      JSON.stringify({
        event: 'code_review.late_review_head_unknown',
        reviewId: check.reservation.review.id,
        platform: check.reservation.review.platform,
      })
    );
  }

  const stale = checks.flatMap(check =>
    check.headStatus.status === 'stale'
      ? [{ reservation: check.reservation, reason: check.headStatus.reason }]
      : []
  );
  if (stale.length === 0) {
    return reservations;
  }

  const cancelled: Array<{ review: CloudAgentCodeReview; reason: StaleHeadReason }> = [];
  for (const entry of stale) {
    if (await cancelStaleLateReservation(entry.reservation, entry.reason)) {
      cancelled.push({ review: entry.reservation.review, reason: entry.reason });
    }
  }

  for (const entry of cancelled) {
    await closeStaleLateReviewGate(entry.review, entry.reason);
  }

  logExceptInTest('[lateReviewHeadStatus] Skipped stale late reviews', {
    owner,
    count: stale.length,
    cancelled: cancelled.length,
    headMoved: stale.filter(entry => entry.reason === 'head-moved').length,
    merged: stale.filter(entry => entry.reason === 'merged').length,
    pullRequestClosed: stale.filter(entry => entry.reason === 'pull-request-closed').length,
  });

  const staleReviewIds = new Set(stale.map(entry => entry.reservation.review.id));
  return reservations.filter(reservation => !staleReviewIds.has(reservation.review.id));
}
