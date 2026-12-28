/**
 * Internal API Endpoint: Code Review Status Updates
 *
 * Called by:
 * - Code Review Orchestrator (for 'running' status and sessionId updates)
 * - Cloud-agent-next callback (for 'completed', 'failed', or 'interrupted' status)
 *
 * Accepts both legacy format (from orchestrator) and cloud-agent-next callback format:
 * - Legacy: { status, sessionId?, cliSessionId?, errorMessage? }
 * - cloud-agent-next: { status, sessionId?, cloudAgentSessionId?, executionId?,
 *     kiloSessionId?, errorMessage?, lastSeenBranch? }
 *
 * The reviewId is passed in the URL path.
 *
 * URL: POST /api/internal/code-review-status/{reviewId}
 * STS callbacks also need the persisted review-attempt capability.
 */

import { CODE_REVIEW_CANCELLATION_MESSAGES } from '@kilocode/app-shared/code-review';
import type { NextRequest } from 'next/server';
import { NextResponse, after } from 'next/server';
import * as z from 'zod';
import {
  backfillCodeReviewUsage,
  type CommittedCodeReviewUsage,
  getCodeReviewById,
  getCodeReviewAttemptForReview,
  getSessionUsageFromBilling,
  transitionCodeReviewCallback,
  type CodeReviewCallbackTransitionResult,
  getLatestCodeReviewAttempt,
  listCodeReviewAttempts,
  createInfraRetryAttemptIfMissing,
  recordCodeReviewAttemptPublicationStatus,
  recordGitLabRunningStatus,
  failCodeReviewAttemptAndParentForMissingPublication,
} from '@/lib/code-reviews/db/code-reviews';
import { isTerminalCodeReviewStatus } from '@/lib/code-reviews/dispatch/dispatch-constants';
import { tryDispatchPendingReviews } from '@/lib/code-reviews/dispatch/dispatch-pending-reviews';
import { settleCodeReviewLedgerRow } from '@/lib/code-reviews/code-review-ledger';
import { codeReviewWorkerClient } from '@/lib/code-reviews/client/code-review-worker-client';
import { getBotUserId } from '@/lib/bot-users/bot-user-service';
import {
  logExceptInTest,
  errorExceptInTest,
  warnExceptInTest,
} from '@kilocode/web-shared/lib/utils.server';
import {
  addReactionToPR,
  createGitHubInstallationClientScope,
  createPRComment,
  findKiloReviewComment,
  readKiloReviewCommentIfFresh,
  updateKiloReviewComment,
  updateCheckRun,
  type GitHubInstallationClientScope,
} from '@/lib/integrations/platforms/github/adapter';
import {
  GITHUB_CHECK_RUN_UPDATE_REQUEST,
  GitHubCheckRunUpdateError,
} from '@/lib/integrations/platforms/github/check-run-update-error';
import type { CheckRunConclusion } from '@/lib/integrations/platforms/github/adapter';
import {
  addReactionToMR,
  createMRNote,
  findKiloReviewNote,
  observeKiloReviewNotes,
  updateKiloReviewNote,
  setCommitStatus,
  GitLabCommitStatusPermissionError,
  GitLabListingTimeoutError,
  GitLabNotesObservationError,
} from '@/lib/integrations/platforms/gitlab/adapter';
import type { GitLabCommitStatusState } from '@/lib/integrations/platforms/gitlab/adapter';
import {
  GitLabCredentialResolutionError,
  type GitLabCredentialBrokerStatus,
} from '@/lib/integrations/platforms/gitlab/credential-errors';
import { GitLabInstanceUrlError } from '@/lib/integrations/platforms/gitlab/instance-url';
import { sanitizeGitLabErrorName } from '@/lib/cloud-agent/gitlab-repositories-failure';
import { resolveGitLabCommitStatusRef } from '@/lib/integrations/platforms/gitlab/commit-status-ref';
import {
  resolveReviewProviderIntegration,
  resolveReviewProviderIntegrationState,
  reviewOwnerScope,
  type ReviewProviderIntegrationResolution as IntegrationResolution,
} from '@/lib/code-reviews/provider-integration';
import { captureException, captureMessage } from '@sentry/nextjs';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  CALLBACK_TOKEN_HEADER,
  CODE_REVIEW_ATTEMPT_PROOF_HEADER,
  CODE_REVIEW_ATTEMPT_PROOF_SCOPE,
  CODE_REVIEW_STATUS_CALLBACK_SCOPE,
  verifyCallbackToken,
} from '@kilocode/worker-utils/callback-token';
import { readCallbackDeliveryAttempt } from '@kilocode/worker-utils/callback-delivery-attempt';
import { authorizeInternalServiceRequest } from '@/lib/internal-api-auth';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { appendPreviousReviewSummaryHistory } from '@/lib/code-reviews/summary/history';
import {
  classifyCodeReviewPublication,
  verifyGitLabReviewSummaryPublication,
  type CodeReviewPublicationObservation,
  type GitLabReviewSummaryVerification,
} from '@/lib/code-reviews/summary/publication-status';
import {
  recordCodeReviewPublicationOutcome,
  type SummaryPublicationObservation,
} from '@/lib/code-reviews/summary/record-publication-outcome';
import { verifyBitbucketReviewSummaryForCompletion } from '@/lib/code-reviews/summary/bitbucket-publication';
import {
  isCodeReviewPublicationProvider,
  logCodeReviewPublicationOutcome,
} from '@/lib/code-reviews/summary/publication-outcome-log';
import {
  ensureGitLabReviewInstance,
  getGitLabInstanceUrl,
  resolveGitLabAccessToken,
} from '@/lib/code-reviews/platform/gitlab-access';
import { terminalReasonFromCloudAgentFailure } from '@/lib/code-reviews/terminal-reason-from-failure';
import { isModelNotFoundFailure } from '@/lib/code-reviews/model-not-found';
import {
  getCodeReviewTerminalReasonCopy,
  MODEL_NOT_FOUND_SUMMARY_BODY,
  MODEL_NOT_FOUND_SUMMARY_URL,
} from '@/lib/code-reviews/terminal-reason-copy';
import { postCodeReviewBillingNotice } from '@/lib/code-reviews/billing';
import {
  appendReviewSummaryFooter,
  buildReviewSummaryFooter,
} from '@/lib/code-reviews/summary/usage-footer';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import type {
  CloudAgentCodeReview,
  CloudAgentCodeReviewAttempt,
  PlatformIntegration,
} from '@kilocode/db/schema';
import type { GitHubAppType } from '@/lib/integrations/platforms/github/app-selector';
import {
  CODE_REVIEW_TERMINAL_REASONS,
  CodeReviewPublicationStatus,
  type CodeReviewTerminalReason,
  type CodeReviewCouncilResult,
} from '@kilocode/db/schema-types';
import {
  buildCouncilReviewSection,
  councilDecisionBlocksMerge,
  upsertCouncilVerdictInBody,
} from '@kilocode/worker-utils/code-review-council';
import { isCloudAgentNextBillingErrorBody } from '@kilocode/worker-utils/cloud-agent-next-client';
import {
  CloudAgentCallbackFailureSchema,
  ExecutionCallbackPayloadSchema,
  type CloudAgentSafeFailure,
} from '@kilocode/worker-utils/cloud-agent-failure';
import {
  parseModelNotFoundRuntimeDiagnostics,
  type ModelNotFoundRuntimeDiagnostics,
} from '@kilocode/worker-utils/runtime-model-diagnostics';
import {
  classifyCodeReviewActionRequiredFailure,
  disableCodeReviewForActionRequiredFailure,
  disableCodeReviewForRepeatedCloneTimeoutsToday,
  getCodeReviewActionRequiredCopy,
  isCodeReviewActionRequiredReason,
  type CodeReviewActionRequiredReason,
} from '@/lib/code-reviews/action-required';
import type { Owner } from '@/lib/code-reviews/core';
import { CodeReviewPlatformSchema, type CodeReviewPlatform } from '@/lib/code-reviews/core/schemas';
import {
  parseCodeReviewAnalyticsManifest,
  type CodeReviewAnalyticsFinding,
} from '@/lib/code-reviews/analytics/contracts';
import { finalizeCompletedCodeReviewWithAnalytics } from '@/lib/code-reviews/analytics/db';
import {
  computeCouncilResultForReview,
  finalizeCouncilResultForReview,
} from '@/lib/code-reviews/council/finalize-council-result';
import {
  getManualCodeReviewConfig,
  shouldPublishCodeReviewToProvider,
} from '@/lib/code-reviews/manual-config';
import { resolveConfirmedReviewThreads } from '@/lib/code-reviews/thread-resolution/completion';
import {
  AUTOMATIC_RETRY_ATTEMPT_LIMIT,
  MAX_FAILED_SESSION_COST_MUSD_FOR_AUTO_RETRY,
  MAX_FAILED_SESSION_TOKENS_FOR_AUTO_RETRY,
  canRetryFailedSessionUsage,
  failedSessionTokenCount,
} from '@/lib/code-reviews/retry-review';
import { mintRetryWorkflowToken } from '@/lib/code-reviews/workflow-token';
import { getAgentConfigForOwner } from '@/lib/agent-config/db/agent-configs';
import type { CodeReviewAgentConfig } from '@kilocode/db/schema-types';

const StatusUpdatePayloadSchema = ExecutionCallbackPayloadSchema.extend({
  sessionId: z.string().optional(),
  cliSessionId: z.string().optional(),
  cloudAgentSessionId: z.string().optional(),
  status: z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted']),
  terminalReason: z.enum(CODE_REVIEW_TERMINAL_REASONS).optional(),
  modelNotFoundRuntimeDiagnostics: z.unknown().optional(),
  failure: z.unknown().optional(),
  failureStage: z.unknown().optional(),
  clientError: z.unknown().optional(),
}).refine(
  payload =>
    !(
      payload.lastAssistantMessageText !== undefined &&
      payload.lastAssistantMessageTextTruncation?.retainedUtf8ByteLength === 0
    ),
  { message: 'Assistant text cannot be present when it was omitted' }
);

type StatusUpdatePayload = z.infer<typeof StatusUpdatePayloadSchema>;

type TerminalOwnerResolution = {
  owner: Owner;
  canDispatch: boolean;
};

function parseCodeReviewPlatform(platform: string): CodeReviewPlatform {
  return CodeReviewPlatformSchema.parse(platform);
}

/**
 * Reads the HTTP status GitHub answered with. The check run adapter wraps its
 * failures with `httpStatus`; a raw Octokit error carries `status`.
 */
export function getGitHubFailureStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const record = error as { httpStatus?: unknown; status?: unknown };
  const status = record.httpStatus ?? record.status;
  return typeof status === 'number' ? status : undefined;
}

function getModelNotFoundRuntimeDiagnostics(
  payload: StatusUpdatePayload,
  terminalReason?: CodeReviewTerminalReason
): ModelNotFoundRuntimeDiagnostics | undefined {
  if (terminalReason !== 'model_not_found') return undefined;
  if (!('modelNotFoundRuntimeDiagnostics' in payload)) return undefined;
  const parsed = parseModelNotFoundRuntimeDiagnostics(payload.modelNotFoundRuntimeDiagnostics);
  return parsed.success ? parsed.data : undefined;
}

function getLoggableStatusErrorMessage(
  errorMessage: string | undefined,
  terminalReason: CodeReviewTerminalReason | undefined
): string | undefined {
  if (!errorMessage) return undefined;
  if (terminalReason === 'model_not_found') return 'Model not found';
  return errorMessage;
}

function captureRuntimeModelNotFoundDiagnostics(params: {
  reviewId: string;
  sessionId?: string;
  diagnostics: ModelNotFoundRuntimeDiagnostics;
}): void {
  const { reviewId, sessionId, diagnostics } = params;
  const tags = {
    source: 'code-review-runtime-model-not-found',
    review_id: reviewId,
    cloud_agent_session_id: sessionId ?? '',
  };
  const extra = {
    requestedModel: diagnostics.requestedModel,
    availableModelCount: diagnostics.availableModelCount,
    availableModels: diagnostics.availableModels,
    suggestedModels: diagnostics.suggestedModels,
    suggestionSource: diagnostics.suggestionSource,
  };
  captureMessage('Code review runtime model not found', {
    level: 'warning',
    tags,
    extra,
  });
  logExceptInTest('[code-review-status] Code review runtime model not found', {
    reviewId,
    sessionId,
    ...extra,
  });
}

/**
 * Normalize a payload from either the orchestrator or cloud-agent-next callback
 * into the common format expected by the update logic.
 */
function normalizePayload(raw: StatusUpdatePayload): {
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  sessionId?: string;
  cliSessionId?: string;
  errorMessage?: string;
  terminalReason?: CodeReviewTerminalReason;
  gateResult?: 'pass' | 'fail';
  failure?: CloudAgentSafeFailure;
} {
  let status: 'running' | 'completed' | 'failed' | 'cancelled' =
    raw.status === 'interrupted' ? 'cancelled' : raw.status;

  const cliSessionId =
    'cliSessionId' in raw
      ? raw.cliSessionId
      : 'kiloSessionId' in raw
        ? raw.kiloSessionId
        : undefined;

  const sessionId =
    raw.sessionId ?? ('cloudAgentSessionId' in raw ? raw.cloudAgentSessionId : undefined);
  const failure =
    'cloudAgentSessionId' in raw ? CloudAgentCallbackFailureSchema.parse(raw.failure) : undefined;

  // Validate terminalReason against allowlist to prevent free-form text in the DB
  const validReasons: ReadonlySet<string> = new Set(CODE_REVIEW_TERMINAL_REASONS);
  let terminalReason: CodeReviewTerminalReason | undefined =
    raw.terminalReason && validReasons.has(raw.terminalReason) ? raw.terminalReason : undefined;

  if (terminalReason && isCodeReviewActionRequiredReason(terminalReason)) {
    if (status === 'cancelled') {
      status = 'failed';
    }
  }

  const actionRequiredReason = classifyCodeReviewActionRequiredFailure(raw.errorMessage);
  if (!terminalReason && actionRequiredReason) {
    if (status === 'cancelled') {
      status = 'failed';
    }
    terminalReason = actionRequiredReason;
  }

  // Infer billing when no explicit terminalReason was provided.
  // v1: billing errors arrive as 'interrupted' (→ cancelled) with billing error text
  // v2: billing errors arrive as 'failed' with billing error text (after wrapper fix)
  if (!terminalReason && isBillingCodeReviewTerminalReason(undefined, raw.errorMessage)) {
    if (status === 'cancelled') {
      status = 'failed'; // billing is not a user cancellation
    }
    terminalReason = 'billing';
  }

  // Infer workspace capacity (transient sandbox disk pressure) so it is
  // classified distinctly instead of counted as an unknown delivery failure.
  // Capacity arrives either with no terminal reason (delivery path) or with a
  // generic 'sandbox_error' (orchestrator session-start path), so override that
  // one generic value too — otherwise the column stays 'sandbox_error' and only
  // the admin router's message match recovers the category.
  if (
    (!terminalReason || terminalReason === 'sandbox_error') &&
    isWorkspaceCapacityFailure(failure, raw.errorMessage)
  ) {
    terminalReason = 'workspace_capacity';
  }

  if (
    (raw.status === 'failed' || raw.status === 'interrupted') &&
    isModelNotFoundFailure(terminalReason, raw.errorMessage)
  ) {
    status = 'cancelled';
    terminalReason = 'model_not_found';
  }

  // Consume the structured failure cloud-agent-next already sends. This runs
  // after the specific inferences above so they keep priority, and before the
  // generic 'interrupted' fallback so an interrupt with a known cause is still
  // attributed to that cause.
  if (!terminalReason) {
    const structuredReason = terminalReasonFromCloudAgentFailure(failure, raw.errorMessage);
    if (structuredReason) {
      terminalReason = structuredReason;
      // The billing and model-not-found blocks above own status normalization
      // for those reasons, but both key off the error text. A structured-only
      // payload carries a generic message ('No model was selected' for
      // model_missing), so those checks miss and the status would stay
      // unnormalized while terminal_reason is correct — leaving the customer
      // with generic failure copy from mapStatusToCheckRun instead of the
      // actionable message. Apply the same normalization here.
      if (structuredReason === 'billing' && status === 'cancelled') {
        status = 'failed'; // billing is not a user cancellation
      }
      if (
        structuredReason === 'model_not_found' &&
        (raw.status === 'failed' || raw.status === 'interrupted')
      ) {
        status = 'cancelled';
      }
    }
  }

  if (!terminalReason && raw.status === 'interrupted') {
    terminalReason = 'interrupted';
  }

  return {
    status,
    sessionId,
    cliSessionId,
    errorMessage: raw.errorMessage,
    terminalReason,
    gateResult: raw.gateResult,
    failure,
  };
}

