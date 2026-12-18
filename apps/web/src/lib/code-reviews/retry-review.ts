/**
 * Restarting a code review that stopped on a failure.
 *
 * The manual retrigger and the missed-review sweep run this one sequence, so a
 * review restarted without a person cannot diverge from one restarted by hand:
 * a status compare-and-set reset, a new attempt row, a fresh pull request gate
 * check, then the dispatch that owns the retry from there.
 */

import { isLocalCodeReviewDevelopmentEnabled } from '@kilocode/web-shared/lib/config.server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { CloudAgentCodeReview } from '@kilocode/db/schema';
import type { CodeReviewTerminalReason } from '@kilocode/db/schema-types';
import { getAgentConfigForOwner, type AgentConfigRow } from '@/lib/agent-config/db/agent-configs';
import {
  getCodeReviewActionRequiredCopy,
  getCodeReviewActionRequiredState,
} from '@/lib/code-reviews/action-required';
import { isCodeReviewActionRequiredReason } from '@/lib/code-reviews/action-required-shared';
import type { Owner } from '@/lib/code-reviews/core';
import { CodeReviewPlatformSchema } from '@/lib/code-reviews/core/schemas';
import { getCodeReviewTerminalReasonCopy } from '@/lib/code-reviews/terminal-reason-copy';
import {
  createCodeReviewAttempt,
  ensureCurrentCodeReviewAttemptFromReview,
  getCodeReviewById,
  resetCodeReviewForRetry,
  updateCheckRunId,
} from '@/lib/code-reviews/db/code-reviews';
import { tryDispatchPendingReviews } from '@/lib/code-reviews/dispatch/dispatch-pending-reviews';
import {
  getManualCodeReviewConfig,
  shouldPublishCodeReviewToProvider,
} from '@/lib/code-reviews/manual-config';
import { getIntegrationById } from '@/lib/integrations/db/platform-integrations';
import { createCheckRun, updateCheckRun } from '@/lib/integrations/platforms/github/adapter';
import { resolveBuiltInGitHubAppType } from '@kilocode/db/schema-types';
import { setCommitStatus } from '@/lib/integrations/platforms/gitlab/adapter';
import { resolveGitLabCommitStatusRef } from '@/lib/integrations/platforms/gitlab/commit-status-ref';
import type { GitLabCredentialActor } from '@/lib/integrations/platforms/gitlab/credential-broker-client';
import {
  getValidGitLabProjectAccessToken,
  getValidGitLabToken,
} from '@/lib/integrations/gitlab-service';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { ensureGitLabReviewInstance, gitLabReviewInstanceMatches } from './platform/gitlab-access';

/**
 * Failure causes that cost one agent run to retry and nothing to diagnose,
 * because the same request has a real chance of finishing the next time.
 *
 * An allow-list rather than a deny-list: a retry for a cause that needs the
 * customer, a credential, or a settings change produces the same failure and
 * bills a second run. A cause added later stays out of this set until someone
 * decides it is transient.
 *
 * `repository_clone_failed` covers the clone and checkout timeouts, rate limits
 * and network faults that one attempt can hit; `repository_auth_failed` needs a
 * credential or permission change, so it stays out.
 */
const AUTOMATIC_RETRY_TERMINAL_REASON_LIST = [
  'timeout',
  'assistant_timeout',
  'assistant_unavailable',
  'assistant_unauthorized',
  'assistant_gateway_unavailable',
  'assistant_provider_disconnect',
  'upstream_error',
  'sandbox_error',
  'sandbox_connection',
  'container_shutdown',
  'workspace_capacity',
  'workspace_setup_failed',
  'runtime_startup_failed',
  'repository_clone_failed',
  'wrapper_failed',
  'delivery_failed',
  'session_import_failed',
  // A hard-expired trial is an account state that can be restored without a code
  // change. The recovery sweep reads the current entitlement before it restarts,
  // so a review that failed for this cause is retried only once the organization
  // can run again; a restart while it is still blocked spends no attempt.
  'organization_unavailable',
  // An upstream refusal is incident-scoped: the same request has a real chance
  // of finishing once the incident clears. The reason covers a managed and an
  // unattributed refusal alike, and the attempt cap bounds how many runs a
  // refusal that keeps repeating can spend.
  'assistant_unauthorized',
  // A Kilo v2 turn that cannot load the model catalog fails on a transient
  // `network` fault on the sandbox's path to the facade; the runtime already
  // marks that detail retryable, and a new attempt loads the catalog afresh.
  // The reason also covers a bounded `HTTP <status>`, schema and credential
  // detail, so the attempt cap bounds a run that keeps repeating. Code review
  // is the cohort: it has no other unattended retry.
  'model_catalog_unavailable',
] as const satisfies readonly CodeReviewTerminalReason[];

