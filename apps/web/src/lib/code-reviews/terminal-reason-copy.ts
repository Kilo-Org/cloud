/**
 * Customer-facing copy for terminal reasons that need something friendlier than
 * the raw `error_message`.
 *
 * Deliberately narrow. Most failures either have nothing useful to say to the
 * customer or are already handled by the action-required path, which owns its
 * own copy AND disables Code Reviewer. This map is the opposite: it is
 * notification only and changes no behaviour.
 *
 * A reason belongs here only when we can state the cause accurately. Notably
 * `assistant_rate_limited_managed` is absent: it means the request used Kilo's
 * provider credentials, which currently conflates our upstream quota running out
 * with our own abuse rules throttling the request. Those mean different things
 * to a customer, so until they can be told apart it keeps the generic message
 * rather than getting a sentence that would be wrong half the time.
 *
 * The model-limitation reasons (output limit, context limit, content filter,
 * structured output) are included: the cause is exact, none of it is our
 * infrastructure, and each has a clear customer remedy (change the model or
 * settings and re-run). Without copy these fail with a generic check title and
 * no notice on the pull request.
 */

import type { CodeReviewTerminalReason } from '@kilocode/db/schema-types';
import {
  REVIEW_SUMMARY_MARKER,
  REVIEW_SUMMARY_MISSING_MARKER,
} from '@kilocode/app-shared/code-review';
import { getGitLabIntegrationHref } from './action-required-shared';

export type CodeReviewTerminalReasonRecovery = {
  href: string;
  label: string;
};

export type CodeReviewTerminalReasonCopy = {
  /** Replaces the default "Error" label in the app. */
  label: string;
  /** Shown in place of the raw error_message. */
  message: string;
  /** GitHub check run title. Kept short; GitHub truncates aggressively. */
  checkTitle: string;
  /** GitHub check run summary and the GitLab commit status description. */
  checkSummary: string;
  /**
   * Markdown written into the PR summary comment in place of a review, so the
   * run's outcome is recorded in the thread rather than only in the checks tab.
   *
   * MUST start with the canonical review-summary marker: that is how the summary
   * comment is located for update, and writing a body without it would orphan
   * the existing comment and create a duplicate on the next run.
   *
   * Because this is published to the pull request, which may be a public
   * repository, it must never interpolate a raw `error_message`. Each entry is
   * a deliberate, reviewed sentence.
   */
  summaryBody: string;
  /** Optional code-reviews settings link shown next to the retry action. */
  recovery?: CodeReviewTerminalReasonRecovery;
};

export type CodeReviewTerminalReasonCopyContext = {
  platform?: string | null;
  organizationId?: string | null;
};

/**
 * Fixed subtype marker carried by the "summary not published" notice.
 *
 * The notice keeps the canonical marker so a later run can find and replace it
 * in place, but this subtype lets the GitLab publication verifier exclude the
 * notice from the current summary section instead of reading it as a published
 * summary. It is intentionally a fixed string that cannot prove a later
 * publication; the verifier checks the current summary section, never the
 * notice embedded in collapsed prior-summary history.
 */
export const REVIEW_SUMMARY_NOT_PUBLISHED_MARKER = REVIEW_SUMMARY_MISSING_MARKER;

/**
 * A Map rather than an object literal. Callers pass the raw `terminal_reason`
 * column, so a value of 'constructor' or '__proto__' would resolve an inherited
 * Object.prototype member on an object literal. That value is truthy, defeating
 * the null fallback and returning a function where copy is expected. Map keys
 * have no prototype chain.
 */