/**
 * Detects a workspace disk-capacity failure so it is recorded with a distinct
 * `workspace_capacity` terminal reason. Prefers the structured failure subtype
 * from cloud-agent-next and falls back to the safe error message for older
 * payloads.
 *
 * The message fallback is intentionally broad ('admission rejected'); a stricter,
 * phrasing-anchored variant lives in
 * services/code-review-infra/src/code-review-orchestrator.ts
 * (isWorkspaceAdmissionCapacityFailure). Keep the two in mind together if the
 * admission-rejection message format ever changes.
 */
export function isWorkspaceCapacityFailure(
  failure: CloudAgentSafeFailure | undefined,
  errorMessage: string | undefined
): boolean {
  if (failure?.code === 'workspace_setup_failed' && failure.subtype === 'sandbox_storage_full') {
    return true;
  }
  const message = (errorMessage ?? '').toLowerCase();
  return message.includes('sandbox storage full') || message.includes('admission rejected');
}

function isBillingCodeReviewTerminalReason(
  terminalReason?: CodeReviewTerminalReason,
  errorMessage?: string | null
): boolean {
  if (terminalReason === 'billing') {
    return true;
  }

  if (!errorMessage) {
    return false;
  }

  return isCloudAgentNextBillingErrorBody(errorMessage);
}

function getActionRequiredTerminalReason(
  terminalReason?: CodeReviewTerminalReason,
  errorMessage?: string | null
): CodeReviewActionRequiredReason | null {
  if (isCodeReviewActionRequiredReason(terminalReason)) {
    return terminalReason;
  }

  return classifyCodeReviewActionRequiredFailure(errorMessage);
}

/**
 * Marks a retry that the guard allowed while the failed session's usage was
 * unmeasurable. The reason is the persisted bound read: the guard counts these
 * attempt rows when the next usage-unavailable failure arrives, so the allowance
 * survives a redelivered callback.
 */
const USAGE_UNAVAILABLE_RETRY_REASON = 'usage_unavailable';
/** Usage-unavailable retries one review may spend while its spend cannot be measured. */
const MAX_USAGE_UNAVAILABLE_RETRIES = 1;
/** One lag re-read: billing rows for a session that just failed can trail the callback. */
export const USAGE_LAG_RECHECK_DELAY_MS = 3_000;

// Pre-dispatch codes that only mean the session never reached the agent: the
// sandbox never connected, the workspace never finished, the runtime or the
// Kilo server never came up, or preparation timed out. None of them can have
// spent model usage, so an unmeasurable usage read must not forfeit the single
// infra retry. Codes that describe a request the platform rejected, missing
// metadata, or a missing model stay out: a retry would repeat the same answer.
const SESSIONLESS_PRE_DISPATCH_FAILURE_CODES: ReadonlySet<string> = new Set([
  'sandbox_connect_failed',
  'workspace_setup_failed',
  'kilo_server_failed',
  'wrapper_start_failed',
]);

function hasKnownUnretryableTerminalReason(terminalReason?: CodeReviewTerminalReason): boolean {
  return (
    terminalReason === 'billing' ||
    terminalReason === 'account_blocked' ||
    // The customer's compute account quota is exhausted, so a fresh review hits
    // the same account limit until they free resources or raise it.
    terminalReason === 'compute_account_limit_reached' ||
    terminalReason === 'model_not_found' ||
    terminalReason === 'user_cancelled' ||
    terminalReason === 'superseded' ||
    terminalReason === 'interrupted' ||
    // The customer's own provider quota is exhausted, so an immediate retry
    // burns a second review against the same closed door. hasKnownUnretryableFailureMessage
    // below already tries to catch this, but only by matching the raw '[BYOK] Your
    // API key has hit its rate limit...' text, which safe-failure projection
    // replaces with 'Assistant request was rate limited' before the callback ever
    // sees it. That check has therefore never fired; the structured reason makes
    // the existing intent actually work.
    terminalReason === 'assistant_rate_limited_byok' ||
    terminalReason === 'assistant_invalid_request_byok' ||
    // Deterministic for the same account and configuration: a fresh session
    // reaches the same ChatGPT plan limit, the same organization the account
    // cannot use, or the same variant the runtime does not support.
    terminalReason === 'assistant_chatgpt_usage_limit' ||
    terminalReason === 'organization_unavailable' ||
    terminalReason === 'model_variant_unsupported' ||
    // The agent ran a full review but never published its summary. Retrying a
    // fresh review does not fix a missing publication, and the failure path
    // already writes the required notice, so this must never auto-retry.
    terminalReason === 'review_summary_not_published' ||
    isCodeReviewActionRequiredReason(terminalReason)
  );
}

function hasKnownUnretryableFailureMessage(errorMessage?: string | null): boolean {
  const message = errorMessage?.toLowerCase();
  if (!message) return false;

  return (
    message.includes('maximum runtime') ||
    message.includes('assistant request was not authorized') ||
    /\b(unauthorized|authentication|authorization|forbidden|401|403)\b/i.test(message) ||
    /\b(cancelled|canceled)\b/i.test(message) ||
    message.includes('superseded') ||
    message.includes('user interrupted') ||
    message.includes(
      '[byok] your api key has hit its rate limit. please try again later or check your rate limit settings with your api provider.'
    ) ||
    /code reviewer is disabled for owner [^\s]+ on (github|gitlab|bitbucket)/i.test(message)
  );
}

function isKnownUnretryableCodeReviewFailure(
  terminalReason?: CodeReviewTerminalReason,
  errorMessage?: string | null
): boolean {
  return (
    hasKnownUnretryableTerminalReason(terminalReason) ||
    classifyCodeReviewActionRequiredFailure(errorMessage) !== null ||
    isBillingCodeReviewTerminalReason(terminalReason, errorMessage) ||
    isModelNotFoundFailure(terminalReason, errorMessage) ||
    hasKnownUnretryableFailureMessage(errorMessage)
  );
}

function shouldAutoRetryCodeReviewFailure(
  status: 'running' | 'completed' | 'failed' | 'cancelled',
  terminalReason?: CodeReviewTerminalReason,
  errorMessage?: string | null
): boolean {
  if (status !== 'failed') return false;
  return !isKnownUnretryableCodeReviewFailure(terminalReason, errorMessage);
}

function isInfraRetryAttempt(attempt: CloudAgentCodeReviewAttempt): boolean {
  return attempt.retry_reason === 'infra_failure' || attempt.retry_of_attempt_id !== null;
}

/**
 * Spend gate for one infra retry after a failed session.
 *
 * `skip` is true when the guard blocks the retry. `retryReason` names the
 * reason the created attempt carries: the plain infra marker when the usage
 * was measurable, and the usage-unavailable marker when the guard allowed a
 * bounded retry without one, so the bound can be read back from the attempts.
 */
type FailedSessionUsageGate =
  | { skip: false; retryReason: string }
  | {
      skip: true;
      reason: 'expensive_session' | 'usage_unavailable_retries_exhausted' | 'usage_unavailable';
    };

// Failure stages that mean the agent already ran: the failure happened while
// the session was live or while its work was being collected. Only these earn
// the bounded usage-unavailable retry, because an unmeasurable read here is a
// billing-pipeline gap, not proof the session never dispatched.
const POST_DISPATCH_FAILURE_STAGES: Readonly<Record<string, true>> = {
  agent_activity: true,
  post_dispatch_no_activity: true,
};

async function shouldSkipAutoRetryForFailedSessionUsage(params: {
  reviewId: string;
  failedAttemptId: string;
  failedCliSessionId?: string | null;
  reviewCreatedAt: string;
  failure?: CloudAgentSafeFailure;
}): Promise<FailedSessionUsageGate> {
  if (!params.failedCliSessionId) {
    logExceptInTest('[code-review-status] Auto-retry token guard could not measure usage', {
      reviewId: params.reviewId,
      failedAttemptId: params.failedAttemptId,
      reason: 'missing_cli_session_id',
    });
    return { skip: false, retryReason: 'infra_failure' };
  }

  const failureStage = params.failure?.stage;
  let usage = await getSessionUsageFromBilling(params.failedCliSessionId, params.reviewCreatedAt);
  if (!usage) {
    // A pre-dispatch failure means the agent never ran, so an unmeasurable
    // attempt cannot have spent model usage and the spend guard must not block
    // the single infra retry.
    const failureCode = params.failure?.code;
    const preDispatchSessionless =
      failureStage === 'pre_dispatch' &&
      !!failureCode &&
      SESSIONLESS_PRE_DISPATCH_FAILURE_CODES.has(failureCode);
    if (preDispatchSessionless) {
      return { skip: false, retryReason: 'infra_failure' };
    }
    const postDispatch =
      failureStage !== undefined && POST_DISPATCH_FAILURE_STAGES[failureStage] === true;

    // A failing spend read must never lose the bound: without it the guard
    // cannot tell a first retry from a third, so it fails closed and lets the
    // existing person-needed warning fire instead of billing a blind run.
    let totalAttempts: number;
    let usageUnavailableRetries: number;
    try {
      const attempts = await listCodeReviewAttempts(params.reviewId);
      totalAttempts = attempts.length;
      usageUnavailableRetries = attempts.filter(
        attempt => attempt.retry_reason === USAGE_UNAVAILABLE_RETRY_REASON
      ).length;
    } catch (error) {
      logExceptInTest(
        '[code-review-status] Auto-retry token guard could not read the retry bound',
        {
          reviewId: params.reviewId,
          failedAttemptId: params.failedAttemptId,
          cliSessionId: params.failedCliSessionId,
          reason: 'usage_unavailable',
          failureStage,
          failureCode,
          error: error instanceof Error ? error.message : String(error),
        }
      );
      return { skip: true, reason: 'usage_unavailable' };
    }

    // A post-dispatch failure whose spend cannot be measured still gets its one
    // infrastructure retry — the same single retry a measurable under-cap
    // failure gets — but the allowance is bounded: the guard counts the tagged
    // attempt rows from the review's own persisted attempts, under the review's
    // automatic retry attempt limit, and a repeat escalates to a person instead
    // of billing another blind run. A spent or ineligible bound skips before
    // any lag wait, so the callback answers without holding it open.
    const boundSpent =
      usageUnavailableRetries >= MAX_USAGE_UNAVAILABLE_RETRIES ||
      totalAttempts >= AUTOMATIC_RETRY_ATTEMPT_LIMIT;
    if (!postDispatch || boundSpent) {
      logExceptInTest('[code-review-status] Auto-retry token guard could not measure usage', {
        reviewId: params.reviewId,
        failedAttemptId: params.failedAttemptId,
        cliSessionId: params.failedCliSessionId,
        reason: 'usage_unavailable',
        failureStage,
        failureCode,
        usageUnavailableRetries,
        maxUsageUnavailableRetries: MAX_USAGE_UNAVAILABLE_RETRIES,
        automaticRetryAttemptLimit: AUTOMATIC_RETRY_ATTEMPT_LIMIT,
        totalAttempts,
        allowUnavailableUsage: false,
      });
      return {
        skip: true,
        reason: postDispatch ? 'usage_unavailable_retries_exhausted' : 'usage_unavailable',
      };
    }

    // Billing rows trail the callback: the session just failed, and the
    // microdollar aggregate may not have its rows yet. One bounded re-read
    // covers that lag before the review is treated as unmeasurable.
    const lagDelay = Promise.withResolvers<void>();
    setTimeout(lagDelay.resolve, USAGE_LAG_RECHECK_DELAY_MS);
    await lagDelay.promise;
    usage = await getSessionUsageFromBilling(params.failedCliSessionId, params.reviewCreatedAt);

    if (!usage) {
      logExceptInTest('[code-review-status] Auto-retry token guard could not measure usage', {
        reviewId: params.reviewId,
        failedAttemptId: params.failedAttemptId,
        cliSessionId: params.failedCliSessionId,
        reason: 'usage_unavailable',
        failureStage,
        failureCode,
        usageUnavailableRetries,
        maxUsageUnavailableRetries: MAX_USAGE_UNAVAILABLE_RETRIES,
        automaticRetryAttemptLimit: AUTOMATIC_RETRY_ATTEMPT_LIMIT,
        totalAttempts,
        allowUnavailableUsage: true,
      });
      return { skip: false, retryReason: USAGE_UNAVAILABLE_RETRY_REASON };
    }
  }

  const failedSessionTokens = failedSessionTokenCount(usage);
  if (canRetryFailedSessionUsage(usage)) {
    return { skip: false, retryReason: 'infra_failure' };
  }

  logExceptInTest('[code-review-status] Skipping infra retry after expensive failed session', {
    reviewId: params.reviewId,
    failedAttemptId: params.failedAttemptId,
    cliSessionId: params.failedCliSessionId,
    totalTokensIn: usage.totalTokensIn,
    totalTokensOut: usage.totalTokensOut,
    totalCostMusd: usage.totalCostMusd,
    failedSessionTokens,
    maxFailedSessionCostMusdForAutoRetry: MAX_FAILED_SESSION_COST_MUSD_FOR_AUTO_RETRY,
    maxFailedSessionTokensForAutoRetry: MAX_FAILED_SESSION_TOKENS_FOR_AUTO_RETRY,
  });
  return { skip: true, reason: 'expensive_session' };
}

function isSupersededReview(review: CloudAgentCodeReview): boolean {
  return review.terminal_reason === 'superseded';
}

/** The finding severities each merge-gate threshold blocks on. */
const BLOCKING_SEVERITIES: Record<
  NonNullable<CodeReviewAgentConfig['gate_threshold']>,
  readonly CodeReviewAnalyticsFinding['severity'][]
> = {
  off: [],
  critical: ['critical'],
  warning: ['critical', 'warning'],
  all: ['critical', 'warning', 'suggestion'],
};

/**
 * Resolves the org/user Code Reviewer config for a review: the council-config source for
 * AUTOMATED (webhook) council reviews, which carry no `manual_config`, and the merge-gate
 * threshold of standard ones. Returns null on any gap (no owner, no config) so council
 * finalization fails safe rather than throwing.
 */
async function resolveOrgCodeReviewAgentConfig(
  review: CloudAgentCodeReview
): Promise<CodeReviewAgentConfig | null> {
  const owner = review.owned_by_organization_id
    ? ({ type: 'org', id: review.owned_by_organization_id } as const)
    : review.owned_by_user_id
      ? ({ type: 'user', id: review.owned_by_user_id } as const)
      : null;
  if (!owner) return null;
  const agentConfig = await getAgentConfigForOwner(owner, 'code_review', review.platform);
  return agentConfig ? (agentConfig.config as CodeReviewAgentConfig) : null;
}

async function resolveTerminalOwner(
  review: CloudAgentCodeReview,
  reviewId: string
): Promise<TerminalOwnerResolution | undefined> {
  if (review.owned_by_organization_id) {
    const botUserId = await getBotUserId(review.owned_by_organization_id, 'code-review');
    if (!botUserId) {
      errorExceptInTest('[code-review-status] Bot user not found for organization', {
        organizationId: review.owned_by_organization_id,
        reviewId,
      });
      captureMessage('Bot user missing for organization code review', {
        level: 'error',
        tags: { source: 'code-review-status' },
        extra: {
          organizationId: review.owned_by_organization_id,
          reviewId,
        },
      });
    }

    return {
      owner: {
        type: 'org',
        id: review.owned_by_organization_id,
        userId: botUserId ?? 'system',
      },
      canDispatch: !!botUserId,
    };
  }

  if (review.owned_by_user_id) {
    return {
      owner: {
        type: 'user',
        id: review.owned_by_user_id,
        userId: review.owned_by_user_id,
      },
      canDispatch: true,
    };
  }

  return undefined;
}