/**
 * Note on a user-driven stop: an interrupted session is persisted with status
 * `cancelled`, which this policy never retries, so it needs no entry here.
 */
export const AUTOMATIC_RETRY_TERMINAL_REASONS: ReadonlySet<string> = new Set(
  AUTOMATIC_RETRY_TERMINAL_REASON_LIST
);

/** Attempts a review may carry: its first run plus two unattended retries. */
export const AUTOMATIC_RETRY_ATTEMPT_LIMIT = 3;

/** Spend fields of one failed session's measured usage. */
export type FailedSessionUsageTotals = {
  totalTokensIn: number;
  totalTokensOut: number;
  totalCostMusd: number;
};

export const MAX_FAILED_SESSION_TOKENS_FOR_AUTO_RETRY = 100_000;
export const MAX_FAILED_SESSION_COST_MUSD_FOR_AUTO_RETRY = 200_000;

export function failedSessionTokenCount(usage: FailedSessionUsageTotals): number {
  return usage.totalTokensIn + usage.totalTokensOut;
}

/**
 * Whether one unattended retry after a failed session stays inside the spend
 * bound. The status callback and the recovery sweep both ask here, so a sweep
 * restart cannot spend past the refusal the callback would apply.
 */
export function canRetryFailedSessionUsage(usage: FailedSessionUsageTotals): boolean {
  if (usage.totalCostMusd >= MAX_FAILED_SESSION_COST_MUSD_FOR_AUTO_RETRY) {
    return false;
  }
  // A session that billed nothing spent nothing the retry cap has to protect,
  // so the token bound alone must not skip its single retry. This covers runs
  // on a free model or a run the provider rate limited before it could bill.
  if (usage.totalCostMusd === 0) {
    return true;
  }
  return failedSessionTokenCount(usage) < MAX_FAILED_SESSION_TOKENS_FOR_AUTO_RETRY;
}

/**
 * Whether the failure itself can be retried, before the attempt count is read.
 *
 * A caller that has the row can answer this without another query, so the sweep
 * pays for the attempt rows only for a review it can restart.
 */
export function isAutomaticallyRetryableFailure(
  review: Pick<CloudAgentCodeReview, 'status' | 'terminal_reason'>
): boolean {
  if (review.status !== 'failed') return false;
  const reason = review.terminal_reason;
  return reason !== null && AUTOMATIC_RETRY_TERMINAL_REASONS.has(reason);
}

/**
 * Whether a sweep may restart this review without a person deciding to.
 *
 * The attempt count is what stops a persistent fault from billing a review run
 * every sweep; the terminal reason is what stops a retry that cannot succeed.
 */
export function isAutomaticallyRetryableReview(
  review: Pick<CloudAgentCodeReview, 'status' | 'terminal_reason'>,
  attemptCount: number
): boolean {
  return isAutomaticallyRetryableFailure(review) && attemptCount < AUTOMATIC_RETRY_ATTEMPT_LIMIT;
}

export type RetryCodeReviewOutcome =
  /** The review was reset, given a new attempt, and handed to dispatch. */
  | { outcome: 'retried' }
  /** Another caller already reset this review; nothing was dispatched. */
  | { outcome: 'already_in_flight' }
  /** Another review already holds this pull request's active publisher slot. */
  | { outcome: 'active_review' }
  /** Reset and dispatched, but dispatch marked the new attempt failed. */
  | { outcome: 'still_failed'; errorMessage: string | null }
  /** The reviewer configuration cannot run this review, so nothing was reset. */
  | { outcome: 'refused'; reason: CodeReviewRetryRefusalReason };

/** Atomic guard for an unattended restart claim. */
export type CodeReviewRetryClaim = {
  /** Latest attempt the caller checked; when set, a newer attempt refuses the reset. */
  expectedLatestAttemptId?: string;
  /** Attempt count must be below this before the restart creates another. */
  attemptLimit: number;
};