const COPY_BY_TERMINAL_REASON = new Map<CodeReviewTerminalReason, CodeReviewTerminalReasonCopy>([
  [
    'assistant_invalid_request_byok',
    {
      label: 'Provider rejected request',
      message: 'Your provider rejected the request. Check your provider account and settings.',
      checkTitle: 'Kilo Code Review request rejected by your provider',
      checkSummary: 'Your provider rejected the request. Check your provider account and settings.',
      summaryBody: `${REVIEW_SUMMARY_MARKER}
## Code Review Summary

**This review did not finish.** Your provider rejected the request. Check your
provider account and settings, then re-run the review. Kilo does not retry
automatically. Any inline comments below are from an earlier review.`,
    },
  ],
  [
    'assistant_output_limit',
    {
      label: 'Output limit reached',
      message: 'The model reached its output limit before finishing the review.',
      checkTitle: 'Kilo Code Review hit the output limit',
      checkSummary:
        'The model reached its output limit before finishing the review, so no complete review was produced.',
      summaryBody: `${REVIEW_SUMMARY_MARKER}
## Code Review Summary

**This review did not finish.** The model reached its output limit before it
could write the review — a reasoning model can spend the whole budget thinking.
Re-run the review, or lower the model's thinking effort, and it should get
further. Any inline comments below are from an earlier review.`,
    },
  ],
  [
    'assistant_context_limit',
    {
      label: 'Context limit reached',
      message: "The review exceeded the model's context window.",
      checkTitle: 'Kilo Code Review exceeded the context window',
      checkSummary:
        "The review needed more context than the model's context window allows, so the model could not finish reading the change.",
      summaryBody: `${REVIEW_SUMMARY_MARKER}
## Code Review Summary

**This review did not finish.** The review needed more context than the model's
context window allows, so the model could not finish reading the change. Try a
model with a larger context window, or split the change into smaller pull
requests. Any inline comments below are from an earlier review.`,
    },
  ],
  [
    'assistant_content_filter',
    {
      label: 'Blocked by content filter',
      message: "The model provider's content filter blocked the review.",
      checkTitle: 'Kilo Code Review blocked by content filter',
      checkSummary:
        "The model provider's content filter blocked the review before it could finish.",
      summaryBody: `${REVIEW_SUMMARY_MARKER}
## Code Review Summary

**This review did not run.** The model provider's content filter blocked the
response, so no review was produced. Check the change for content the provider
may reject, or choose a different model, then re-run the review. Any inline
comments below are from an earlier review.`,
    },
  ],
  [
    'assistant_structured_output',
    {
      label: 'Unexpected model output',
      message: 'The model returned output in an unexpected format, so the review did not finish.',
      checkTitle: 'Kilo Code Review produced unusable output',
      checkSummary:
        'The model returned output in an unexpected format, so the review did not finish.',
      summaryBody: `${REVIEW_SUMMARY_MARKER}
## Code Review Summary

**This review did not finish.** The model returned output in a format the
reviewer could not use. Re-run the review, or try a different model, and it
should complete. Any inline comments below are from an earlier review.`,
    },
  ],
  [
    'assistant_rate_limited_byok',
    {
      label: 'Rate limited',
      message: 'Your provider API key hit its rate limit.',
      checkTitle: 'Kilo Code Review rate limited',
      checkSummary: 'Your provider API key hit its rate limit.',
      summaryBody: `${REVIEW_SUMMARY_MARKER}
## Code Review Summary

**This review did not run.** Your provider API key hit its rate limit, so the
request was rejected before the review started. Kilo does not retry
automatically, because the quota is your provider's; push a new commit once it
resets. Any inline comments below are from an earlier review.`,
    },
  ],
  [
    'review_summary_not_published',
    {
      label: 'Summary not published',
      message: 'The review finished, but its summary was not published to the merge request.',
      checkTitle: 'Kilo Code Review did not publish a summary',
      checkSummary: 'The review finished, but its summary was not published to the merge request.',
      summaryBody: `${REVIEW_SUMMARY_MARKER}
## Code Review Summary

**This review did not publish a summary.** The review finished, but Kilo found no
summary note from it on this merge request. Re-run the review to publish a
summary.

${REVIEW_SUMMARY_NOT_PUBLISHED_MARKER}`,
    },
  ],
  [
    'workspace_setup_failed',
    {
      label: 'Workspace setup failed',
      message:
        'Kilo could not prepare the workspace for this review. Re-run the review, and contact support if it keeps failing.',
      checkTitle: 'Kilo Code Review could not set up its workspace',
      checkSummary:
        'Kilo could not prepare the workspace for this review. Re-run the review, and contact support if it keeps failing.',
      summaryBody: `${REVIEW_SUMMARY_MARKER}
## Code Review Summary

**This review did not run.** Kilo could not prepare the workspace for this
review. Re-run the review, and contact support if it keeps failing. Any inline
comments below are from an earlier review.`,
    },
  ],
  [
    'repository_clone_failed',
    {
      label: 'Repository clone failed',
      message:
        'Kilo could not clone the repository for this review. Check that the repository is reachable, then re-run the review.',
      checkTitle: 'Kilo Code Review could not clone the repository',
      checkSummary:
        'Kilo could not clone the repository for this review. Check that the repository is reachable, then re-run the review.',
      summaryBody: `${REVIEW_SUMMARY_MARKER}
## Code Review Summary

**This review did not run.** Kilo could not clone the repository for this
review. Check that the repository is reachable, then re-run the review. Any
inline comments below are from an earlier review.`,
    },
  ],
  [
    'repository_auth_failed',
    {
      label: 'Repository access denied',
      message:
        'Kilo could not authenticate to the repository. Reconnect the repository integration or check its access permissions, then re-run the review.',
      checkTitle: 'Kilo Code Review could not access the repository',
      checkSummary:
        'Kilo could not authenticate to the repository. Reconnect the repository integration or check its access permissions, then re-run the review.',
      summaryBody: `${REVIEW_SUMMARY_MARKER}
## Code Review Summary

**This review did not run.** Kilo could not authenticate to the repository.
Reconnect the repository integration or check its access permissions, then
re-run the review. Any inline comments below are from an earlier review.`,
    },
  ],
  [
    'repository_checkout_failed',
    {
      label: 'Repository checkout failed',
      message:
        "Kilo could not check out the review's commit. Check that the branch and commit still exist, then re-run the review.",
      checkTitle: 'Kilo Code Review could not check out the commit',
      checkSummary:
        "Kilo could not check out the review's commit. Check that the branch and commit still exist, then re-run the review.",
      summaryBody: `${REVIEW_SUMMARY_MARKER}
## Code Review Summary

**This review did not run.** Kilo could not check out the review's commit.
Check that the branch and commit still exist, then re-run the review. Any
inline comments below are from an earlier review.`,
    },
  ],
  [
    'setup_command_failed',
    {
      label: 'Setup command failed',
      message:
        'A repository setup command failed before the review could start. Check your setup command, then re-run the review.',
      checkTitle: 'Kilo Code Review setup command failed',
      checkSummary:
        'A repository setup command failed before the review could start. Check your setup command, then re-run the review.',
      summaryBody: `${REVIEW_SUMMARY_MARKER}
## Code Review Summary

**This review did not run.** A repository setup command failed before the
review could start. Check your setup command, then re-run the review. Any
inline comments below are from an earlier review.`,
    },
  ],
]);