/**
 * The owner a retry mints its workflow token for. Dispatch attributes an organization
 * review to the code-review bot user, or to the integration's requester when the
 * organization has no bot user. The terminal resolver answers canDispatch=false in that
 * second case because the other callers must not dispatch, so the retry resolves the
 * dispatch rule here without changing that resolver.
 */
async function resolveRetryWorkflowOwner(review: CloudAgentCodeReview): Promise<Owner | undefined> {
  if (review.owned_by_organization_id) {
    const organizationId = review.owned_by_organization_id;
    const botUserId = await getBotUserId(organizationId, 'code-review');
    if (botUserId) {
      return { type: 'org', id: organizationId, userId: botUserId };
    }

    // Only the review owner's own integration may name the requester.
    const integration = await resolveReviewProviderIntegration(review, {
      type: 'org',
      id: organizationId,
    });
    const requesterUserId = integration?.kilo_requester_user_id;
    if (!requesterUserId) return undefined;

    return { type: 'org', id: organizationId, userId: requesterUserId };
  }

  if (review.owned_by_user_id) {
    return { type: 'user', id: review.owned_by_user_id, userId: review.owned_by_user_id };
  }

  return undefined;
}

const GITHUB_COMMENT_MAX_CHARACTERS = 65_536;
const MODEL_NOT_FOUND_CHECK_TITLE = 'Selected model is no longer available';
const MODEL_NOT_FOUND_STATUS_SUMMARY = `The review did not run because the selected model is no longer available. Choose another model in Kilo Code review settings: ${MODEL_NOT_FOUND_SUMMARY_URL}`;
const MODEL_NOT_FOUND_GITLAB_DESCRIPTION = `Selected model is no longer available. Choose another model: ${MODEL_NOT_FOUND_SUMMARY_URL}`;

/**
 * Read a review's usage data.
 *
 * Billing rows are the source of truth for review token usage. If no billing
 * usage exists, keep the persisted review totals because older reviews only
 * stored usage on the review row.
 */
async function getReviewUsageData(
  reviewId: string,
  review: CloudAgentCodeReview | null,
  committedUsage?: CommittedCodeReviewUsage | null
) {
  const usageReview = review && committedUsage ? { ...review, ...committedUsage } : review;
  const persistedUsage = {
    model: usageReview?.model ?? null,
    tokensIn: usageReview?.total_tokens_in ?? 0,
    tokensOut: usageReview?.total_tokens_out ?? 0,
    cachedTokens: 0,
  };

  if (!usageReview?.cli_session_id || !usageReview.created_at) {
    return persistedUsage;
  }

  const billing = await getSessionUsageFromBilling(
    usageReview.cli_session_id,
    usageReview.created_at,
    usageReview.completed_at ?? undefined
  );
  if (!billing) {
    return persistedUsage;
  }

  backfillCodeReviewUsage(reviewId, {
    ...(usageReview.model == null ? { model: billing.model } : {}),
    totalTokensIn: billing.totalTokensIn,
    totalTokensOut: billing.totalTokensOut,
    totalCostMusd: billing.totalCostMusd,
  }).catch(err => {
    logExceptInTest('[code-review-status] Failed to back-fill usage from billing', err);
  });

  return {
    model: usageReview.model ?? billing.model,
    tokensIn: billing.tokensIn,
    tokensOut: billing.tokensOut,
    cachedTokens: billing.cachedTokens,
  };
}

function getReviewGuidanceFooterData(review: CloudAgentCodeReview) {
  return {
    used: review.repository_review_instructions_used,
    ref: review.repository_review_instructions_ref,
    truncated: review.repository_review_instructions_truncated,
  };
}

/**
 * Maps a review status to a GitHub Check Run update.
 * Returns null for statuses that don't have a check run mapping (e.g. 'queued').
 *
 * When `gateResult` is `'fail'` and the review completed successfully (no system error),
 * the conclusion is set to `'failure'` — the agent determined that the review found
 * blocking issues (based on the `gate_threshold` setting in the agent config).
 *
 * `errorMessage` is read only to classify the failure. Every string this returns is
 * authored here or in the copy modules: the check run is published to the pull request,
 * which may be public, so the callback's own text never becomes part of it.
 */
function mapStatusToCheckRun(
  reviewStatus: string,
  errorMessage?: string,
  terminalReason?: CodeReviewTerminalReason,
  gateResult?: 'pass' | 'fail'
) {
  const statusMap: Record<string, 'in_progress' | 'completed'> = {
    running: 'in_progress',
    completed: 'completed',
    failed: 'completed',
    cancelled: 'completed',
  };

  const checkStatus = statusMap[reviewStatus];
  if (!checkStatus) return null;

  // When the review completed but the agent reported a gate failure
  // (e.g. findings exceeding the gate_threshold), fail the check.
  const reviewFailed = reviewStatus === 'completed' && gateResult === 'fail';
  const billingFailure =
    reviewStatus === 'failed' && isBillingCodeReviewTerminalReason(terminalReason, errorMessage);
  const actionRequiredReason =
    reviewStatus === 'failed'
      ? getActionRequiredTerminalReason(terminalReason, errorMessage)
      : null;
  const modelNotFoundCancellation =
    reviewStatus === 'cancelled' && isModelNotFoundFailure(terminalReason, errorMessage);
  const actionRequiredCopy = actionRequiredReason
    ? getCodeReviewActionRequiredCopy(actionRequiredReason)
    : null;
  // Notification only. Unlike actionRequiredCopy this does not change the
  // conclusion to 'action_required' and does not disable Code Reviewer: a
  // provider rate limit is transient and there is nothing to reconfigure.
  const terminalReasonCopy =
    reviewStatus === 'failed' && !actionRequiredCopy && !billingFailure
      ? getCodeReviewTerminalReasonCopy(terminalReason)
      : null;

  const conclusionMap: Record<string, CheckRunConclusion> = {
    completed: reviewFailed ? 'failure' : 'success',
    failed: billingFailure || actionRequiredReason ? 'action_required' : 'failure',
    cancelled: 'cancelled',
  };

  const titleMap: Record<string, string> = {
    running: 'Kilo Code Review in progress',
    completed: reviewFailed ? 'Kilo Code Review found issues' : 'Kilo Code Review completed',
    failed: actionRequiredCopy
      ? actionRequiredCopy.checkTitle
      : billingFailure
        ? 'Insufficient credits to run review'
        : (terminalReasonCopy?.checkTitle ?? 'Kilo Code Review failed'),
    cancelled: modelNotFoundCancellation
      ? MODEL_NOT_FOUND_CHECK_TITLE
      : 'Kilo Code Review cancelled',
  };

  const summaryMap: Record<string, string> = {
    running: 'Review is running...',
    completed: reviewFailed
      ? 'Code review completed with findings that require attention.'
      : 'Code review completed successfully.',
    // Authored copy only: the check run renders on the pull request, which may be
    // public. The raw callback text stays on the review and attempt rows and in the
    // logs, where only the owning account and Kilo can read it.
    failed: actionRequiredCopy
      ? actionRequiredCopy.checkSummary
      : billingFailure
        ? 'Review could not start because the account has insufficient credits.'
        : (terminalReasonCopy?.checkSummary ?? 'Review failed.'),
    cancelled: modelNotFoundCancellation ? MODEL_NOT_FOUND_STATUS_SUMMARY : 'Review was cancelled.',
  };

  return {
    status: checkStatus,
    conclusion: conclusionMap[reviewStatus],
    title: titleMap[reviewStatus] ?? 'Kilo Code Review',
    summary: summaryMap[reviewStatus] ?? '',
  };
}

/**
 * Maps a review status to a GitLab commit status state.
 */
function mapStatusToGitLabState(
  reviewStatus: string,
  gateResult?: 'pass' | 'fail'
): GitLabCommitStatusState {
  if (reviewStatus === 'completed' && gateResult === 'fail') return 'failed';
  const stateMap: Record<string, GitLabCommitStatusState> = {
    running: 'running',
    completed: 'success',
    failed: 'failed',
    cancelled: 'canceled',
  };
  return stateMap[reviewStatus] ?? 'pending';
}

function getGitLabStatusDescription(
  reviewStatus: string,
  errorMessage?: string,
  terminalReason?: CodeReviewTerminalReason,
  gateResult?: 'pass' | 'fail'
): string | undefined {
  if (reviewStatus === 'running') return 'Kilo Code Review in progress';
  if (reviewStatus === 'completed' && gateResult === 'fail') {
    return 'Kilo Code Review found issues that require attention';
  }
  if (reviewStatus === 'completed') return 'Kilo Code Review completed';
  if (reviewStatus === 'cancelled' && isModelNotFoundFailure(terminalReason, errorMessage)) {
    return MODEL_NOT_FOUND_GITLAB_DESCRIPTION;
  }
  if (reviewStatus === 'cancelled') return 'Kilo Code Review cancelled';
  if (
    reviewStatus === 'failed' &&
    isBillingCodeReviewTerminalReason(terminalReason, errorMessage)
  ) {
    return 'Insufficient credits to run review';
  }
  const actionRequiredReason =
    reviewStatus === 'failed'
      ? getActionRequiredTerminalReason(terminalReason, errorMessage)
      : null;
  if (actionRequiredReason) {
    return getCodeReviewActionRequiredCopy(actionRequiredReason).gitlabDescription;
  }
  if (reviewStatus === 'failed') {
    const terminalReasonCopy = getCodeReviewTerminalReasonCopy(terminalReason);
    if (terminalReasonCopy) return terminalReasonCopy.checkSummary;
  }
  // Fixed sentence, never the callback text: a commit status renders on the merge
  // request, which may be public. See the failure row in the Kilo app for detail.
  if (reviewStatus === 'failed') return 'Kilo Code Review failed';
  return undefined;
}

/**
 * Replace the PR summary comment with an outcome notice, collapsing whatever it
 * held into the review history block first.
 *
 * A run that fails never reaches the agent's own comment update, so without this
 * the thread still shows the previous run's summary as though it were current.
 * Composing through `appendPreviousReviewSummaryHistory` keeps the same
 * accumulating history the success path builds: each run's summary, review or
 * failure notice, is pushed into the collapsed block rather than discarded.
 *
 * `notice` is trusted, pre-authored markdown. Never pass a raw `error_message`:
 * this is published to the pull request, which may be public.
 */
async function upsertFailureSummaryComment(
  review: CloudAgentCodeReview,
  integration: PlatformIntegration,
  notice: string,
  gitlabAccessToken?: string,
  clientScope?: GitHubInstallationClientScope
): Promise<void> {
  const platform = parseCodeReviewPlatform(review.platform);
  if (platform === PLATFORM.BITBUCKET) return;

  // `previous_summary_body` is snapshotted at dispatch, before the agent runs,
  // so it is already populated by the time a failure lands here.
  const body = appendPreviousReviewSummaryHistory(
    notice,
    review.previous_summary_body,
    review.previous_summary_head_sha,
    { maxBodyCharacters: GITHUB_COMMENT_MAX_CHARACTERS }
  );

  if (platform === PLATFORM.GITHUB && integration.platform_installation_id) {
    const [repoOwner, repoName] = review.repo_full_name.split('/');
    const appType: GitHubAppType = integration.github_app_type || 'standard';
    const purpose =
      integration.github_connection_role === 'agent_only' ? 'code_review' : 'workflow';
    const existing = await findKiloReviewComment(
      integration.platform_installation_id,
      repoOwner,
      repoName,
      review.pr_number,
      appType,
      integration.id,
      purpose,
      clientScope
    );

    if (existing) {
      await updateKiloReviewComment(
        integration.platform_installation_id,
        repoOwner,
        repoName,
        existing.commentId,
        body,
        appType,
        integration.id,
        purpose,
        clientScope
      );
    } else {
      await createPRComment(
        integration.platform_installation_id,
        repoOwner,
        repoName,
        review.pr_number,
        body,
        appType,
        integration.id,
        purpose,
        clientScope
      );
    }

    logExceptInTest(
      `[code-review-status] Upserted failure summary on ${review.repo_full_name}#${review.pr_number}`
    );
    return;
  }

  if (platform === PLATFORM.GITLAB) {
    const instanceUrl = getGitLabInstanceUrl(integration);
    const accessToken =
      gitlabAccessToken ??
      (await resolveGitLabAccessToken(
        integration,
        review.platform_project_id,
        review.gitlab_instance_url
      ));
    const existing = await findKiloReviewNote(
      accessToken,
      review.repo_full_name,
      review.pr_number,
      instanceUrl
    );

    if (existing) {
      await updateKiloReviewNote(
        accessToken,
        review.repo_full_name,
        review.pr_number,
        existing.noteId,
        body,
        instanceUrl
      );
    } else {
      await createMRNote(accessToken, review.repo_full_name, review.pr_number, body, instanceUrl);
    }

    logExceptInTest(
      `[code-review-status] Upserted failure summary on GitLab MR ${review.repo_full_name}!${review.pr_number}`
    );
  }
}

/**
 * Create the fixed "summary not published" notice as a new GitLab note.
 *
 * Unlike {@link upsertFailureSummaryComment}, this never updates an existing
 * note: a confirmed-missing publication must not overwrite a prior good
 * summary. The body still starts with the canonical marker so a later run can
 * find and replace it in place. `notice` is trusted, pre-authored markdown.
 */
async function createGitLabFailureSummaryNotice(
  review: CloudAgentCodeReview,
  integration: PlatformIntegration,
  notice: string,
  gitlabAccessToken?: string
): Promise<void> {
  const body = appendPreviousReviewSummaryHistory(
    notice,
    review.previous_summary_body,
    review.previous_summary_head_sha,
    { maxBodyCharacters: GITHUB_COMMENT_MAX_CHARACTERS }
  );
  const instanceUrl = getGitLabInstanceUrl(integration);
  const accessToken =
    gitlabAccessToken ??
    (await resolveGitLabAccessToken(
      integration,
      review.platform_project_id,
      review.gitlab_instance_url
    ));

  await createMRNote(accessToken, review.repo_full_name, review.pr_number, body, instanceUrl);

  logExceptInTest(
    `[code-review-status] Created missing-summary notice on GitLab MR ${review.repo_full_name}!${review.pr_number}`
  );
}

/**
 * Reject a GitLab completed callback whose identifiers do not match the stored
 * pre-write state before any verification or completion claim. Returns a stale
 * message when the callback belongs to a superseded attempt/session/CLI, or
 * null when it matches.
 */
function resolveStaleGitLabCompletionMessage(params: {
  attemptId?: string;
  sessionId?: string;
  cliSessionId?: string;
  latestAttempt: CloudAgentCodeReviewAttempt | null;
  reviewSessionId: string | null;
}): string | null {
  const { attemptId, sessionId, cliSessionId, latestAttempt, reviewSessionId } = params;

  if (attemptId && latestAttempt && attemptId !== latestAttempt.id) {
    return 'Stale callback from superseded attempt';
  }
  if (
    cliSessionId &&
    latestAttempt?.cli_session_id &&
    cliSessionId !== latestAttempt.cli_session_id
  ) {
    return 'Stale callback from superseded attempt';
  }
  // The accepted attempt's own pre-write session fences the callback: a stamped
  // session that moved rejects, and an unstamped attempt accepts a new session
  // only when the callback carries its explicit attempt identity. The parent
  // session is a fallback solely for a callback with no matching accepted
  // attempt, so a fresh session for a still-unstamped attempt is not rejected
  // because the parent still names the prior one.
  if (sessionId) {
    const acceptedSession = latestAttempt?.session_id ?? null;
    if (acceptedSession !== null) {
      if (acceptedSession !== sessionId) return 'Stale callback from superseded session';
    } else {
      const matchesAcceptedAttempt = attemptId !== undefined && attemptId === latestAttempt?.id;
      if (!matchesAcceptedAttempt && reviewSessionId && sessionId !== reviewSessionId) {
        return 'Stale callback from superseded session';
      }
    }
  }

  return null;
}

