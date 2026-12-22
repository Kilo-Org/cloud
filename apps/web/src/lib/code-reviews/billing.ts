/**
 * Customer-facing billing failure handling for Code Reviewer.
 *
 * One source of truth for the copy and the provider side effects of a review
 * that cannot run because its paying account has insufficient credits. The
 * code-review status callback and the dispatch admission gate both use it, so a
 * review refused before dispatch and one refused by the worker report the same
 * outcome.
 */

import { captureException } from '@sentry/nextjs';
import type { CloudAgentCodeReview, PlatformIntegration } from '@kilocode/db/schema';
import { CLAUDE_BILLING_RECONNECT_MESSAGE } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/routing';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  createPRComment,
  hasPRCommentWithMarker,
  updateCheckRun,
  type GitHubInstallationClientScope,
} from '@/lib/integrations/platforms/github/adapter';
import { resolveReviewProviderIntegration, reviewOwnerScope } from './provider-integration';
import {
  createMRNote,
  hasMRNoteWithMarker,
  setCommitStatus,
} from '@/lib/integrations/platforms/gitlab/adapter';
import {
  ensureGitLabReviewInstance,
  getGitLabInstanceUrl,
  resolveGitLabAccessToken,
} from './platform/gitlab-access';
import { resolveGitLabCommitStatusRef } from '@/lib/integrations/platforms/gitlab/commit-status-ref';

/** Identifies the billing notice comment Kilo posts on a pull request. */
export const CODE_REVIEW_BILLING_NOTICE_MARKER = '<!-- kilo-billing-notice -->';

/** User-facing reason stored on the review and shown in the app. */
export const CODE_REVIEW_BILLING_FAILURE_MESSAGE =
  'Kilo Code Review could not run because the account has insufficient credits. ' +
  'Add credits or choose a model that costs nothing, then re-run the review.';

/** GitHub check run title for a review refused for insufficient credits. */
export const CODE_REVIEW_BILLING_CHECK_TITLE = 'Insufficient credits to run review';

/** GitHub check run summary and GitLab commit status description. */
export const CODE_REVIEW_BILLING_CHECK_SUMMARY =
  'Review could not start because the account has insufficient credits.';

/**
 * User-facing reason stored on a review whose organization must link its Claude
 * billing again. Adding credits does not fix this state, so the copy names the
 * link and the person who can perform it.
 */
export const CODE_REVIEW_RECONNECT_FAILURE_MESSAGE = `${CLAUDE_BILLING_RECONNECT_MESSAGE} An organization owner must link Claude billing again, then re-run the review.`;

/** GitHub check run title for a review that waits on a Claude billing link. */
export const CODE_REVIEW_RECONNECT_CHECK_TITLE = 'Link Claude billing again to run this review';

/** GitHub check run summary and GitLab commit status description. */
export const CODE_REVIEW_RECONNECT_CHECK_SUMMARY =
  'Review could not start because the organization must link Claude billing again.';

const CODE_REVIEW_BILLING_NOTICE_BODY = `${CODE_REVIEW_BILLING_NOTICE_MARKER}
**Kilo Code Review could not run — your account is out of credits.**

[Add credits](https://app.kilo.ai/) or [switch to a free model](https://app.kilo.ai/code-reviews) to enable reviews on this change.`;

type BillingNoticeReview = Pick<
  CloudAgentCodeReview,
  'platform' | 'repo_full_name' | 'pr_number' | 'platform_project_id' | 'gitlab_instance_url'
>;

/**
 * Post the billing notice on the pull request or merge request, unless an
 * earlier attempt already left one. Returns whether a comment was created.
 */
export async function postCodeReviewBillingNotice(
  review: BillingNoticeReview,
  integration: PlatformIntegration,
  options: {
    gitlabAccessToken?: string;
    clientScope?: GitHubInstallationClientScope;
  } = {}
): Promise<boolean> {
  if (review.platform === PLATFORM.GITHUB) {
    if (!integration.platform_installation_id) return false;
    const [repoOwner, repoName] = review.repo_full_name.split('/');
    const appType = integration.github_app_type ?? 'standard';
    const purpose =
      integration.github_connection_role === 'agent_only' ? 'code_review' : 'workflow';
    const alreadyPosted = options.clientScope
      ? await hasPRCommentWithMarker(
          integration.platform_installation_id,
          repoOwner,
          repoName,
          review.pr_number,
          CODE_REVIEW_BILLING_NOTICE_MARKER,
          appType,
          integration.id,
          purpose,
          options.clientScope
        )
      : await hasPRCommentWithMarker(
          integration.platform_installation_id,
          repoOwner,
          repoName,
          review.pr_number,
          CODE_REVIEW_BILLING_NOTICE_MARKER,
          appType,
          integration.id,
          purpose
        );
    if (alreadyPosted) return false;

    if (options.clientScope) {
      await createPRComment(
        integration.platform_installation_id,
        repoOwner,
        repoName,
        review.pr_number,
        CODE_REVIEW_BILLING_NOTICE_BODY,
        appType,
        integration.id,
        purpose,
        options.clientScope
      );
    } else {
      await createPRComment(
        integration.platform_installation_id,
        repoOwner,
        repoName,
        review.pr_number,
        CODE_REVIEW_BILLING_NOTICE_BODY,
        appType,
        integration.id,
        purpose
      );
    }
    logExceptInTest(
      `[code-review-billing] Posted billing notice on ${review.repo_full_name}#${review.pr_number}`
    );
    return true;
  }

  if (review.platform === PLATFORM.GITLAB) {
    const instanceUrl = getGitLabInstanceUrl(integration);
    const accessToken =
      options.gitlabAccessToken ??
      (await resolveGitLabAccessToken(
        integration,
        review.platform_project_id,
        review.gitlab_instance_url
      ));
    const alreadyPosted = await hasMRNoteWithMarker(
      accessToken,
      review.repo_full_name,
      review.pr_number,
      CODE_REVIEW_BILLING_NOTICE_MARKER,
      instanceUrl
    );
    if (alreadyPosted) return false;

    await createMRNote(
      accessToken,
      review.repo_full_name,
      review.pr_number,
      CODE_REVIEW_BILLING_NOTICE_BODY,
      instanceUrl
    );
    logExceptInTest(
      `[code-review-billing] Posted billing notice on GitLab MR ${review.repo_full_name}!${review.pr_number}`
    );
    return true;
  }

  return false;
}