const GITLAB_REPOSITORY_CLONE_FAILED_SUMMARY_BODY = `${REVIEW_SUMMARY_MARKER}
## Code Review Summary

**This review did not run.** Kilo could not clone the GitLab project for this
review. Check that the GitLab project is reachable and that the GitLab
integration has access, then re-run the review. Any inline comments below are
from an earlier review.`;

const GITLAB_REPOSITORY_CLONE_FAILED_COPY: CodeReviewTerminalReasonCopy = {
  label: 'Repository clone failed',
  message:
    'Kilo could not clone the GitLab project for this review. Check that the GitLab project is reachable and that the GitLab integration has access, then re-run the review.',
  checkTitle: 'Kilo Code Review could not clone the repository',
  checkSummary:
    'Kilo could not clone the GitLab project for this review. Check that the GitLab project is reachable and that the GitLab integration has access, then re-run the review.',
  summaryBody: GITLAB_REPOSITORY_CLONE_FAILED_SUMMARY_BODY,
};

/**
 * Resolve customer-facing copy for a terminal reason, or null when the raw
 * error message should be shown as-is.
 *
 * Accepts the loose `string | null` the DB column and UI props carry, so callers
 * do not have to narrow before asking. Provider context only sharpens providers
 * that need different remediation; callers without it keep the generic copy.
 */
export function getCodeReviewTerminalReasonCopy(
  terminalReason: string | null | undefined,
  context?: CodeReviewTerminalReasonCopyContext
): CodeReviewTerminalReasonCopy | null {
  if (!terminalReason) return null;
  if (terminalReason === 'repository_clone_failed' && context?.platform === 'gitlab') {
    return {
      ...GITLAB_REPOSITORY_CLONE_FAILED_COPY,
      recovery: {
        href: getGitLabIntegrationHref(context.organizationId ?? undefined),
        label: 'GitLab integration settings',
      },
    };
  }
  return COPY_BY_TERMINAL_REASON.get(terminalReason as CodeReviewTerminalReason) ?? null;
}

/** Where a customer changes the review model. */
export const MODEL_NOT_FOUND_SUMMARY_URL = 'https://app.kilo.ai/code-reviews';

/**
 * The fixed "selected model is no longer available" notice. It is authored copy,
 * not a review summary, so the GitLab verifier excludes it like the copy-map
 * bodies. Owned here so the route and the verifier share one string.
 */
export const MODEL_NOT_FOUND_SUMMARY_BODY = `${REVIEW_SUMMARY_MARKER}
## Code Review Summary

The review did not run because the selected model is no longer available.

Choose another model in Kilo Code review settings: ${MODEL_NOT_FOUND_SUMMARY_URL}`;

/**
 * Every fixed notice Kilo authors into a summary comment. A current section that
 * equals one of these records an outcome, not a published review, so the GitLab
 * verifier must not read it as a publication.
 */
export function listAuthoredSummaryBodies(): string[] {
  return [
    ...Array.from(COPY_BY_TERMINAL_REASON.values(), copy => copy.summaryBody),
    GITLAB_REPOSITORY_CLONE_FAILED_SUMMARY_BODY,
    MODEL_NOT_FOUND_SUMMARY_BODY,
  ];
}