/**
 * Which step of the completion-time GitLab observation ran when it failed:
 * the instance resolution, the credential broker, or the note observation.
 * A thrown step is reported on its own so the failing call is provable from
 * one bounded log line.
 */
type GitLabSummaryLookupStep = 'instance' | 'credential' | 'observation';

/**
 * The bounded failure of one completion-time GitLab observation. The fields
 * are what the log line emits: the provider's HTTP status, the credential
 * broker's typed answer, or an error category. A token, a note body and the
 * instance URL never take part.
 */
type GitLabSummaryLookupFailure = {
  gitlabCall: GitLabSummaryLookupStep | 'user' | 'notes';
  gitlabStatus?: number;
  credentialStatus?: GitLabCredentialBrokerStatus;
  errorCategory?: 'timeout' | 'network' | 'other';
  errorName?: string;
};

function describeGitLabSummaryLookupFailure(
  step: GitLabSummaryLookupStep,
  error: unknown
): GitLabSummaryLookupFailure {
  if (error instanceof GitLabNotesObservationError) {
    return { gitlabCall: error.operation, gitlabStatus: error.status };
  }
  if (error instanceof GitLabCredentialResolutionError) {
    return { gitlabCall: 'credential', credentialStatus: error.brokerStatus };
  }
  // A listing budget aborts with its own error class, while a single request
  // deadline rejects with an error or DOMException named TimeoutError.
  if (
    error instanceof GitLabListingTimeoutError ||
    sanitizeGitLabErrorName(error) === 'TimeoutError'
  ) {
    return { gitlabCall: step, errorCategory: 'timeout' };
  }
  if (error instanceof GitLabInstanceUrlError) {
    // Name resolution is the one transport failure this observation names. An
    // invalid or disallowed URL is a policy answer, not a network one.
    return error.transient
      ? { gitlabCall: 'instance', errorCategory: 'network' }
      : {
          gitlabCall: 'instance',
          errorCategory: 'other',
          errorName: sanitizeGitLabErrorName(error),
        };
  }
  // A TypeError alone does not identify a transport failure: the same class
  // covers a malformed value. Report it by name instead of guessing network.
  return { gitlabCall: step, errorCategory: 'other', errorName: sanitizeGitLabErrorName(error) };
}

/**
 * Observe a GitLab MR's notes once and decide whether this completion
 * published a summary. The caller resolves the access token once and maps a
 * thrown lookup to an unknown `lookup_error`, so this never reads a failure as
 * a confirmed missing publication.
 */
async function verifyGitLabSummaryForCompletion(params: {
  review: CloudAgentCodeReview;
  integration: PlatformIntegration;
  accessToken: string;
  attempt: CloudAgentCodeReviewAttempt | null;
}): Promise<GitLabReviewSummaryVerification> {
  const { review, integration, accessToken, attempt } = params;
  const observation = await observeKiloReviewNotes(
    accessToken,
    review.repo_full_name,
    review.pr_number,
    getGitLabInstanceUrl(integration)
  );
  return verifyGitLabReviewSummaryPublication({
    observation,
    attemptId: attempt?.id ?? null,
    attemptStartedAt: attempt?.started_at ?? attempt?.created_at ?? null,
    previousSummaryBody: review.previous_summary_body,
    previousSummaryObserved: review.previous_summary_observed,
  });
}

/**
 * Update the GitHub Check Run or GitLab commit status for a review.
 * Non-blocking — errors are logged but don't fail the callback.
 */