/** The check-run and commit-status copy that explains a provider refusal. */
type ProviderGateCopy = { title: string; summary: string };

const BILLING_GATE_COPY: ProviderGateCopy = {
  title: CODE_REVIEW_BILLING_CHECK_TITLE,
  summary: CODE_REVIEW_BILLING_CHECK_SUMMARY,
};

const RECONNECT_GATE_COPY: ProviderGateCopy = {
  title: CODE_REVIEW_RECONNECT_CHECK_TITLE,
  summary: CODE_REVIEW_RECONNECT_CHECK_SUMMARY,
};

async function closeProviderGate(
  review: CloudAgentCodeReview,
  integration: PlatformIntegration,
  gate: ProviderGateCopy
): Promise<void> {
  const detailsUrl = `${APP_URL}/code-reviews/${review.id}`;

  if (review.platform === PLATFORM.GITHUB) {
    if (!review.check_run_id || !integration.platform_installation_id) return;
    const [repoOwner, repoName] = review.repo_full_name.split('/');
    const purpose =
      integration.github_connection_role === 'agent_only' ? 'code_review' : 'workflow';
    await updateCheckRun(
      integration.platform_installation_id,
      repoOwner,
      repoName,
      review.check_run_id,
      {
        status: 'completed',
        conclusion: 'action_required',
        detailsUrl,
        output: {
          title: gate.title,
          summary: gate.summary,
        },
      },
      integration.github_app_type ?? 'standard',
      integration.id,
      purpose
    );
    return;
  }

  if (review.platform === PLATFORM.GITLAB) {
    const accessToken = await resolveGitLabAccessToken(
      integration,
      review.platform_project_id,
      review.gitlab_instance_url
    );
    const instanceUrl = getGitLabInstanceUrl(integration);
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
      'failed',
      { targetUrl: detailsUrl, description: gate.title, ref },
      instanceUrl
    );
  }
}

/**
 * Record a provider refusal without throwing: close the gate (GitHub check /
 * GitLab commit status) with the refusal copy and, when the refusal has one,
 * post the pull-request notice. Provider failures are logged and captured so a
 * review that is already terminal still reports cleanly.
 */
async function finalizeProviderFailure(
  review: CloudAgentCodeReview,
  tag: string,
  gate: ProviderGateCopy,
  notice: boolean
): Promise<void> {
  if (!review.platform_integration_id) return;

  const owner = reviewOwnerScope(review);
  if (!owner) return;

  let integration: PlatformIntegration | null = null;
  try {
    integration = await resolveReviewProviderIntegration(review, owner);
  } catch (error) {
    errorExceptInTest(`[${tag}] Failed to load integration`, {
      reviewId: review.id,
      error,
    });
  }
  if (!integration) return;

  let providerReview = review;
  try {
    if (review.platform === PLATFORM.GITLAB) {
      const instanceUrl = await ensureGitLabReviewInstance(integration, review);
      if (!instanceUrl) return;
      if (!review.gitlab_instance_url)
        providerReview = { ...review, gitlab_instance_url: instanceUrl };
    }
    await closeProviderGate(providerReview, integration, gate);
  } catch (error) {
    errorExceptInTest(`[${tag}] Failed to close provider gate`, {
      reviewId: review.id,
      error,
    });
    captureException(error, {
      tags: { operation: `${tag}-close-provider-gate` },
      extra: { reviewId: review.id },
    });
  }

  if (!notice) return;

  try {
    await postCodeReviewBillingNotice(providerReview, integration);
  } catch (error) {
    errorExceptInTest(`[${tag}] Failed to post billing notice`, {
      reviewId: review.id,
      error,
    });
    captureException(error, {
      tags: { operation: `${tag}-post-notice` },
      extra: { reviewId: review.id },
    });
  }
}

/**
 * Record a billing failure on the provider: close the gate and post the notice.
 */
export async function finalizeCodeReviewBillingFailure(
  review: CloudAgentCodeReview
): Promise<void> {
  await finalizeProviderFailure(review, 'code-review-billing', BILLING_GATE_COPY, true);
}

/**
 * Record a review that waits on an organization's Claude billing link.
 * The gate names the link requirement. No pull-request notice is posted:
 * the billing notice names credits, and the check run and the stored review
 * message already explain the refusal.
 */
export async function finalizeCodeReviewReconnectFailure(
  review: CloudAgentCodeReview
): Promise<void> {
  await finalizeProviderFailure(review, 'code-review-reconnect', RECONNECT_GATE_COPY, false);
}