export type CodeReviewRetryRefusalReason =
  /** The Code Reviewer configuration needs attention before it can run. */
  | 'action_required'
  /** The owner switched Code Reviewer off. */
  | 'reviewer_disabled'
  | 'gitlab_instance_unavailable'
  /** A manual Code Reviewer job runs only in local development. */
  | 'local_development_only'
  /** A newer push replaced this review; its head is not the pull request head. */
  | 'superseded';

/** The stored reviewer configuration row, as this module reads it. */
export type ReviewerConfigRow = AgentConfigRow | null;

/**
 * A review cancelled by the late dispatch check because its pull request was
 * closed unmerged. The same commit can be reopened, so both the webhook and a
 * manual retry restart this row instead of treating it as superseded.
 */
export function isPullRequestClosedCancellation(review: {
  status: string;
  terminal_reason: string | null | undefined;
}): boolean {
  return review.status === 'cancelled' && review.terminal_reason === 'pull_request_closed';
}

/**
 * Whether the Code Reviewer configuration allows this review to run at all.
 *
 * A restart spends an agent run and closes the pull request gate, so a review
 * whose reviewer the owner switched off, or whose configuration needs
 * attention, must not start. Both callers ask here, so a person and an
 * unattended sweep get the same answer for the same review.
 *
 * A caller that has already read the row for its own gate passes it, so one
 * restart reads the configuration once.
 */
async function getRetryRefusal(
  review: CloudAgentCodeReview,
  owner: Owner,
  knownAgentConfig?: ReviewerConfigRow
): Promise<CodeReviewRetryRefusalReason | null> {
  if (review.terminal_reason === 'superseded') return 'superseded';

  const manualConfig = getManualCodeReviewConfig(review);
  if (manualConfig?.outputMode === 'kilo' && !isLocalCodeReviewDevelopmentEnabled()) {
    return 'local_development_only';
  }
  if (manualConfig) return null;

  const agentConfig =
    knownAgentConfig === undefined
      ? await getAgentConfigForOwner(
          owner,
          'code_review',
          CodeReviewPlatformSchema.parse(review.platform)
        )
      : knownAgentConfig;
  if (getCodeReviewActionRequiredState(agentConfig)) return 'action_required';
  if (!agentConfig?.is_enabled) return 'reviewer_disabled';
  return null;
}

/**
 * Restarts a review in a retriggable state.
 *
 * The reset is a status compare-and-set: only a review still in a retriggable
 * terminal state matches, so a concurrent restart of the same review answers
 * `already_in_flight` instead of dispatching twice.
 *
 * A zero-row reset can also mean a newer push superseded the review between
 * the caller's read and this write; the re-read below tells the two apart.
 *
 * The reset can also be refused because another review already holds the pull
 * request's one active provider-publishing slot. That is reported as
 * `active_review`: the pull request is already being reviewed, so a person
 * cannot start a second review over it.
 *
 * A caller that already read the reviewer configuration for its own gate passes
 * it as `agentConfig`, so one restart reads the configuration once.
 */