async function updatePRGateCheck(
  review: CloudAgentCodeReview,
  integration: PlatformIntegration,
  reviewStatus: string,
  attemptId: string,
  errorMessage?: string,
  terminalReason?: CodeReviewTerminalReason,
  gitlabAccessToken?: string,
  gateResult?: 'pass' | 'fail',
  clientScope?: GitHubInstallationClientScope
) {
  const platform = parseCodeReviewPlatform(review.platform);
  if (platform === PLATFORM.BITBUCKET) return;
  const detailsUrl = `${APP_URL}/code-reviews/${review.id}`;

  const checkRunMapping = mapStatusToCheckRun(
    reviewStatus,
    errorMessage,
    terminalReason,
    gateResult
  );
  if (!checkRunMapping) return; // unsupported status (e.g. 'queued') — nothing to update

  if (platform === PLATFORM.GITHUB && integration.platform_installation_id) {
    // GitHub: update Check Run (only if we have a check_run_id)
    if (!review.check_run_id) return;

    const [repoOwner, repoName] = review.repo_full_name.split('/');
    const purpose =
      integration.github_connection_role === 'agent_only' ? 'code_review' : 'workflow';

    await updateCheckRun(
      integration.platform_installation_id,
      repoOwner,
      repoName,
      review.check_run_id,
      {
        status: checkRunMapping.status,
        conclusion: checkRunMapping.conclusion,
        detailsUrl,
        output: {
          title: checkRunMapping.title,
          summary: checkRunMapping.summary,
        },
      },
      integration.github_app_type ?? 'standard',
      integration.id,
      purpose,
      clientScope
    );

    logExceptInTest(
      `[code-review-status] Updated check run for ${review.repo_full_name}#${review.pr_number}`,
      {
        status: checkRunMapping.status,
        conclusion: checkRunMapping.conclusion,
      }
    );
  } else if (platform === PLATFORM.GITLAB) {
    // GitLab: update commit status. GitLab cannot apply a second 'running'
    // status: its run event only moves pending -> running, and a repeated post
    // answers 400. A later running callback usually only adds session metadata,
    // but skip its post only when GitLab already confirmed running for this
    // exact commit from this attempt. A failed or timed-out first post leaves no
    // confirmation and retries; a new head commit, such as a merge-commit
    // migration, does not match and gets its own status. The attempt scope keeps
    // a delayed confirmation write from an attempt a retry replaced from
    // skipping the retry's post.
    if (
      reviewStatus === 'running' &&
      review.status === 'running' &&
      review.gitlab_running_status_sha === review.head_sha &&
      review.gitlab_running_status_attempt_id === attemptId
    ) {
      return;
    }

    const instanceUrl = getGitLabInstanceUrl(integration);
    const projectId = review.platform_project_id;
    const accessToken =
      gitlabAccessToken ??
      (await resolveGitLabAccessToken(integration, projectId, review.gitlab_instance_url));

    const state = mapStatusToGitLabState(reviewStatus, gateResult);
    const ref = await resolveGitLabCommitStatusRef({
      accessToken,
      projectId: projectId ?? review.repo_full_name,
      mergeRequestIid: review.pr_number,
      sha: review.head_sha,
      instanceUrl,
      fallbackRef: review.head_ref,
    });

    const outcome = await setCommitStatus(
      accessToken,
      projectId ?? review.repo_full_name,
      review.head_sha,
      state,
      {
        targetUrl: detailsUrl,
        description: getGitLabStatusDescription(
          reviewStatus,
          errorMessage,
          terminalReason,
          gateResult
        ),
        ref,
      },
      instanceUrl
    );

    if (state === 'running') {
      try {
        await recordGitLabRunningStatus({
          codeReviewId: review.id,
          attemptId,
          sha: review.head_sha,
        });
      } catch {
        // Best effort: a lost confirmation only makes a later running callback
        // post a duplicate that the adapter accepts. The raw error can carry the
        // bound review ID and commit, so log only the stable event.
        logExceptInTest('[code-review-status] Failed to record GitLab running status', {
          reason: 'write_failed',
        });
      }
    }

    // The adapter already emitted the stable duplicate event. Do not report a
    // status update that GitLab refused as a new one.
    if (outcome === 'already-running') return;

    logExceptInTest(
      `[code-review-status] Updated commit status for GitLab MR ${review.repo_full_name}!${review.pr_number}`,
      { state }
    );
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ reviewId: string }> }
) {
  try {
    const { reviewId } = await params;
    const callbackAttemptId = req.nextUrl.searchParams.get('attemptId') ?? '';
    const admission = await authorizeInternalServiceRequest(
      req,
      'code_review_status',
      'code_review_status',
      async () => {
        const callbackToken = req.headers.get(CALLBACK_TOKEN_HEADER);
        let secret = '';
        if (callbackToken) {
          const read = await readServerSecret('CALLBACK_TOKEN_SECRET').catch(() => null);
          if (read === null) {
            logExceptInTest('[code-review-status] Callback token secret unavailable', { reviewId });
            return NextResponse.json({ error: 'Service temporarily unavailable' }, { status: 503 });
          }
          secret = read;
        }
        const valid =
          !!secret &&
          (await verifyCallbackToken({
            token: callbackToken,
            secret,
            scope: CODE_REVIEW_STATUS_CALLBACK_SCOPE,
            resourceParts: [reviewId, callbackAttemptId],
            observation: { receiver: 'web', caller: req.headers.get('x-kilo-caller') },
          }));
        return valid ? null : NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
    );
    if (admission instanceof NextResponse) return admission;
    let proofAttempt: CloudAgentCodeReviewAttempt | null = null;
    let stsPreloaded: Promise<
      | {
          ok: true;
          value: [CloudAgentCodeReview | null, CloudAgentCodeReviewAttempt | null];
        }
      | { ok: false; error: unknown }
    > | null = null;
    if (admission.credential === 'sts') {
      const token = req.headers.get(CODE_REVIEW_ATTEMPT_PROOF_HEADER);
      if (
        !token ||
        !z.uuid().safeParse(reviewId).success ||
        !z.uuidv4().safeParse(callbackAttemptId).success
      ) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      const secret = await readServerSecret('CALLBACK_TOKEN_SECRET').catch(() => null);
      if (!secret) {
        return NextResponse.json({ error: 'Service temporarily unavailable' }, { status: 503 });
      }
      const validProof = await verifyCallbackToken({
        token,
        secret,
        scope: CODE_REVIEW_ATTEMPT_PROOF_SCOPE,
        resourceParts: [reviewId, callbackAttemptId],
      });
      if (!validProof) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      // Start the review reads concurrently with the proof attempt read and
      // capture their rejection: a pending or failing sibling must never
      // delay the proof gate or turn its 401 (or a 400 payload rejection) into
      // a 500, while a sibling failure still fails fast. Their results are
      // awaited only after the payload gate.
      stsPreloaded = Promise.all([
        getCodeReviewById(reviewId),
        getLatestCodeReviewAttempt(reviewId),
      ]).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error })
      );
      proofAttempt = await getCodeReviewAttemptForReview(reviewId, callbackAttemptId);
      if (!proofAttempt) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
    }

    const rawBody: unknown = await req.json();
    const parsedPayload = StatusUpdatePayloadSchema.safeParse(rawBody);
    if (!parsedPayload.success) {
      return NextResponse.json({ error: 'Invalid callback payload' }, { status: 400 });
    }

    const rawPayload = parsedPayload.data;
    const attemptId = callbackAttemptId || undefined;
    const normalizedPayload = normalizePayload(rawPayload);
    let status = normalizedPayload.status;
    const sessionId = normalizedPayload.sessionId;
    const cliSessionId = normalizedPayload.cliSessionId;
    const errorMessage = normalizedPayload.errorMessage;
    let terminalReason = normalizedPayload.terminalReason;
    const gateResult = normalizedPayload.gateResult;
    const failure = normalizedPayload.failure;
    const executionId = rawPayload.executionId;
    const validGateResult = gateResult;

    const loggableErrorMessage = getLoggableStatusErrorMessage(errorMessage, terminalReason);
    logExceptInTest('[code-review-status] Received status update', {
      reviewId,
      attemptId,
      sessionId,
      cliSessionId,
      status,
      hasError: !!errorMessage,
      ...(loggableErrorMessage ? { errorMessage: loggableErrorMessage } : {}),
      // Bounded enum, never free text. It already splits an assistant rate
      // limit or provider rejection by whose key failed (BYOK or managed), so
      // Axiom can separate expected account limits from platform failures
      // without reading the database.
      ...(terminalReason ? { terminalReason } : {}),
    });

    // Get current review to check if update is needed. The latest attempt read
    // depends only on the review id, so run both reads in one round trip.
    let review: CloudAgentCodeReview | null;
    let initialLatestAttempt: CloudAgentCodeReviewAttempt | null;
    if (stsPreloaded) {
      const preloaded = await stsPreloaded;
      if (!preloaded.ok) throw preloaded.error;
      [review, initialLatestAttempt] = preloaded.value;
    } else {
      [review, initialLatestAttempt] = await Promise.all([
        getCodeReviewById(reviewId),
        getLatestCodeReviewAttempt(reviewId),
      ]);
    }

    if (!review) {
      logExceptInTest('[code-review-status] Review not found', { reviewId });
      return NextResponse.json({ error: 'Review not found' }, { status: 404 });
    }

    // The first GitHub `running` callback carries no session; the session
    // callback that follows owns the single in-progress check-run update.
    const gateCheckOwnedBySessionCallback =
      status === 'running' && !sessionId && review.platform === PLATFORM.GITHUB;

    const manualConfig = getManualCodeReviewConfig(review);
    const isManualReview = manualConfig !== null;
    const shouldPublishToProvider = shouldPublishCodeReviewToProvider(review);
    const githubClientScope = createGitHubInstallationClientScope();

    // Every provider side effect below runs with the review owner's own integration. A review
    // row whose integration belongs to another owner resolves to null, so the completion still
    // records while no foreign credential is used.
    const reviewOwner = reviewOwnerScope(review);
    let ownerScopedIntegrationResolutionPromise: Promise<IntegrationResolution> | null = null;
    const getOwnerScopedIntegrationResolution = (): Promise<IntegrationResolution> => {
      if (!shouldPublishToProvider || !reviewOwner) {
        return Promise.resolve({ integration: null, unavailableReason: 'missing' });
      }
      ownerScopedIntegrationResolutionPromise ??= resolveReviewProviderIntegrationState(
        review,
        reviewOwner
      );
      return ownerScopedIntegrationResolutionPromise;
    };
    const getOwnerScopedIntegration = async (): Promise<PlatformIntegration | null> =>
      (await getOwnerScopedIntegrationResolution()).integration;

    const callbackCompletedAt = new Date();
    let attempt!: CloudAgentCodeReviewAttempt;
    let latestAttempt = initialLatestAttempt;
    // Publication eligibility uses the row state before transitionCodeReviewCallback
    // writes session_id through the callback update.
    const preUpdateAttemptId = latestAttempt?.id ?? null;
    const preUpdateAttemptSessionId = latestAttempt?.session_id ?? null;
    const preUpdateReviewSessionId = review.session_id;
    let publicationWriteFailed = false;
    let publicationOutcomeRecorded = false;
    let publicationObservation: SummaryPublicationObservation = { kind: 'not_read' };
    let analyticsCompletionApplied = false;
    let committedUsage: CommittedCodeReviewUsage | null = null;

    const reviewIsTerminal =
      review.status === 'completed' || review.status === 'failed' || review.status === 'cancelled';

    // GitLab posts its own summary note, so a completed provider review has no
    // platform-verified publication signal. Verify the note before either
    // completion claim, using one bounded observation the success path reuses
    // instead of re-fetching. Kilo-only and already-terminal reviews skip this
    // and keep their existing paths.
    let providerReview = review;
    let gitlabVerifiedNote: { noteId: number; body: string } | null = null;
    let verifiedNoteStatus: CodeReviewPublicationStatus | null = null;
    let gitlabPublicationAccessToken: string | undefined;
    // Set when the token broker already refused this request, so the provider
    // effects below must not ask it again.
    let gitlabTokenUnavailable = false;
    let gitlabMissingSummaryApplied = false;

    if (
      status === 'completed' &&
      review.platform === PLATFORM.GITLAB &&
      shouldPublishToProvider &&
      !reviewIsTerminal
    ) {
      const staleMessage = resolveStaleGitLabCompletionMessage({
        attemptId,
        sessionId,
        cliSessionId,
        latestAttempt,
        reviewSessionId: review.session_id,
      });
      if (staleMessage) {
        logExceptInTest('[code-review-status] Stale GitLab completion callback', {
          reviewId,
          attemptId,
          sessionId,
          cliSessionId,
          requestedStatus: status,
        });
        return NextResponse.json({ success: true, message: staleMessage });
      }

      const callbackDelivery = readCallbackDeliveryAttempt(req.headers);
      const integrationResolution = await getOwnerScopedIntegrationResolution();
      const integration = integrationResolution.integration;
      if (!integration) {
        const unhealthy = integrationResolution.unavailableReason === 'unhealthy';
        logExceptInTest('[code-review-status] code_review_gitlab_summary_unverified', {
          reviewId,
          attemptId,
          sessionId,
          cliSessionId,
          reason: unhealthy ? 'integration_unhealthy' : 'integration_unavailable',
          ...(callbackDelivery
            ? {
                deliveryAttempt: callbackDelivery.attempt,
                deliveryAttemptLimit: callbackDelivery.limit,
              }
            : {}),
          finalDelivery: callbackDelivery?.last ?? false,
        });
        if (!unhealthy || !callbackDelivery?.last) {
          return NextResponse.json(
            {
              error: 'GitLab review summary could not be verified',
              reason: 'code_review_gitlab_summary_unverified',
            },
            { status: 500 }
          );
        }
        // The integration exists for this review but is no longer active and
        // healthy. The last delivery must still claim completion, recording the
        // publication outcome as unknown without using a provider credential.
        verifiedNoteStatus = CodeReviewPublicationStatus.Unknown;
      }

      // Resolve the access token once and reuse it for the observation and every
      // later provider effect. A token or lookup failure is an unknown
      // `lookup_error`, never a confirmed missing publication.
      let verification: GitLabReviewSummaryVerification | null = null;
      let lookupFailure: GitLabSummaryLookupFailure | null = null;
      let lookupStep: GitLabSummaryLookupStep = 'instance';
      if (integration) {
        try {
          const instanceUrl = await ensureGitLabReviewInstance(integration, providerReview);
          if (!instanceUrl) {
            lookupFailure = { gitlabCall: 'instance' };
          } else {
            if (!providerReview.gitlab_instance_url)
              providerReview = { ...providerReview, gitlab_instance_url: instanceUrl };
            lookupStep = 'credential';
            gitlabPublicationAccessToken = await resolveGitLabAccessToken(
              integration,
              review.platform_project_id,
              instanceUrl
            );
            lookupStep = 'observation';
            verification = await verifyGitLabSummaryForCompletion({
              review,
              integration,
              accessToken: gitlabPublicationAccessToken,
              attempt: latestAttempt,
            });
          }
        } catch (error) {
          lookupFailure = describeGitLabSummaryLookupFailure(lookupStep, error);
        }
        if (verification === null) verification = { kind: 'unknown', reason: 'lookup_error' };
      }

      if (integration && verification && verification.kind === 'unknown') {
        // A lookup error, changed author identity, or incomplete scan is not a
        // missing publication. It stays retryable while the sender has attempts
        // left, so a transient failure or a note that lands late can still
        // resolve. The sender's last attempt must not leave the review running,
        // so it claims completion with the outcome recorded as unknown below.
        logExceptInTest('[code-review-status] code_review_gitlab_summary_unverified', {
          reviewId,
          attemptId,
          sessionId,
          cliSessionId,
          reason: verification.reason,
          ...(lookupFailure ?? {}),
          ...(callbackDelivery
            ? {
                deliveryAttempt: callbackDelivery.attempt,
                deliveryAttemptLimit: callbackDelivery.limit,
              }
            : {}),
          finalDelivery: callbackDelivery?.last ?? false,
        });
        if (!callbackDelivery?.last) {
          return NextResponse.json(
            {
              error: 'GitLab review summary could not be verified',
              reason: 'code_review_gitlab_summary_unverified',
            },
            { status: 500 }
          );
        }
        verifiedNoteStatus = CodeReviewPublicationStatus.Unknown;
        // Only an instance or credential lookup can leave the token unresolved.
        // An observation failure kept its token, so its provider effects still
        // run as before.
        gitlabTokenUnavailable =
          gitlabPublicationAccessToken === undefined &&
          (lookupFailure?.gitlabCall === 'instance' || lookupFailure?.gitlabCall === 'credential');
      } else if (integration && verification && verification.kind === 'verified') {
        gitlabVerifiedNote = { noteId: verification.noteId, body: verification.body };
        verifiedNoteStatus = verification.status;
      } else if (integration && verification) {
        // Confirmed missing. Terminalize the accepted attempt and the parent
        // atomically, then fall through to the shared failed-only effects.
        const acceptedAttempt = latestAttempt;
        if (!preUpdateAttemptId || !acceptedAttempt) {
          logExceptInTest('[code-review-status] code_review_gitlab_summary_unverified', {
            reviewId,
            reason: 'no_accepted_attempt',
          });
          return NextResponse.json(
            {
              error: 'GitLab review summary could not be verified',
              reason: 'code_review_gitlab_summary_unverified',
            },
            { status: 500 }
          );
        }

        const missingReason: CodeReviewTerminalReason = 'review_summary_not_published';
        const missingSentence =
          getCodeReviewTerminalReasonCopy(missingReason)?.message ??
          'The review finished, but its summary was not published to the merge request.';
        const failureOutcome = await failCodeReviewAttemptAndParentForMissingPublication({
          codeReviewId: reviewId,
          attemptId: preUpdateAttemptId,
          sessionId,
          cliSessionId,
          errorMessage: missingSentence,
        });

        if (failureOutcome === 'write_failed') {
          logExceptInTest('[code-review-status] code_review_gitlab_summary_missing_write_failed', {
            reviewId,
            attemptId: preUpdateAttemptId,
          });
          return NextResponse.json(
            { error: 'Failed to record missing GitLab review summary' },
            { status: 500 }
          );
        }

        if (failureOutcome !== 'applied') {
          logExceptInTest('[code-review-status] GitLab missing-summary claim lost', {
            reviewId,
            attemptId: preUpdateAttemptId,
            outcome: failureOutcome,
          });
          return NextResponse.json({
            success: true,
            message:
              failureOutcome === 'terminal'
                ? 'Review already in terminal state'
                : 'Stale callback from superseded attempt',
          });
        }

        logCodeReviewPublicationOutcome({
          provider: 'gitlab',
          status: 'missing',
          reviewId,
          attemptId: preUpdateAttemptId,
        });

        status = 'failed';
        terminalReason = missingReason;
        gitlabMissingSummaryApplied = true;
      }
    }

    // Code-owned council outcome for a completed council run. Set on whichever completion path
    // runs below, then used to drive the merge gate (the council LLM never sets `gateResult`).
    let councilResult: CodeReviewCouncilResult | null = null;
    // Set when the findings stored with this completion reach the owner's merge-gate threshold.
    // The agent reports `gateResult` itself, so a `pass` never overrides its own findings.
    let storedFindingsBlockMerge = false;
    // Council-config source for AUTOMATED (webhook) council reviews, which carry no `manual_config`.
    // Fetched once (only for completed council reviews without a manual config) and reused on
    // whichever completion path runs. Manual/standard reviews skip the lookup.
    const councilOrgAgentConfig: CodeReviewAgentConfig | null =
      status === 'completed' &&
      review.review_type === 'council' &&
      getManualCodeReviewConfig(review) === null
        ? await resolveOrgCodeReviewAgentConfig(review)
        : null;
    // Server-side key used to derive the run-scoped manifest nonce that the coordinator
    // prompt embedded. Required when parsing the council manifest so a quoted/injected
    // marker cannot satisfy the merge gate. An unreadable secret is retryable, never a
    // silent fallback to an unkeyed nonce.
    let councilCallbackTokenSecret = '';
    if (status === 'completed' && review.review_type === 'council') {
      const secret = await readServerSecret('CALLBACK_TOKEN_SECRET').catch(() => null);
      if (!secret) {
        logExceptInTest('[code-review-status] Council callback token secret unavailable', {
          reviewId,
        });
        return NextResponse.json({ error: 'Service temporarily unavailable' }, { status: 503 });
      }
      councilCallbackTokenSecret = secret;
    }

    let deferredAttemptTransition: {
      codeReviewId: string;
      attemptId: string;
      status: 'failed';
      errorMessage: string;
      terminalReason: CodeReviewTerminalReason;
      completedAt: Date;
    } | null = null;
    let retrySourceAttempt: CloudAgentCodeReviewAttempt | undefined;
    let terminalOwnerResolutionUnavailable = false;
    const callbackAttemptFields = {
      codeReviewId: reviewId,
      attemptId: attemptId ?? undefined,
      verifiedAttempt:
        initialLatestAttempt && initialLatestAttempt.id === attemptId
          ? initialLatestAttempt
          : (proofAttempt ?? undefined),
      status,
      sessionId,
      cliSessionId,
      executionId,
      errorMessage,
      terminalReason,
      startedAt: status === 'running' ? callbackCompletedAt : undefined,
      completedAt:
        status === 'completed' || status === 'failed' || status === 'cancelled'
          ? callbackCompletedAt
          : undefined,
    };

    const staleTerminalAttemptResponse = (attemptRow: CloudAgentCodeReviewAttempt) => {
      logExceptInTest('[code-review-status] Stale callback for a terminal attempt', {
        reviewId,
        attemptId: attemptRow.id,
        attemptStatus: attemptRow.status,
        requestedStatus: status,
      });
      return NextResponse.json({ success: true, message: 'Stale callback for a terminal attempt' });
    };

    const staleSupersededAttemptResponse = (
      attemptRow: CloudAgentCodeReviewAttempt,
      latestAttemptId: string | null
    ) => {
      logExceptInTest('[code-review-status] Stale callback updated old attempt, skipping parent', {
        reviewId,
        attemptId: attemptRow.id,
        latestAttemptId,
        requestedStatus: status,
      });
      return NextResponse.json({
        success: true,
        message: 'Stale callback from superseded attempt',
      });
    };

    const staleSessionResponse = () => {
      logExceptInTest(
        '[code-review-status] Stale callback from superseded session, skipping update',
        {
          reviewId,
          callbackSessionId: sessionId,
          reviewSessionId: review.session_id,
          requestedStatus: status,
        }
      );
      return NextResponse.json({
        success: true,
        message: 'Stale callback from superseded session',
      });
    };

    const unclaimedAttemptResponse = (attemptRow: CloudAgentCodeReviewAttempt) => {
      logExceptInTest('[code-review-status] Callback attempt was not claimed', {
        reviewId,
        attemptId: attemptRow.id,
        attemptStatus: attemptRow.status,
        requestedStatus: status,
      });
      return NextResponse.json({ success: true, message: 'Callback attempt was not claimed' });
    };

    const handleTransitionOutcome = (
      transition: CodeReviewCallbackTransitionResult,
      options: { allowAttemptNotClaimed?: boolean } = {}
    ): NextResponse | null => {
      if (transition.outcome === 'stale-attempt') {
        return staleSupersededAttemptResponse(
          transition.attempt,
          transition.latestAttempt?.id ?? null
        );
      }
      if (transition.outcome === 'stale-session') {
        return staleSessionResponse();
      }
      if (transition.outcome === 'attempt-not-claimed' && !options.allowAttemptNotClaimed) {
        return status === 'running'
          ? unclaimedAttemptResponse(transition.attempt)
          : staleTerminalAttemptResponse(transition.attempt);
      }
      return null;
    };

    if (gitlabMissingSummaryApplied) {
      // The confirmed-missing path already failed the parent and the accepted
      // attempt in one transaction. Skip both completion claims; the shared
      // failed-only effects run below.
      if (!latestAttempt) {
        throw new Error('Missing-summary claim lost its accepted attempt');
      }
      attempt = latestAttempt;
    } else if (
      status === 'completed' &&
      review.platform !== PLATFORM.BITBUCKET &&
      latestAttempt?.analytics_enabled_at_dispatch === true
    ) {
      const capture = parseCodeReviewAnalyticsManifest(rawPayload.lastAssistantMessageText, {
        assistantTextWasOmitted:
          rawPayload.lastAssistantMessageText === undefined &&
          rawPayload.lastAssistantMessageTextTruncation?.retainedUtf8ByteLength === 0,
      });
      if (
        capture.status === 'captured' &&
        capture.manifest.findings.length > 0 &&
        review.review_type !== 'council' &&
        !isManualReview
      ) {
        const threshold = (await resolveOrgCodeReviewAgentConfig(review))?.gate_threshold ?? 'off';
        storedFindingsBlockMerge = capture.manifest.findings.some(finding =>
          BLOCKING_SEVERITIES[threshold].includes(finding.severity)
        );
      }
      // Compute once here: persisted atomically with the completion claim below AND reused to
      // drive the merge gate. `null` for standard (non-council) runs.
      councilResult = computeCouncilResultForReview({
        review,
        lastAssistantMessageText: rawPayload.lastAssistantMessageText,
        orgAgentConfig: councilOrgAgentConfig,
        callbackTokenSecret: councilCallbackTokenSecret,
      });
      const completionResult = await finalizeCompletedCodeReviewWithAnalytics({
        codeReviewId: reviewId,
        sourceAttemptId: attemptId,
        sessionId,
        cliSessionId,
        executionId,
        completedAt: callbackCompletedAt,
        capture,
        // Persist the council outcome atomically with the completion claim, so a council
        // write failure can't leave a completed council review without a result (redelivery
        // would short-circuit on the already-terminal parent). No-op for standard runs.
        councilResult,
      });

      if (completionResult.outcome !== 'applied') {
        // The completion claim did not commit here (redelivery, stale, or
        // already-terminal). Settle the ledger row anyway: a transient settle
        // failure on the first attempt would otherwise lose the terminal event
        // forever, because redelivery short-circuits on this path. The CAS in
        // settleOperation makes the retry safe, and a non-terminal review is a
        // no-op.
        await settleCodeReviewLedgerRow({
          reviewId,
          status: review.status,
          terminalReason: review.terminal_reason,
          triggerSource: review.trigger_source,
        });
        if (
          (completionResult.outcome === 'duplicate' || completionResult.outcome === 'repaired') &&
          status === 'completed' &&
          review.status === 'completed' &&
          review.platform === PLATFORM.GITHUB &&
          preUpdateAttemptId
        ) {
          const integration = await getOwnerScopedIntegration();
          const publicationResult = await recordCodeReviewPublicationOutcome({
            attemptId: preUpdateAttemptId,
            reviewId,
            platform: review.platform,
            platformIntegrationId: integration?.id ?? null,
            review,
            integration,
            clientScope: githubClientScope,
            repoFullName: review.repo_full_name,
            prNumber: review.pr_number,
            previousSummaryBody: review.previous_summary_body,
            previousSummaryObserved: review.previous_summary_observed,
            shouldPublish: shouldPublishToProvider,
          });
          if (publicationResult.result === 'write_failed') {
            return NextResponse.json(
              { error: 'Failed to record code review publication outcome' },
              { status: 500 }
            );
          }
        }
        return NextResponse.json({
          success: true,
          message:
            completionResult.outcome === 'stale'
              ? 'Stale callback from superseded attempt'
              : completionResult.outcome === 'terminal'
                ? 'Review already in terminal state'
                : 'Review completion already processed',
          outcome: completionResult.outcome,
          currentStatus: completionResult.currentStatus,
          terminalReason: completionResult.terminalReason,
        });
      }

      attempt = latestAttempt;
      analyticsCompletionApplied = true;
      committedUsage = completionResult.committedUsage ?? null;
      // The completion claim committed, so settle the ledger row while the
      // memoized integration lookup the gate check and completion effects use
      // overlaps it. Best-effort: a missing admit row skips with a log.
      const [ledgerSettlement] = await Promise.allSettled([
        settleCodeReviewLedgerRow({
          reviewId,
          status: 'completed',
          terminalReason: null,
          triggerSource: review.trigger_source,
        }),
        getOwnerScopedIntegrationResolution(),
      ]);
      if (ledgerSettlement.status === 'rejected') throw ledgerSettlement.reason;
    } else {
      if (isTerminalCodeReviewStatus(review.status)) {
        // Late attempt history is still recorded (for a non-terminal row) while
        // the terminal review short-circuits below.
        const transition = await transitionCodeReviewCallback(callbackAttemptFields);
        const transitionStaleResponse = handleTransitionOutcome(transition, {
          allowAttemptNotClaimed: true,
        });
        if (transitionStaleResponse) return transitionStaleResponse;
        if (
          transition.outcome === 'attempt-not-claimed' &&
          status !== 'running' &&
          transition.attempt.status !== status
        ) {
          return staleTerminalAttemptResponse(transition.attempt);
        }
        attempt = transition.attempt;
        latestAttempt = transition.latestAttempt ?? transition.attempt;
      } else if (shouldAutoRetryCodeReviewFailure(status, terminalReason, errorMessage)) {
        const retryableReview = await getCodeReviewById(reviewId);
        if (!retryableReview || isSupersededReview(retryableReview)) {
          logExceptInTest('[code-review-status] Skipping infra retry for superseded review', {
            reviewId,
            status: retryableReview?.status,
            terminalReason: retryableReview?.terminal_reason,
          });
          return NextResponse.json({ success: true, retried: false, skipped: 'superseded' });
        }

        // Resolve the guarded attempt transition before retry evaluation so
        // stale attempts and superseded sessions cannot escalate or enqueue a
        // retry. The dry run rolls back, leaving the real write for the one
        // transaction that commits it with its parent or retry attempt.
        const preflight = await transitionCodeReviewCallback({
          ...callbackAttemptFields,
          deferInfraRetryAttempt: true,
          dryRun: true,
        });
        const preflightStaleResponse = handleTransitionOutcome(preflight, {
          allowAttemptNotClaimed: true,
        });
        if (preflightStaleResponse) return preflightStaleResponse;
        if (preflight.outcome === 'attempt-not-claimed' && preflight.attempt.status !== status) {
          return staleTerminalAttemptResponse(preflight.attempt);
        }
        if (preflight.outcome === 'attempt-not-claimed' && isInfraRetryAttempt(preflight.attempt)) {
          return staleTerminalAttemptResponse(preflight.attempt);
        }
        if (
          preflight.outcome !== 'attempt-updated' &&
          preflight.outcome !== 'attempt-not-claimed' &&
          preflight.outcome !== 'retry-attempt'
        ) {
          throw new Error(`Unexpected source attempt transition: ${preflight.outcome}`);
        }

        const retryCandidate = preflight.attempt;
        if (preflight.outcome === 'retry-attempt' || isInfraRetryAttempt(retryCandidate)) {
          logExceptInTest('[code-review-status] Fresh retry attempt failed, terminalizing parent', {
            reviewId,
            failedAttemptId: retryCandidate.id,
            retryOfAttemptId: retryCandidate.retry_of_attempt_id,
            retryReason: retryCandidate.retry_reason,
            sessionId,
          });
          if (retryCandidate.retry_reason === USAGE_UNAVAILABLE_RETRY_REASON) {
            // The bounded usage-unavailable retry itself failed, so the bound is
            // spent by definition: escalate instead of leaving a stuck gate.
            warnExceptInTest('[code-review-status] Review needs a manual restart', {
              reviewId,
              failedAttemptId: retryCandidate.id,
              failedCliSessionId:
                retryCandidate.cli_session_id ?? cliSessionId ?? review.cli_session_id ?? null,
              terminalReason,
              reason: 'usage_unavailable_retries_exhausted',
            });
          }
        } else {
          const failedCliSessionId =
            retryCandidate.cli_session_id ?? cliSessionId ?? review.cli_session_id;
          const retryGate = await shouldSkipAutoRetryForFailedSessionUsage({
            reviewId,
            failedAttemptId: retryCandidate.id ?? preUpdateAttemptId ?? '',
            failedCliSessionId,
            reviewCreatedAt: review.created_at,
            failure,
          });

          if (retryGate.skip) {
            // Escalation instead of a silent stuck gate: the spend gate refused
            // the retry, so the next restart is a person's.
            warnExceptInTest('[code-review-status] Review needs a manual restart', {
              reviewId,
              failedAttemptId: retryCandidate.id ?? preUpdateAttemptId ?? '',
              failedCliSessionId: failedCliSessionId ?? null,
              terminalReason,
              reason: retryGate.reason,
            });
          }

          if (!retryGate.skip) {
            let retryAttemptResult: NonNullable<
              CodeReviewCallbackTransitionResult['retryAttemptResult']
            >;
            if (preflight.outcome === 'attempt-updated') {
              // Claim the failed source attempt and queue its retry in one
              // transaction so a crash can never leave the source terminal
              // without the retry that owns the next attempt.
              const sourceClaim = await transitionCodeReviewCallback({
                ...callbackAttemptFields,
                retryAttempt: { retryReason: retryGate.retryReason },
              });
              const staleResponse = handleTransitionOutcome(sourceClaim);
              if (staleResponse) return staleResponse;
              if (sourceClaim.outcome !== 'attempt-updated') {
                throw new Error(`Unexpected source attempt transition: ${sourceClaim.outcome}`);
              }
              if (!sourceClaim.retryAttemptResult) {
                throw new Error('Code review callback transition did not resolve a retry attempt');
              }

              retryAttemptResult = sourceClaim.retryAttemptResult;
              attempt = sourceClaim.attempt;
              retrySourceAttempt = sourceClaim.attempt;
              latestAttempt = sourceClaim.latestAttempt ?? sourceClaim.attempt;
            } else {
              // A duplicate callback for the already-terminal latest attempt
              // still checks whether a retry was already queued for it.
              attempt = preflight.attempt;
              retrySourceAttempt = preflight.attempt;
              latestAttempt = preflight.latestAttempt ?? preflight.attempt;
              retryAttemptResult = await createInfraRetryAttemptIfMissing({
                codeReviewId: reviewId,
                retryOfAttemptId: attempt.id,
                retryReason: retryGate.retryReason,
              });
            }
            {
              if (retryAttemptResult.outcome === 'created') {
                const retryAttempt = retryAttemptResult.attempt;

                try {
                  const latestReview = await getCodeReviewById(reviewId);
                  if (!latestReview || isSupersededReview(latestReview)) {
                    await transitionCodeReviewCallback({
                      codeReviewId: reviewId,
                      attemptId: retryAttempt.id,
                      status: 'cancelled',
                      errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.supersededByNewPush,
                      terminalReason: 'superseded',
                      completedAt: new Date(),
                    });
                    logExceptInTest(
                      '[code-review-status] Skipping fresh retry for superseded review',
                      {
                        reviewId,
                        retryAttemptId: retryAttempt.id,
                        status: latestReview?.status,
                        terminalReason: latestReview?.terminal_reason,
                      }
                    );
                    return NextResponse.json({
                      success: true,
                      retried: false,
                      skipped: 'superseded',
                    });
                  }

                  // A thrown owner lookup must take the same no-token path as a missing
                  // owner or a failed mint: no dispatch, and a known reason on the review.
                  // The failure also stops later lookups for this callback, so the gate and
                  // check publication still run.
                  let retryOwner: Owner | undefined;
                  try {
                    retryOwner = await resolveRetryWorkflowOwner(review);
                  } catch (error) {
                    terminalOwnerResolutionUnavailable = true;
                    warnExceptInTest(
                      '[code-review-status] Retry owner lookup failed; retry not dispatched',
                      {
                        event: 'code_review.retry_owner_lookup_failed',
                        reviewId,
                        error: error instanceof Error ? error.message : String(error),
                      }
                    );
                    retryOwner = undefined;
                  }
                  const retryAuthToken = retryOwner
                    ? await mintRetryWorkflowToken(reviewId, retryOwner)
                    : null;

                  if (!retryAuthToken) {
                    // A retry started with the original dispatch token fails at
                    // prepareSession once that token is older than its one-hour
                    // lifetime. Skip the dispatch and record a known reason instead
                    // of leaving the review with no terminal reason.
                    terminalReason ??= 'sandbox_error';
                    deferredAttemptTransition = {
                      codeReviewId: reviewId,
                      attemptId: retryAttempt.id,
                      status: 'failed',
                      errorMessage: 'Fresh retry workflow token unavailable',
                      terminalReason: 'sandbox_error',
                      completedAt: new Date(),
                    };
                    logExceptInTest('[code-review-status] Fresh retry skipped: no workflow token', {
                      reviewId,
                      failedAttemptId: attempt.id,
                      retryAttemptId: retryAttempt.id,
                      ownerResolved: retryOwner !== undefined,
                    });
                  } else {
                    const retryResult = await codeReviewWorkerClient.retryReviewFresh(reviewId, {
                      sessionId,
                      reason: errorMessage ?? terminalReason ?? 'retryable infra failure',
                      failedAttemptId: attempt.id,
                      retryAttemptId: retryAttempt.id,
                      authToken: retryAuthToken,
                    });

                    if (retryResult.success) {
                      logExceptInTest(
                        '[code-review-status] Scheduled fresh retry after infra failure',
                        {
                          reviewId,
                          failedAttemptId: attempt.id,
                          retryAttemptId: retryAttempt.id,
                          sessionId,
                        }
                      );
                      return NextResponse.json({ success: true, retried: true });
                    }

                    // The retry did not start, so the review falls through to its own
                    // terminal update. Record a known reason when the callback had none.
                    terminalReason ??= 'sandbox_error';
                    deferredAttemptTransition = {
                      codeReviewId: reviewId,
                      attemptId: retryAttempt.id,
                      status: 'failed',
                      errorMessage: 'Worker declined fresh retry after infra failure',
                      terminalReason: 'sandbox_error',
                      completedAt: new Date(),
                    };
                  }
                } catch (retryError) {
                  // Same non-dispatch outcome as a declined retry: the review must not
                  // fall through with no terminal reason.
                  terminalReason ??= 'sandbox_error';
                  deferredAttemptTransition = {
                    codeReviewId: reviewId,
                    attemptId: retryAttempt.id,
                    status: 'failed',
                    errorMessage:
                      retryError instanceof Error ? retryError.message : String(retryError),
                    terminalReason: 'sandbox_error',
                    completedAt: new Date(),
                  };
                  logExceptInTest(
                    '[code-review-status] Fresh retry startup failed, falling through',
                    {
                      reviewId,
                      failedAttemptId: attempt.id,
                      retryAttemptId: retryAttempt.id,
                      error: retryError instanceof Error ? retryError.message : String(retryError),
                    }
                  );
                }
              } else if (retryAttemptResult.outcome === 'existing-for-attempt') {
                logExceptInTest(
                  '[code-review-status] Fresh retry already queued for failed attempt',
                  {
                    reviewId,
                    failedAttemptId: attempt.id,
                    retryAttemptId: retryAttemptResult.attempt.id,
                    sessionId,
                  }
                );
                return NextResponse.json({ success: true, retried: true });
              } else if (retryAttemptResult.outcome === 'existing-for-review') {
                logExceptInTest('[code-review-status] Fresh retry already consumed for review', {
                  reviewId,
                  failedAttemptId: attempt.id,
                  retryAttemptId: retryAttemptResult.attempt.id,
                  sessionId,
                });
                return NextResponse.json({
                  success: true,
                  retried: false,
                  skipped: 'already-retried',
                });
              } else if (retryAttemptResult.outcome === 'skipped-inactive') {
                logExceptInTest('[code-review-status] Skipping infra retry for inactive review', {
                  reviewId,
                  failedAttemptId: attempt.id,
                  reviewStatus: retryAttemptResult.reviewStatus,
                  terminalReason: retryAttemptResult.terminalReason,
                });
                return NextResponse.json({ success: true, retried: false, skipped: 'inactive' });
              }
            }
          }
        }
      }
    }

    // Determine valid transitions based on incoming status
    const isTerminalState =
      review.status === 'completed' || review.status === 'failed' || review.status === 'cancelled';

    if (isTerminalState) {
      // Already in terminal state - skip parent update, but attempt history above is still recorded.
      logExceptInTest('[code-review-status] Review already in terminal state, skipping update', {
        reviewId,
        currentStatus: review.status,
        requestedStatus: status,
      });
      // Settle on this short-circuit path too: a transient settle failure on
      // the first attempt would otherwise lose the terminal event forever,
      // because redelivery lands here before any settle site. The CAS in
      // settleOperation makes the retry safe.
      await settleCodeReviewLedgerRow({
        reviewId,
        status: review.status,
        terminalReason: review.terminal_reason,
        triggerSource: review.trigger_source,
      });
      const terminalUpdatesLatestAttemptSession =
        !!sessionId && preUpdateAttemptId === attempt.id && preUpdateAttemptSessionId === sessionId;
      const terminalSuperseded =
        !!sessionId &&
        !!preUpdateReviewSessionId &&
        sessionId !== preUpdateReviewSessionId &&
        !terminalUpdatesLatestAttemptSession;
      if (
        !terminalSuperseded &&
        status === 'completed' &&
        review.status === 'completed' &&
        review.platform === PLATFORM.GITHUB &&
        preUpdateAttemptId
      ) {
        const integration = await getOwnerScopedIntegration();
        const publicationResult = await recordCodeReviewPublicationOutcome({
          attemptId: preUpdateAttemptId,
          reviewId,
          platform: review.platform,
          platformIntegrationId: integration?.id ?? null,
          review,
          integration,
          clientScope: githubClientScope,
          repoFullName: review.repo_full_name,
          prNumber: review.pr_number,
          previousSummaryBody: review.previous_summary_body,
          previousSummaryObserved: review.previous_summary_observed,
          shouldPublish: shouldPublishToProvider,
        });
        if (publicationResult.result === 'write_failed') {
          return NextResponse.json(
            { error: 'Failed to record code review publication outcome' },
            { status: 500 }
          );
        }
      }
      return NextResponse.json({
        success: true,
        message: 'Review already in terminal state',
        currentStatus: review.status,
        terminalReason: review.terminal_reason,
      });
    }

    /**
     * Records one provider publication outcome and logs it once. The database
     * write is a compare-and-set on a null publication status, so a redelivery
     * that finds a stored outcome emits no second event. Recording is
     * best-effort and never changes the callback result.
     */
    const recordPublication = async (
      attemptId: string,
      provider: string,
      observation: CodeReviewPublicationObservation,
      reason?: string
    ): Promise<void> => {
      if (!isCodeReviewPublicationProvider(provider)) return;
      try {
        const status = classifyCodeReviewPublication(observation);
        const result = await recordCodeReviewAttemptPublicationStatus(attemptId, status);
        // Either non-failure result means an outcome is stored; only the first
        // write emits an event.
        if (result === 'write_failed') return;
        publicationOutcomeRecorded = true;
        if (result !== 'recorded') return;
        logCodeReviewPublicationOutcome({
          provider,
          status,
          reviewId,
          attemptId,
          ...(reason === undefined ? {} : { reason }),
        });
      } catch {
        // Recording is best-effort; it must not change the callback result.
      }
    };

    /**
     * Records a status the verifier already classified. Sharing the verified
     * verdict avoids running the classification policy twice for one observation.
     */
    const recordPublicationStatus = async (
      attemptId: string,
      provider: string,
      status: CodeReviewPublicationStatus
    ): Promise<void> => {
      if (!isCodeReviewPublicationProvider(provider)) return;
      try {
        const result = await recordCodeReviewAttemptPublicationStatus(attemptId, status);
        // Either non-failure result means an outcome is stored; only the first
        // write emits an event.
        if (result === 'write_failed') return;
        publicationOutcomeRecorded = true;
        if (result !== 'recorded') return;
        logCodeReviewPublicationOutcome({ provider, status, reviewId, attemptId });
      } catch {
        // Recording is best-effort; it must not change the callback result.
      }
    };

    const modelNotFoundRuntimeDiagnostics = getModelNotFoundRuntimeDiagnostics(
      rawPayload,
      terminalReason
    );

    let terminalOwnerResolution: TerminalOwnerResolution | undefined;
    let terminalOwnerResolutionPromise: Promise<TerminalOwnerResolution | undefined> | null = null;
    // Any owner lookup that fails for this callback makes every later lookup in
    // the same callback answer undefined instead of retrying the failing
    // dependency. The callers already handle a missing resolution, and the
    // callback must still reach the gate and check publication rather than throw
    // and be treated as a stale redelivery.
    const getTerminalOwnerResolution = (): Promise<TerminalOwnerResolution | undefined> => {
      if (terminalOwnerResolutionUnavailable) return Promise.resolve(undefined);
      terminalOwnerResolutionPromise ??= (async () => {
        try {
          terminalOwnerResolution = await resolveTerminalOwner(review, reviewId);
        } catch (error) {
          terminalOwnerResolutionUnavailable = true;
          warnExceptInTest('[code-review-status] Terminal owner lookup failed', {
            event: 'code_review.terminal_owner_lookup_failed',
            reviewId,
            error: error instanceof Error ? error.message : String(error),
          });
          return undefined;
        }
        return terminalOwnerResolution;
      })();
      return terminalOwnerResolutionPromise;
    };

    // Valid transitions:
    // - queued -> running (orchestrator starting)
    // - running -> running (sessionId update)
    // - running -> completed/failed (callback)
    // - queued -> completed/failed (edge case: immediate failure)

    const parentStatusUpdates = {
      sessionId,
      cliSessionId,
      errorMessage,
      terminalReason,
      startedAt:
        status === 'running'
          ? review.started_at
            ? new Date(review.started_at)
            : new Date()
          : undefined,
      completedAt:
        status === 'completed' || status === 'failed' || status === 'cancelled'
          ? new Date()
          : undefined,
    };
    const isModelNotFoundCancellation =
      status === 'cancelled' && isModelNotFoundFailure(terminalReason, errorMessage);

    // Non-analytics completion path only: persist the council outcome BEFORE marking the
    // review completed. Writing it first means a `completed` council review always has a
    // `council_result`; if this write fails it throws, the callback returns an error, and
    // cloud-agent-next redelivers — retrying finalization — rather than leaving a completed
    // run permanently without a result. The ANALYTICS path is handled above, where
    // council_result is written atomically inside the completion transaction (its parent
    // is already completed by the time control reaches here, so the redelivery-retry design
    // would not hold on that path).
    if (status === 'completed' && review.review_type === 'council' && !analyticsCompletionApplied) {
      councilResult = await finalizeCouncilResultForReview({
        review,
        lastAssistantMessageText: rawPayload.lastAssistantMessageText,
        orgAgentConfig: councilOrgAgentConfig,
        callbackTokenSecret: councilCallbackTokenSecret,
      });
    }

    // Set when this request won a terminal claim whose ledger settlement still
    // runs after the claim; the independent owner/integration reads overlap it.
    let deferredLedgerSettlement: Promise<void> | null = null;

    if (analyticsCompletionApplied) {
      // Parent and accepted attempt completion were claimed with analytics in one transaction.
    } else if (gitlabMissingSummaryApplied) {
      // Parent and accepted attempt were failed with the missing publication in
      // one transaction above. Settle once and run the shared failed effects.
      await settleCodeReviewLedgerRow({
        reviewId,
        status,
        terminalReason: terminalReason ?? null,
        triggerSource: review.trigger_source,
      });
    } else {
      const transition = await transitionCodeReviewCallback({
        ...callbackAttemptFields,
        ...(deferredAttemptTransition ?? {}),
        parent: { updates: parentStatusUpdates },
      });
      const modelCancellationAttemptNotClaimed =
        isModelNotFoundCancellation &&
        transition.outcome === 'attempt-not-claimed' &&
        transition.attempt.status === status;
      const transitionOutcomeResponse = handleTransitionOutcome(transition, {
        allowAttemptNotClaimed: modelCancellationAttemptNotClaimed,
      });
      if (transitionOutcomeResponse) return transitionOutcomeResponse;
      if (transition.outcome === 'parent-not-claimed' || modelCancellationAttemptNotClaimed) {
        if (isModelNotFoundCancellation) {
          logExceptInTest(
            '[code-review-status] Model unavailable cancellation was already persisted, skipping summary upsert',
            { reviewId }
          );
          return NextResponse.json({
            success: true,
            message: 'Review already in terminal state',
          });
        }
        // The parent was terminalized by another caller between the read
        // above and this write; its values stand. Nothing below may run for a
        // terminal review, so stop before the gate check, reaction, summary
        // comment or publication. Settle idempotently the way the other
        // terminal short-circuits do, and answer like them.
        const settledReview = await getCodeReviewById(reviewId);
        const currentStatus = settledReview?.status ?? review.status;
        const currentTerminalReason = settledReview?.terminal_reason ?? review.terminal_reason;
        logExceptInTest('[code-review-status] Review already in terminal state, skipping update', {
          reviewId,
          currentStatus,
          requestedStatus: status,
        });
        await settleCodeReviewLedgerRow({
          reviewId,
          status: currentStatus,
          terminalReason: currentTerminalReason,
          triggerSource: settledReview?.trigger_source ?? review.trigger_source,
        });
        return NextResponse.json({
          success: true,
          message: 'Review already in terminal state',
          // The caller parses this into an enum of the three terminal values, so
          // only a terminal row answers with one and a live row omits it.
          ...(isTerminalCodeReviewStatus(currentStatus)
            ? { currentStatus, terminalReason: currentTerminalReason }
            : {}),
        });
      }
      if (transition.outcome !== 'updated') {
        throw new Error(`Unexpected code review transition outcome: ${transition.outcome}`);
      }
      attempt =
        deferredAttemptTransition && retrySourceAttempt ? retrySourceAttempt : transition.attempt;
      if (!deferredAttemptTransition) {
        latestAttempt = transition.latestAttempt ?? transition.attempt;
      }
      if (isModelNotFoundCancellation) {
        if (modelNotFoundRuntimeDiagnostics) {
          captureRuntimeModelNotFoundDiagnostics({
            reviewId,
            sessionId,
            diagnostics: modelNotFoundRuntimeDiagnostics,
          });
        }
        // The terminal claim committed, so settle the ledger row once. Start it
        // now and overlap the independent owner/integration reads below.
        deferredLedgerSettlement = settleCodeReviewLedgerRow({
          reviewId,
          status,
          terminalReason: terminalReason ?? null,
          triggerSource: review.trigger_source,
        });
      } else {
        // Settle idempotently: a cross-request redelivery of this terminal
        // callback settles through the terminal short-circuit above, where the
        // compare-and-set and the deterministic event uuid make the repeat a
        // no-op. Non-terminal statuses (running) are a no-op.
        committedUsage = transition.committedUsage;
        deferredLedgerSettlement = settleCodeReviewLedgerRow({
          reviewId,
          status,
          terminalReason: terminalReason ?? null,
          triggerSource: review.trigger_source,
        });
      }
    }

    let providerTerminalReason = terminalReason;
    const actionRequiredReason =
      status === 'failed' ? getActionRequiredTerminalReason(terminalReason, errorMessage) : null;
    const failureOwnerResolutionNeeded = status === 'failed' && !isManualReview;

    // Fetch integration once — used for gate check updates and post-completion actions.
    // The ledger settlement, terminal owner resolution and integration read are
    // independent, so overlap them when this request claimed the terminal transition.
    let ownerResolutionForFailure: TerminalOwnerResolution | undefined;
    let integration: PlatformIntegration | null;
    if (deferredLedgerSettlement) {
      const [ledgerSettlement, ownerResolutionResult, integrationResult] = await Promise.allSettled(
        [
          deferredLedgerSettlement,
          failureOwnerResolutionNeeded || status === 'completed'
            ? getTerminalOwnerResolution()
            : Promise.resolve(undefined),
          gateCheckOwnedBySessionCallback ? Promise.resolve(null) : getOwnerScopedIntegration(),
        ]
      );
      if (ledgerSettlement.status === 'rejected') throw ledgerSettlement.reason;
      if (ownerResolutionResult.status === 'rejected') throw ownerResolutionResult.reason;
      if (integrationResult.status === 'rejected') throw integrationResult.reason;
      ownerResolutionForFailure = ownerResolutionResult.value;
      integration = integrationResult.value;
    } else {
      ownerResolutionForFailure = failureOwnerResolutionNeeded
        ? await getTerminalOwnerResolution()
        : undefined;
      integration = gateCheckOwnedBySessionCallback ? null : await getOwnerScopedIntegration();
    }

    if (actionRequiredReason && !isManualReview) {
      const ownerResolution = ownerResolutionForFailure;
      if (ownerResolution) {
        try {
          await disableCodeReviewForActionRequiredFailure({
            owner: ownerResolution.owner,
            platform: parseCodeReviewPlatform(review.platform),
            reviewId,
            platformProjectId: review.platform_project_id,
            reason: actionRequiredReason,
            errorMessage: errorMessage ?? actionRequiredReason,
          });
        } catch (disableError) {
          logExceptInTest(
            '[code-review-status] Failed to disable Code Reviewer for action-required failure:',
            disableError
          );
          captureException(disableError, {
            tags: { source: 'code-review-status-action-required-disable' },
            extra: { reviewId, reason: actionRequiredReason },
          });
        }
      }
    } else if (status === 'failed' && !isManualReview) {
      const ownerResolution = ownerResolutionForFailure;
      if (ownerResolution) {
        try {
          const repeatedCloneTimeoutReason = await disableCodeReviewForRepeatedCloneTimeoutsToday({
            owner: ownerResolution.owner,
            platform: parseCodeReviewPlatform(review.platform),
            reviewId,
            errorMessage,
          });
          if (repeatedCloneTimeoutReason) {
            providerTerminalReason = repeatedCloneTimeoutReason;
          }
        } catch (disableError) {
          logExceptInTest(
            '[code-review-status] Failed to disable Code Reviewer for repeated repository clone timeouts:',
            disableError
          );
          captureException(disableError, {
            tags: { source: 'code-review-status-repeated-clone-timeout-disable' },
            extra: { reviewId },
          });
        }
      }
    }

    if (status === 'completed') {
      if (review.platform === PLATFORM.GITHUB) {
        const publicationResult = await recordCodeReviewPublicationOutcome({
          attemptId: attempt.id,
          reviewId,
          platform: review.platform,
          platformIntegrationId: integration?.id ?? null,
          review,
          integration,
          clientScope: githubClientScope,
          repoFullName: review.repo_full_name,
          prNumber: review.pr_number,
          previousSummaryBody: review.previous_summary_body,
          previousSummaryObserved: review.previous_summary_observed,
          shouldPublish: shouldPublishToProvider,
        });
        publicationObservation = publicationResult.observation;
        publicationWriteFailed = publicationResult.result === 'write_failed';
      } else if (!shouldPublishToProvider) {
        await recordPublication(attempt.id, review.platform, { kind: 'not_applicable' });
      } else if (!integration) {
        await recordPublication(attempt.id, review.platform, { kind: 'unknown' });
      } else if (review.platform === PLATFORM.GITLAB && verifiedNoteStatus !== null) {
        // The verifier classified this note before the completion claim, so the
        // outcome is known without any provider call. Record it here, before
        // the optional token lookup, reaction, billing notice and footer, so a
        // later failure cannot replace a known outcome with `unknown`.
        await recordPublicationStatus(attempt.id, 'gitlab', verifiedNoteStatus);
      } else if (review.platform === PLATFORM.BITBUCKET) {
        // Bitbucket's summary is written by the sandbox CLI. Verify the durable
        // comment through the Code Reviewer bot's broker after the completion
        // claim, but keep the bounded read off the response and dispatch path:
        // the callback acknowledges and releases the next review immediately,
        // and `after()` keeps the invocation alive until the record settles.
        const verificationTask = verifyBitbucketReviewSummaryForCompletion({
          review,
          integration,
          attemptStartedAt: attempt.started_at ?? attempt.created_at,
        })
          .then(verification =>
            recordPublicationStatus(
              attempt.id,
              'bitbucket',
              verification.kind === 'published'
                ? CodeReviewPublicationStatus.Published
                : verification.kind === 'missing'
                  ? CodeReviewPublicationStatus.Missing
                  : CodeReviewPublicationStatus.Unknown
            )
          )
          .catch(() =>
            recordPublicationStatus(attempt.id, 'bitbucket', CodeReviewPublicationStatus.Unknown)
          );
        after(verificationTask);
      }
    }

    // Resolve the GitLab token once, shared between the gate check, the
    // publication observation and the reaction/footer logic. A provider
    // completion already resolved it above and reuses that value.
    const reviewPlatform = parseCodeReviewPlatform(review.platform);
    const isGitLab = reviewPlatform === PLATFORM.GITLAB;
    let gitlabAccessToken = gitlabPublicationAccessToken;
    if (gitlabTokenUnavailable) {
      // The instance or token broker refused this request before the completion
      // claim. Asking it again for each provider effect would add sequential
      // lookups on a completion that must answer within the callback delivery
      // timeout, so this request leaves the GitLab effects out.
      logExceptInTest('[code-review-status] code_review_gitlab_effects_skipped', {
        reviewId,
        attemptId: attempt.id,
        reason: 'token_unavailable',
      });
    } else if (integration && isGitLab && shouldPublishToProvider && !gitlabAccessToken) {
      const instanceUrl = await ensureGitLabReviewInstance(integration, providerReview).catch(
        () => null
      );
      if (instanceUrl) {
        if (!providerReview.gitlab_instance_url)
          providerReview = { ...providerReview, gitlab_instance_url: instanceUrl };
        gitlabAccessToken = await resolveGitLabAccessToken(
          integration,
          providerReview.platform_project_id,
          instanceUrl
        ).catch(() => undefined);
      }
    }

    // Council decisions are code-owned (the LLM never reports a `gateResult`), so derive the gate
    // from the computed decision. `councilGates` is the SINGLE source of truth for whether this
    // review actually enforces a merge gate: manual runs report the decision but never block merge
    // (GitHub has no check run; GitLab must not post a blocking commit status either). It drives
    // BOTH the gate result and the injected section's wording, so they can never disagree.
    // Advisory (decision `null`) never gates; a code-`block` under Unanimous/Majority fails the check.
    const isCompletedCouncil = status === 'completed' && review.review_type === 'council';
    const councilGates = isCompletedCouncil && !isManualReview;
    const effectiveGateResult = isCompletedCouncil
      ? councilGates && councilResult && councilDecisionBlocksMerge(councilResult.decision)
        ? 'fail'
        : 'pass'
      : storedFindingsBlockMerge
        ? 'fail'
        : validGateResult;
    // Code-owned Council Review section (decision, governance, per-specialist table), injected into
    // the summary comment below alongside the footer/history update (one fetch + one update).
    const councilSection =
      isCompletedCouncil && councilResult
        ? buildCouncilReviewSection(councilResult, { gates: councilGates })
        : null;

    // Resolve fixed review threads only after the winning completion claim and
    // its publication record. Best effort: a provider failure never changes the
    // callback result, and the resolver stops after one failed or ambiguous write.
    const resolveFixedThreads = async () => {
      if (status === 'completed') {
        const terminalOwnerResolution = await getTerminalOwnerResolution();
        if (terminalOwnerResolution) {
          const threadResolution = attempt.thread_resolution ?? null;
          const callbackTokenSecret =
            councilCallbackTokenSecret ||
            (threadResolution !== null
              ? await readServerSecret('CALLBACK_TOKEN_SECRET').catch(() => null)
              : null);
          await resolveConfirmedReviewThreads({
            review,
            attemptId: attempt.id,
            threadResolution,
            lastAssistantMessageText: rawPayload.lastAssistantMessageText,
            owner: terminalOwnerResolution.owner,
            callbackTokenSecret,
          });
        }
      }
    };

    const updateGateCheck = async () => {
      if (integration && !gitlabTokenUnavailable) {
        try {
          await updatePRGateCheck(
            providerReview,
            integration,
            status,
            attempt.id,
            errorMessage,
            providerTerminalReason,
            gitlabAccessToken,
            effectiveGateResult,
            githubClientScope
          );
        } catch (gateCheckError) {
          const isTerminal =
            status === 'completed' || status === 'failed' || status === 'cancelled';
          if (gateCheckError instanceof GitLabCommitStatusPermissionError) {
            // A project that protects the commit's ref above the bot's role refuses every
            // status with 403. The review still completes, so count the condition as a
            // stable outcome for completed reviews instead of reporting an unexpected error.
            if (isTerminal) {
              logExceptInTest('[code-review-status] code_review_gitlab_status_forbidden', {
                event: 'code_review_gitlab_status_forbidden',
                reviewId,
                status,
                projectId: review.platform_project_id,
                sha: review.head_sha.substring(0, 8),
                requestPath: gateCheckError.requestPath,
                reason: gateCheckError.reason,
              });
            }
          } else if (reviewPlatform === PLATFORM.GITHUB) {
            const httpStatus = getGitHubFailureStatus(gateCheckError);
            const checkRunUpdateFailure =
              gateCheckError instanceof GitHubCheckRunUpdateError ? gateCheckError : null;
            const missingCheckRun = checkRunUpdateFailure?.httpStatus === 404;
            const failureFields = {
              reviewId,
              status,
              checkRunId: String(review.check_run_id ?? ''),
              // A failure before the PATCH (installation token or authorization)
              // is not a missing check run and stays reportable.
              stage: checkRunUpdateFailure ? 'check_run_update' : 'gate_check_setup',
              request: checkRunUpdateFailure ? GITHUB_CHECK_RUN_UPDATE_REQUEST : null,
              // Named cause for failures that carry no final HTTP status, such as the
              // shared deadline. It keeps deadline expiries countable as their own reason.
              reason: checkRunUpdateFailure?.reason ?? null,
            };
            if (missingCheckRun) {
              // The check run, its pull request or its repository was removed or
              // is no longer visible to the app while the review ran. There is
              // nothing left to update, so this is expected and stays out of
              // Sentry; the Axiom event keeps it countable.
              logExceptInTest(
                JSON.stringify({
                  event: 'code_review_gate_check_missing',
                  ...failureFields,
                  httpStatus: 404,
                })
              );
            } else {
              logExceptInTest(
                JSON.stringify({
                  event: 'code_review_gate_check_update_failed',
                  ...failureFields,
                  httpStatus: httpStatus ?? null,
                })
              );
              if (isTerminal) {
                captureException(gateCheckError, {
                  tags: { source: 'code-review-status-gate-check' },
                  extra: { ...failureFields, httpStatus: httpStatus ?? null },
                });
              }
            }
          } else {
            logExceptInTest('[code-review-status] Failed to update PR gate check:', gateCheckError);
            if (isTerminal) {
              captureException(gateCheckError, {
                tags: { source: 'code-review-status-gate-check' },
                extra: {
                  reviewId,
                  status,
                  checkRunId: String(review.check_run_id ?? ''),
                },
              });
            }
          }
        }
      }
    };

    // Only trigger dispatch for terminal states (completed/failed/cancelled).
    // This frees up a slot for the next pending review.
    const triggerDispatch = async () => {
      if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') return;
      const ownerResolution = await getTerminalOwnerResolution();
      if (!ownerResolution?.canDispatch) return;
      // Start dispatch immediately without waiting behind the remaining
      // provider work, but hand the promise to `after()` so Vercel keeps the
      // serverless invocation alive until it settles instead of freezing it
      // once the response is sent. That freeze is what produced spurious
      // worker-call/status-probe timeouts (in-flight fetches stall while the
      // function is suspended).
      const dispatchPromise = tryDispatchPendingReviews(ownerResolution.owner).catch(
        dispatchError => {
          errorExceptInTest(
            '[code-review-status] Error dispatching pending reviews:',
            dispatchError
          );
          captureException(dispatchError, {
            tags: { source: 'code-review-status-dispatch' },
            extra: { reviewId, owner: ownerResolution.owner },
          });
        }
      );
      after(dispatchPromise);

      logExceptInTest('[code-review-status] Triggered dispatch for pending reviews', {
        reviewId,
        owner: ownerResolution.owner,
      });
    };

    const updateGateCheckAndDispatch = async () => {
      await updateGateCheck();
      await triggerDispatch();
    };

    const postCompletionEffects = async () => {
      if (status !== 'completed' && status !== 'failed') return;
      if (!integration) return;
      try {
        const platform = parseCodeReviewPlatform(review.platform);

        if (platform === PLATFORM.GITHUB && integration.platform_installation_id) {
          const [repoOwner, repoName] = review.repo_full_name.split('/');
          const appType: GitHubAppType = integration.github_app_type || 'standard';
          const purpose =
            integration.github_connection_role === 'agent_only' ? 'code_review' : 'workflow';

          // Reaction, billing notice, usage aggregate and observed-comment read
          // are independent; run them together now that the publication record
          // has warmed the shared installation client scope.
          const reaction = status === 'completed' ? 'hooray' : 'confused';
          const reactionTask = addReactionToPR(
            integration.platform_installation_id,
            repoOwner,
            repoName,
            review.pr_number,
            reaction,
            appType,
            integration.id,
            purpose,
            githubClientScope
          ).then(() => {
            logExceptInTest(
              `[code-review-status] Added ${reaction} reaction to ${review.repo_full_name}#${review.pr_number}`
            );
          });

          // Billing notice (failed + billing only)
          const billingNoticeTask =
            status === 'failed' && isBillingCodeReviewTerminalReason(terminalReason, errorMessage)
              ? postCodeReviewBillingNotice(review, integration, {
                  clientScope: githubClientScope,
                })
              : Promise.resolve();

          // Usage aggregate (completed only)
          const usageTask =
            status === 'completed'
              ? getReviewUsageData(reviewId, review, committedUsage)
              : Promise.resolve(null);

          const observedComment =
            status === 'completed' && publicationObservation.kind === 'found'
              ? publicationObservation
              : null;
          const freshCommentTask = observedComment
            ? readKiloReviewCommentIfFresh(
                integration.platform_installation_id,
                repoOwner,
                repoName,
                review.pr_number,
                observedComment.commentId,
                appType,
                integration.id,
                purpose,
                githubClientScope
              )
            : Promise.resolve(null);

          const [reactionResult, usageResult, freshResult, billingNoticeResult] =
            await Promise.allSettled([
              reactionTask,
              usageTask,
              freshCommentTask,
              billingNoticeTask,
            ]);
          if (reactionResult.status === 'rejected') throw reactionResult.reason;
          if (usageResult.status === 'rejected') throw usageResult.reason;
          if (freshResult.status === 'rejected') throw freshResult.reason;
          if (billingNoticeResult.status === 'rejected') throw billingNoticeResult.reason;
          const usageData = usageResult.value;
          const fresh = freshResult.value;

          // Summary history and footer (completed only)
          if (status === 'completed' && usageData) {
            const { model, tokensIn, tokensOut, cachedTokens } = usageData;
            const usage = model ? { model, tokensIn, tokensOut, cachedTokens } : undefined;
            const reviewGuidance = getReviewGuidanceFooterData(review);
            const summaryFooter = { usage, reviewGuidance };
            const reservedFooterCharacters = buildReviewSummaryFooter(summaryFooter).length;

            let existing: { commentId: number; body: string } | null = null;
            if (publicationObservation.kind === 'found') {
              const observed = publicationObservation;
              if (fresh && fresh.commentId === observed.commentId && fresh.body === observed.body) {
                existing = fresh;
              } else {
                logExceptInTest(
                  `[code-review-status] Skipping summary comment metadata update on ${review.repo_full_name}#${review.pr_number}: observed comment could not be confirmed fresh`,
                  {
                    reviewId,
                    commentId: observed.commentId,
                    freshnessFound: fresh !== null,
                  }
                );
              }
            } else {
              existing = await findKiloReviewComment(
                integration.platform_installation_id,
                repoOwner,
                repoName,
                review.pr_number,
                appType,
                integration.id,
                purpose,
                githubClientScope
              );
            }
            if (existing) {
              // Inject the code-owned Council Review section first (no-op for non-council),
              // then history + footer, so the whole comment updates in a single PATCH.
              const baseBody = councilSection
                ? upsertCouncilVerdictInBody(existing.body, councilSection)
                : existing.body;
              const bodyWithHistory = appendPreviousReviewSummaryHistory(
                baseBody,
                review.previous_summary_body,
                review.previous_summary_head_sha,
                {
                  maxBodyCharacters: GITHUB_COMMENT_MAX_CHARACTERS,
                  reservedCharacters: reservedFooterCharacters,
                }
              );
              const bodyWithFooter = appendReviewSummaryFooter(bodyWithHistory, summaryFooter);
              const updatedBody =
                bodyWithFooter.length <= GITHUB_COMMENT_MAX_CHARACTERS
                  ? bodyWithFooter
                  : bodyWithHistory;
              if (updatedBody !== existing.body) {
                await updateKiloReviewComment(
                  integration.platform_installation_id,
                  repoOwner,
                  repoName,
                  existing.commentId,
                  updatedBody,
                  appType,
                  integration.id,
                  purpose,
                  githubClientScope
                );
                logExceptInTest(
                  `[code-review-status] Updated summary comment metadata on ${review.repo_full_name}#${review.pr_number}`
                );
              }
            }
          }
        } else if (platform === PLATFORM.GITLAB && !gitlabTokenUnavailable) {
          const instanceUrl = getGitLabInstanceUrl(integration);
          const accessToken =
            gitlabAccessToken ??
            (await resolveGitLabAccessToken(
              integration,
              review.platform_project_id,
              providerReview.gitlab_instance_url
            ));

          // A verified outcome was recorded right after the completion
          // claim. An attempt without a verdict needs one note lookup to
          // classify; record it before the optional reaction and footer so
          // a later failure cannot replace a present note's outcome with
          // `unknown`.
          let observedNote = gitlabVerifiedNote;
          if (status === 'completed' && verifiedNoteStatus === null) {
            observedNote =
              gitlabVerifiedNote ??
              (await findKiloReviewNote(
                accessToken,
                review.repo_full_name,
                review.pr_number,
                instanceUrl
              ));
            await recordPublication(attempt.id, 'gitlab', {
              kind: 'summary',
              summaryBody: observedNote?.body ?? null,
              previousSummaryBody: review.previous_summary_body,
              previousSummaryObserved: review.previous_summary_observed,
            });
          }

          // Reaction
          const emoji = status === 'completed' ? 'tada' : 'confused';
          await addReactionToMR(
            accessToken,
            review.repo_full_name,
            review.pr_number,
            emoji,
            instanceUrl
          );
          logExceptInTest(
            `[code-review-status] Added ${emoji} reaction to GitLab MR ${review.repo_full_name}!${review.pr_number}`
          );

          // Billing notice (failed + billing only)
          if (
            status === 'failed' &&
            isBillingCodeReviewTerminalReason(terminalReason, errorMessage)
          ) {
            await postCodeReviewBillingNotice(providerReview, integration, {
              gitlabAccessToken,
              clientScope: githubClientScope,
            });
          }

          // Summary history and footer (completed only)
          if (status === 'completed') {
            const { model, tokensIn, tokensOut, cachedTokens } = await getReviewUsageData(
              reviewId,
              review,
              committedUsage
            );
            const usage = model ? { model, tokensIn, tokensOut, cachedTokens } : undefined;
            const reviewGuidance = getReviewGuidanceFooterData(review);

            const existing = observedNote;
            if (existing) {
              // Inject the code-owned Council Review section first (no-op for non-council),
              // then history + footer, so the whole note updates in a single PUT.
              const baseBody = councilSection
                ? upsertCouncilVerdictInBody(existing.body, councilSection)
                : existing.body;
              const bodyWithHistory = appendPreviousReviewSummaryHistory(
                baseBody,
                review.previous_summary_body,
                review.previous_summary_head_sha
              );
              const updatedBody = appendReviewSummaryFooter(bodyWithHistory, {
                usage,
                reviewGuidance,
              });
              if (updatedBody !== existing.body) {
                await updateKiloReviewNote(
                  accessToken,
                  review.repo_full_name,
                  review.pr_number,
                  existing.noteId,
                  updatedBody,
                  instanceUrl
                );
                logExceptInTest(
                  `[code-review-status] Updated summary note metadata on GitLab MR ${review.repo_full_name}!${review.pr_number}`
                );
              }
            }
          }
        } else if (platform === PLATFORM.BITBUCKET) {
          logExceptInTest(
            '[code-review-status] Skipping deferred Bitbucket provider completion actions',
            { reviewId }
          );
        }
      } catch (postCompletionError) {
        if (
          status === 'completed' &&
          review.platform !== PLATFORM.GITHUB &&
          review.platform !== PLATFORM.BITBUCKET &&
          !publicationOutcomeRecorded
        ) {
          await recordPublication(attempt.id, review.platform, { kind: 'unknown' });
        }
        // Non-blocking - log but don't fail the callback
        logExceptInTest(
          '[code-review-status] Failed to add completion reaction or summary metadata:',
          postCompletionError
        );
      }
    };

    const settlePostPublicationTasks = async (tasks: Promise<unknown>[]) => {
      const results = await Promise.allSettled(tasks);
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    };

    if (status === 'failed' && reviewPlatform === PLATFORM.GITHUB) {
      // Failed GitHub callbacks never ran recordCodeReviewPublicationOutcome, so
      // the shared installation client scope is cold. Let the gate check evict
      // a failed in-flight token mint before the completion effects ask again,
      // instead of rejecting both on one transient mint failure.
      await updateGateCheckAndDispatch();
      await settlePostPublicationTasks([resolveFixedThreads(), postCompletionEffects()]);
    } else {
      // Thread resolution, gate publication (with terminal dispatch starting as
      // soon as the gate check settles) and provider completion effects are
      // independent once the publication outcome is recorded; run them together
      // instead of paying each provider round trip in sequence. Await every task
      // before rethrowing so a fast failure cannot orphan a still-pending task.
      await settlePostPublicationTasks([
        resolveFixedThreads(),
        updateGateCheckAndDispatch(),
        postCompletionEffects(),
      ]);
    }

    // Outcome notice for the PR thread. Only reasons with authored copy qualify:
    // the notice is published to a possibly public repository, so raw error
    // messages are deliberately never surfaced here. Billing and action-required
    // failures are excluded because they own separate comment paths that also
    // disable Code Reviewer, and posting both would double up on the thread.
    const failureSummaryNotice = isModelNotFoundCancellation
      ? MODEL_NOT_FOUND_SUMMARY_BODY
      : status === 'failed' &&
          terminalReason !== 'review_summary_not_published' &&
          !getActionRequiredTerminalReason(terminalReason, errorMessage) &&
          !isBillingCodeReviewTerminalReason(terminalReason, errorMessage)
        ? (getCodeReviewTerminalReasonCopy(terminalReason)?.summaryBody ?? null)
        : null;

    if (integration && failureSummaryNotice) {
      try {
        await upsertFailureSummaryComment(
          providerReview,
          integration,
          failureSummaryNotice,
          gitlabAccessToken,
          githubClientScope
        );
      } catch (summaryError) {
        logExceptInTest('[code-review-status] Failed to upsert failure summary:', summaryError);
        captureException(summaryError, {
          tags: { source: 'code-review-status-failure-summary' },
          extra: { reviewId, platform: reviewPlatform, terminalReason: terminalReason ?? null },
        });
      }
    }

    // The confirmed-missing publication creates its notice instead of replacing
    // one, so a prior good summary survives. Its canonical marker still lets a
    // later run update the notice in place.
    if (integration && gitlabMissingSummaryApplied) {
      const missingNotice = getCodeReviewTerminalReasonCopy(
        'review_summary_not_published'
      )?.summaryBody;
      if (missingNotice) {
        try {
          await createGitLabFailureSummaryNotice(
            providerReview,
            integration,
            missingNotice,
            gitlabAccessToken
          );
        } catch {
          logExceptInTest(
            JSON.stringify({ event: 'code_review_gitlab_summary_missing_notice_send_failed' })
          );
          captureMessage('GitLab missing-summary notice delivery failed', {
            tags: { source: 'code-review-status-missing-summary-notice' },
            level: 'warning',
          });
        }
      }
    }

    logExceptInTest('[code-review-status] Updated review status', {
      reviewId,
      sessionId,
      cliSessionId,
      status,
      ...(terminalReason ? { terminalReason } : {}),
    });

    if (publicationWriteFailed) {
      return NextResponse.json(
        { error: 'Failed to record code review publication outcome' },
        { status: 500 }
      );
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    errorExceptInTest('[code-review-status] Error processing status update:', error);
    captureException(error, {
      tags: { source: 'code-review-status-api' },
    });

    return NextResponse.json(
      {
        error: 'Failed to process status update',
        message: error instanceof Error ? error.message : String(error),
      },
      { status: 500 }
    );
  }
}