export async function retryFailedCodeReview(params: {
  review: CloudAgentCodeReview;
  owner: Owner;
  retryReason: string;
  agentConfig?: ReviewerConfigRow;
  claim?: CodeReviewRetryClaim;
}): Promise<RetryCodeReviewOutcome> {
  let review = params.review;
  const { owner, retryReason, agentConfig, claim } = params;

  const refusal = await getRetryRefusal(review, owner, agentConfig);
  if (refusal !== null) {
    return { outcome: 'refused', reason: refusal };
  }

  if (review.platform === PLATFORM.GITLAB && shouldPublishCodeReviewToProvider(review)) {
    const integration = review.platform_integration_id
      ? await getIntegrationById(review.platform_integration_id)
      : null;
    const instanceUrl = integration && (await ensureGitLabReviewInstance(integration, review));
    if (!instanceUrl) return { outcome: 'refused', reason: 'gitlab_instance_unavailable' };
    if (!review.gitlab_instance_url) review = { ...review, gitlab_instance_url: instanceUrl };
  }

  const currentAttempt = await ensureCurrentCodeReviewAttemptFromReview(review);

  const reset = claim
    ? await resetCodeReviewForRetry(review.id, claim)
    : await resetCodeReviewForRetry(review.id);
  if (reset.outcome === 'active_publisher_conflict') {
    return { outcome: 'active_review' };
  }
  if (reset.count === 0) {
    // A zero-row reset races either a concurrent retrigger that already reset
    // the review or a newer push that superseded it. Re-read and report which,
    // so a person is not told a superseded review is merely in flight.
    const freshReview = await getCodeReviewById(review.id);
    if (freshReview?.terminal_reason === 'superseded') {
      return { outcome: 'refused', reason: 'superseded' };
    }
    return { outcome: 'already_in_flight' };
  }

  await createCodeReviewAttempt({
    codeReviewId: review.id,
    retryOfAttemptId: currentAttempt.id,
    retryReason,
    status: 'pending',
  });

  const actor = actorFromOwner(owner);

  try {
    await recreatePRGateCheck(review, actor);
  } catch (gateError) {
    // Non-blocking: the review still retries even if the gate check fails, and
    // a missing gate only costs the pull request a stale check.
    logExceptInTest('[retry] Failed to re-create PR gate check:', gateError);
  }

  await tryDispatchPendingReviews(owner);

  // Dispatch owns the retry from here: a worker that refuses the job marks the
  // review failed again. Reporting success would show a retry that never ran.
  const retriedReview = await getCodeReviewById(review.id);
  if (retriedReview?.status === 'failed' || retriedReview?.status === 'cancelled') {
    try {
      await finalizeRetryGateCheck(retriedReview, actor);
    } catch (gateError) {
      // Non-blocking: the stored failure is the answer the caller needs, and
      // the sweep reaches this review again on its next pass.
      logExceptInTest('[retry] Failed to close the re-created PR gate check:', gateError);
    }
    return { outcome: 'still_failed', errorMessage: retriedReview.error_message };
  }
  return { outcome: 'retried' };
}

function actorFromOwner(owner: Owner): GitLabCredentialActor {
  return owner.type === 'org'
    ? { userId: owner.userId, organizationId: owner.id }
    : { userId: owner.userId };
}

/**
 * Closes the PR gate check re-created for a retry that then did not start.
 *
 * Without this the pull request keeps a queued check that no worker will ever
 * finish, so the merge gate stays blocked on a review that already stopped. A
 * billing refusal closes the gate on its own path for either platform, and an
 * action-required cause closes it there for a provider review on GitHub, so
 * those cases are already settled; every other case is closed here with the
 * conclusion the status callback gives the same review state.
 */
async function finalizeRetryGateCheck(
  review: CloudAgentCodeReview,
  actor: GitLabCredentialActor
): Promise<void> {
  if (review.terminal_reason === 'billing') return;
  if (!shouldPublishCodeReviewToProvider(review)) return;
  if (!review.platform_integration_id) return;

  const platform = CodeReviewPlatformSchema.parse(review.platform);
  if (platform === PLATFORM.BITBUCKET) return;

  const actionRequiredReason = isCodeReviewActionRequiredReason(review.terminal_reason)
    ? review.terminal_reason
    : null;
  if (
    actionRequiredReason &&
    platform === PLATFORM.GITHUB &&
    getManualCodeReviewConfig(review) === null
  ) {
    return;
  }

  const integration = await getIntegrationById(review.platform_integration_id);
  if (!integration) return;

  const detailsUrl = `${APP_URL}/code-reviews/${review.id}`;
  const cancelled = review.status === 'cancelled';
  const terminalCopy = getCodeReviewTerminalReasonCopy(review.terminal_reason);
  const actionCopy = actionRequiredReason
    ? getCodeReviewActionRequiredCopy(actionRequiredReason)
    : null;
  const title = actionCopy
    ? actionCopy.checkTitle
    : cancelled
      ? 'Kilo Code Review cancelled'
      : (terminalCopy?.checkTitle ?? 'Kilo Code Review failed');
  const summary = actionCopy
    ? actionCopy.checkSummary
    : cancelled
      ? 'Review was cancelled.'
      : (terminalCopy?.checkSummary ?? 'Review failed.');

  if (platform === PLATFORM.GITHUB && integration.platform_installation_id) {
    const appType = resolveBuiltInGitHubAppType(integration.github_app_type);
    if (!appType || appType === 'lite') return;
    if (!review.check_run_id) return;

    const [repoOwner, repoName] = review.repo_full_name.split('/');
    await updateCheckRun(
      integration.platform_installation_id,
      repoOwner,
      repoName,
      review.check_run_id,
      {
        status: 'completed',
        conclusion: actionCopy ? 'action_required' : cancelled ? 'cancelled' : 'failure',
        detailsUrl,
        output: { title, summary },
      },
      appType
    );
    return;
  }

  if (platform === PLATFORM.GITLAB) {
    if (
      !review.gitlab_instance_url ||
      !gitLabReviewInstanceMatches(integration, review.gitlab_instance_url)
    )
      return;
    const accessToken = review.platform_project_id
      ? await getValidGitLabProjectAccessToken(integration, review.platform_project_id, actor)
      : await getValidGitLabToken(integration, actor);
    const instanceUrl = review.gitlab_instance_url;
    const ref = await resolveGitLabCommitStatusRef({
      accessToken,
      projectId: review.platform_project_id ?? review.repo_full_name,
      mergeRequestIid: review.pr_number,
      sha: review.head_sha,
      instanceUrl,
      fallbackRef: review.head_ref,
    });

    await setCommitStatus(
      accessToken,
      review.platform_project_id ?? review.repo_full_name,
      review.head_sha,
      cancelled ? 'canceled' : 'failed',
      { targetUrl: detailsUrl, description: summary, ref },
      instanceUrl
    );
  }
}

/**
 * Re-creates the PR gate check (GitHub Check Run / GitLab commit status)
 * after a review has been reset for retry. Without this, `updatePRGateCheck()`
 * would be a no-op for all subsequent status callbacks because `check_run_id`
 * was cleared during reset.
 */
async function recreatePRGateCheck(review: CloudAgentCodeReview, actor: GitLabCredentialActor) {
  const platform = CodeReviewPlatformSchema.parse(review.platform);
  if (!shouldPublishCodeReviewToProvider(review)) return;
  if (platform === PLATFORM.BITBUCKET || !review.platform_integration_id) return;

  const integration = await getIntegrationById(review.platform_integration_id);
  if (!integration) return;

  const detailsUrl = `${APP_URL}/code-reviews/${review.id}`;

  if (platform === PLATFORM.GITHUB && integration.platform_installation_id) {
    const appType = resolveBuiltInGitHubAppType(integration.github_app_type);
    if (!appType || appType === 'lite') return;

    const [repoOwner, repoName] = review.repo_full_name.split('/');
    const checkRunId = await createCheckRun(
      integration.platform_installation_id,
      repoOwner,
      repoName,
      review.head_sha,
      {
        detailsUrl,
        output: { title: 'Kilo Code Review queued', summary: 'Waiting for a review slot...' },
      },
      appType
    );
    try {
      await updateCheckRunId(review.id, checkRunId);
    } catch (dbError) {
      // Cancel the orphaned check run so it doesn't block merging
      try {
        await updateCheckRun(
          integration.platform_installation_id,
          repoOwner,
          repoName,
          checkRunId,
          { status: 'completed', conclusion: 'cancelled' },
          appType
        );
        logExceptInTest(
          `[retry] Cancelled orphaned check run ${checkRunId} for ${review.repo_full_name}#${review.pr_number}`
        );
      } catch (cancelError) {
        logExceptInTest('[retry] Failed to cancel orphaned check run:', cancelError);
      }
      throw dbError;
    }
    logExceptInTest(
      `[retry] Created check run ${checkRunId} for ${review.repo_full_name}#${review.pr_number}`
    );
    return;
  }

  if (platform === PLATFORM.GITLAB) {
    if (
      !review.gitlab_instance_url ||
      !gitLabReviewInstanceMatches(integration, review.gitlab_instance_url)
    )
      return;
    const accessToken = review.platform_project_id
      ? await getValidGitLabProjectAccessToken(integration, review.platform_project_id, actor)
      : await getValidGitLabToken(integration, actor);
    const instanceUrl = review.gitlab_instance_url;
    const ref = await resolveGitLabCommitStatusRef({
      accessToken,
      projectId: review.platform_project_id ?? review.repo_full_name,
      mergeRequestIid: review.pr_number,
      sha: review.head_sha,
      instanceUrl,
      fallbackRef: review.head_ref,
    });

    await setCommitStatus(
      accessToken,
      review.platform_project_id ?? review.repo_full_name,
      review.head_sha,
      'pending',
      { targetUrl: detailsUrl, description: 'Kilo Code Review queued', ref },
      instanceUrl
    );
    logExceptInTest(
      `[retry] Set commit status 'pending' on ${review.repo_full_name}!${review.pr_number}`
    );
  }
}
