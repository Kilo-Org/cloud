/**
 * CodeReviewOrchestrator - Durable Object for managing code review lifecycle.
 *
 * Dispatches Cloud Agent Next sessions and tracks callback-based completion.
 */

import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import {
  CloudAgentNextBillingError,
  CloudAgentNextError,
  CODE_REVIEW_ATTEMPT_PROOF_HEADER,
  type CloudAgentSessionHealthOutput,
  type CloudAgentTerminalReason,
  fetchWithTimeout,
  readBoundedBody,
} from '@kilocode/worker-utils';
import {
  isSelectedModelActionRequiredMessage,
  type CancelReviewTerminalReason,
} from '@kilocode/app-shared/code-review';
import type {
  Env,
  CodeReview,
  CodeReviewStatus,
  CodeReviewStatusResponse,
  CodeReviewStatusResult,
  SessionInput,
  ReviewAgentsConfig,
} from './types';
import { InternalStatusResponseSchema } from './types';
import { BitbucketWorkspaceSlugSchema } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { normalizeSandboxAllocation } from '@kilocode/worker-utils/sandbox-allocation';
import { doNameForAttempt } from './do-name';
import { readCodeReviewInfraSecret } from './secrets';
import { buildPrepareSessionInput } from './prepare-session-input';
import { traceHeaders, traceLogFields, withTraceHeaders, type TraceContext } from './trace';
import {
  createCloudAgentNextCaller,
  type CloudAgentNextCaller,
} from './cloud-agent-next-caller-auth';
import { deriveReviewAttemptProof, statusCallbackCredential } from './status-callback-auth';
import {
  buildGitHubCloudReviewSkillCue,
  GITHUB_CLOUD_REVIEW_SKILL,
  GITHUB_CLOUD_REVIEW_SKILL_NAME,
  GITHUB_CLOUD_REVIEW_SKILL_VERSION,
} from './github-cloud-review-skill';
import {
  BITBUCKET_CLOUD_REVIEW_SKILL,
  BITBUCKET_CLOUD_REVIEW_SKILL_NAME,
  BITBUCKET_CLOUD_REVIEW_SKILL_VERSION,
  buildBitbucketCloudReviewSkillCue,
} from './bitbucket-cloud-review-skill';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const STATUS_CALLBACK_RESPONSE_MAX_BYTES = 64 * 1024;
const STATUS_CALLBACK_TIMEOUT_MS = 10_000;

type BitbucketCloudReviewSessionInput = SessionInput &
  Required<
    Pick<
      SessionInput,
      | 'gitUrl'
      | 'kilocodeOrganizationId'
      | 'bitbucketWorkspaceUuid'
      | 'bitbucketWorkspaceSlug'
      | 'bitbucketRepositoryUuid'
      | 'bitbucketRepositorySlug'
      | 'bitbucketIntegrationId'
      | 'bitbucketPullRequestId'
      | 'bitbucketExpectedHeadSha'
    >
  > & { platform: 'bitbucket' };

export function isBitbucketCloudReviewSessionInput(
  sessionInput: SessionInput
): sessionInput is BitbucketCloudReviewSessionInput {
  return (
    sessionInput.platform === 'bitbucket' &&
    typeof sessionInput.gitUrl === 'string' &&
    sessionInput.gitUrl.trim().length > 0 &&
    typeof sessionInput.kilocodeOrganizationId === 'string' &&
    UUID_PATTERN.test(sessionInput.kilocodeOrganizationId) &&
    typeof sessionInput.bitbucketWorkspaceUuid === 'string' &&
    UUID_PATTERN.test(sessionInput.bitbucketWorkspaceUuid) &&
    typeof sessionInput.bitbucketWorkspaceSlug === 'string' &&
    BitbucketWorkspaceSlugSchema.safeParse(sessionInput.bitbucketWorkspaceSlug).success &&
    typeof sessionInput.bitbucketRepositoryUuid === 'string' &&
    UUID_PATTERN.test(sessionInput.bitbucketRepositoryUuid) &&
    typeof sessionInput.bitbucketRepositorySlug === 'string' &&
    BitbucketWorkspaceSlugSchema.safeParse(sessionInput.bitbucketRepositorySlug).success &&
    typeof sessionInput.bitbucketIntegrationId === 'string' &&
    UUID_PATTERN.test(sessionInput.bitbucketIntegrationId) &&
    typeof sessionInput.bitbucketPullRequestId === 'number' &&
    Number.isSafeInteger(sessionInput.bitbucketPullRequestId) &&
    sessionInput.bitbucketPullRequestId > 0 &&
    typeof sessionInput.bitbucketExpectedHeadSha === 'string' &&
    GIT_SHA_PATTERN.test(sessionInput.bitbucketExpectedHeadSha)
  );
}

function callbackUrlForAttempt(apiUrl: string, reviewId: string, attemptId?: string): string {
  const url = new URL(`/api/internal/code-review-status/${reviewId}`, apiUrl);
  if (attemptId) {
    url.searchParams.set('attemptId', attemptId);
  }
  return url.toString();
}

/**
 * The private proof-bearing target for Cloud Agent Next, independent of status writes.
 */
async function callbackTargetForAttempt(
  apiUrl: string,
  reviewId: string,
  attemptId: string | undefined,
  callbackTokenSecret: string,
  traceContext?: TraceContext
): Promise<{ url: string; headers: Record<string, string> }> {
  return {
    url: callbackUrlForAttempt(apiUrl, reviewId, attemptId),
    headers: {
      ...(attemptId
        ? {
            [CODE_REVIEW_ATTEMPT_PROOF_HEADER]: await deriveReviewAttemptProof(
              callbackTokenSecret,
              reviewId,
              attemptId
            ),
          }
        : {}),
      ...(traceContext ? traceHeaders(traceContext) : {}),
    },
  };
}

type UpdateStatusResult = 'updated' | 'db-terminal';

function canContinueCloudAgentNextSession(health: CloudAgentSessionHealthOutput): boolean {
  return (
    health.sandboxStatus === 'healthy' &&
    health.executionHealth === 'none' &&
    health.activeExecutionId === undefined
  );
}

const TRANSIENT_TRANSPORT_ERROR_PHRASES = [
  'network connection lost',
  'durable object instance is no longer active',
  'durable object reset because its code was updated',
] as const;

function isTransientTransportErrorMessage(normalizedErrorMessage: string): boolean {
  return TRANSIENT_TRANSPORT_ERROR_PHRASES.some(phrase => normalizedErrorMessage.includes(phrase));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function hasRetryableErrorMarker(value: unknown, errorCode: string): boolean {
  if (!isRecord(value)) {
    return false;
  }

  if (value.error === errorCode && value.retryable === true) {
    return true;
  }

  return Object.values(value).some(nested => hasRetryableErrorMarker(nested, errorCode));
}

function parseJsonBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

const PREPARE_SESSION_CONFIGURATION_REFUSAL_MESSAGES: ReadonlySet<string> = new Set([
  'service token refused',
  'internal api secret not configured',
]);

function parseTrpcErrorBody(body: string): { code?: string; message?: string } | undefined {
  const parsed = parseJsonBody(body);
  if (!isRecord(parsed) || !isRecord(parsed.error)) return undefined;
  const error = parsed.error;
  const data = isRecord(error.data) ? error.data : undefined;
  return {
    code: typeof data?.code === 'string' ? data.code : undefined,
    message: typeof error.message === 'string' ? error.message : undefined,
  };
}

function isTerminalStatus(status: CodeReviewStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

type CloudAgentNextFreshRetryFailureCategory =
  | 'billing'
  | 'not_cloud_agent_next_error'
  | 'non_5xx'
  | 'cancelled'
  | 'deterministic_action_required_failure'
  | 'deterministic_non_retryable_failure'
  | 'sandbox_api_or_storage_failure'
  | 'billing_unavailable'
  | 'wrapper_version_mismatch'
  | 'wrapper_wait_for_port_timeout'
  | 'wrapper_kilo_server_start_timeout'
  | 'configured_session_lookup_failure'
  | 'repo_clone_or_checkout_failure'
  | 'unclassified_5xx';

type CloudAgentNextFreshRetryClassification = {
  retryable: boolean;
  failureCategory: CloudAgentNextFreshRetryFailureCategory;
  retryClassificationReason: string;
  retryableWrapperReadinessFailure: boolean;
  cloudAgentNextProcedure?: string;
  cloudAgentNextStatus?: number;
};

function cloudAgentNextFreshRetryClassification(
  error: CloudAgentNextError | undefined,
  retryable: boolean,
  failureCategory: CloudAgentNextFreshRetryFailureCategory,
  retryClassificationReason: string
): CloudAgentNextFreshRetryClassification {
  return {
    retryable,
    failureCategory,
    retryClassificationReason,
    retryableWrapperReadinessFailure:
      failureCategory === 'wrapper_version_mismatch' ||
      failureCategory === 'wrapper_wait_for_port_timeout' ||
      failureCategory === 'wrapper_kilo_server_start_timeout',
    cloudAgentNextProcedure: error?.procedure,
    cloudAgentNextStatus: error?.status,
  };
}

const RETRYABLE_WRAPPER_VERSION_MISMATCH_PHRASE = 'Wrapper version mismatch'.toLowerCase();

function isWorkspaceAdmissionCapacityFailure(body: string): boolean {
  return (
    /workspace admission rejected: \d+ mb available below \d+ mb threshold after cleanup/i.test(
      body
    ) || body.includes('workspace admission rejected because disk capacity could not be measured')
  );
}

function hasKnownRetryableFreshSessionFailure(body: string): boolean {
  return (
    body.includes('failed to create workspace directory') ||
    body.includes('failed to prepare session home') ||
    body.includes(
      'disk capacity inspection cannot run because the sandbox filesystem is unusable'
    ) ||
    body.includes(
      'workspace admission probe cannot run because the sandbox filesystem is unusable'
    ) ||
    /\benospc\b/.test(body) ||
    body.includes('no space left on device') ||
    body.includes('wrapper cleanup is required before delivery can launch') ||
    body.includes("enoent: no such file or directory, posix_spawn 'git'") ||
    (body.includes('failed to checkout pull ref') &&
      body.includes(
        'your local changes to the following files would be overwritten by checkout'
      )) ||
    body.includes('session snapshot restore failed') ||
    body.includes(
      'internal error while starting up durable object storage caused object to be reset'
    )
  );
}

function classifyCloudAgentNextFreshSessionRetry(
  error: unknown
): CloudAgentNextFreshRetryClassification {
  if (error instanceof CloudAgentNextBillingError) {
    return cloudAgentNextFreshRetryClassification(error, false, 'billing', 'billing_protected');
  }

  const errorMessage = error instanceof Error ? error.message : String(error);
  const normalizedErrorMessage = errorMessage.toLowerCase();
  const cloudAgentNextError = error instanceof CloudAgentNextError ? error : undefined;

  if (/\b(cancelled|canceled)\b/i.test(errorMessage)) {
    return cloudAgentNextFreshRetryClassification(
      cloudAgentNextError,
      false,
      'cancelled',
      'cancelled_protected'
    );
  }

  if (isSelectedModelActionRequiredMessage(normalizedErrorMessage)) {
    return cloudAgentNextFreshRetryClassification(
      cloudAgentNextError,
      false,
      'deterministic_action_required_failure',
      'deterministic_action_required_failure_not_retryable'
    );
  }

  if (isTransientTransportErrorMessage(normalizedErrorMessage)) {
    return cloudAgentNextFreshRetryClassification(
      cloudAgentNextError,
      true,
      'sandbox_api_or_storage_failure',
      'transient_transport_error_retryable'
    );
  }

  if (!cloudAgentNextError) {
    return cloudAgentNextFreshRetryClassification(
      undefined,
      false,
      'not_cloud_agent_next_error',
      'not_cloud_agent_next_error'
    );
  }

  if (cloudAgentNextError.status < 500 || cloudAgentNextError.status >= 600) {
    return cloudAgentNextFreshRetryClassification(cloudAgentNextError, false, 'non_5xx', 'non_5xx');
  }

  const body = cloudAgentNextError.body.toLowerCase();
  if (isWorkspaceAdmissionCapacityFailure(body)) {
    return cloudAgentNextFreshRetryClassification(
      cloudAgentNextError,
      true,
      'sandbox_api_or_storage_failure',
      'workspace_admission_capacity_retryable'
    );
  }

  if (
    body.includes('configured session') &&
    body.includes('not found: session get returned no data')
  ) {
    return cloudAgentNextFreshRetryClassification(
      cloudAgentNextError,
      false,
      'configured_session_lookup_failure',
      'configured_session_lookup_not_retryable'
    );
  }

  if (body.includes('git clone timed out')) {
    return cloudAgentNextFreshRetryClassification(
      cloudAgentNextError,
      true,
      'repo_clone_or_checkout_failure',
      'git_clone_timeout_retryable'
    );
  }

  if (
    body.includes('git-lfs filter-process') ||
    body.includes('object does not exist on the server')
  ) {
    return cloudAgentNextFreshRetryClassification(
      cloudAgentNextError,
      false,
      'repo_clone_or_checkout_failure',
      'repo_clone_or_checkout_not_retryable'
    );
  }

  if (
    body.includes('internal error in durable object storage') ||
    body.includes('durable object storage operation exceeded timeout')
  ) {
    return cloudAgentNextFreshRetryClassification(
      cloudAgentNextError,
      true,
      'sandbox_api_or_storage_failure',
      'durable_object_storage_failure_retryable'
    );
  }

  if (body.includes(RETRYABLE_WRAPPER_VERSION_MISMATCH_PHRASE)) {
    return cloudAgentNextFreshRetryClassification(
      cloudAgentNextError,
      true,
      'wrapper_version_mismatch',
      'wrapper_version_mismatch'
    );
  }

  if (hasKnownRetryableFreshSessionFailure(body)) {
    return cloudAgentNextFreshRetryClassification(
      cloudAgentNextError,
      true,
      'sandbox_api_or_storage_failure',
      'known_retryable_5xx_body_signal'
    );
  }

  const parsedBody = parseJsonBody(cloudAgentNextError.body);
  if (hasRetryableErrorMarker(parsedBody, 'sandbox_internal_server_error')) {
    return cloudAgentNextFreshRetryClassification(
      cloudAgentNextError,
      true,
      'sandbox_api_or_storage_failure',
      'sandbox_retryable_marker'
    );
  }

  if (hasRetryableErrorMarker(parsedBody, 'BILLING_UNAVAILABLE')) {
    return cloudAgentNextFreshRetryClassification(
      cloudAgentNextError,
      true,
      'billing_unavailable',
      'billing_unavailable_retryable_marker'
    );
  }

  if (body.includes('failed to start kilo server: timeout waiting for server to start')) {
    return cloudAgentNextFreshRetryClassification(
      cloudAgentNextError,
      true,
      'wrapper_kilo_server_start_timeout',
      'wrapper_kilo_server_start_timeout'
    );
  }

  if (
    body.includes('wrapper did not become ready on port') &&
    body.includes('waitforport timed out')
  ) {
    return cloudAgentNextFreshRetryClassification(
      cloudAgentNextError,
      true,
      'wrapper_wait_for_port_timeout',
      'wrapper_wait_for_port_timeout'
    );
  }

  const hasSandboxSignal =
    body.includes('sandboxerror') ||
    body.includes('sandbox') ||
    body.includes('container') ||
    body.includes('cloudflare');
  const hasInternalServerSignal =
    body.includes('internal server error') ||
    body.includes('internal_server_error') ||
    /http\s+error!\s+status:\s*500\b/i.test(cloudAgentNextError.body) ||
    /\bstatus:\s*500\b/i.test(cloudAgentNextError.body) ||
    /\bhttp\s*500\b/i.test(cloudAgentNextError.body) ||
    /\b500\b/.test(cloudAgentNextError.body);

  if (hasSandboxSignal && hasInternalServerSignal) {
    return cloudAgentNextFreshRetryClassification(
      cloudAgentNextError,
      true,
      'sandbox_api_or_storage_failure',
      'sandbox_5xx_body_signal'
    );
  }

  return cloudAgentNextFreshRetryClassification(
    cloudAgentNextError,
    false,
    'unclassified_5xx',
    'unclassified_5xx'
  );
}

/**
 * CodeReviewOrchestrator manages the complete lifecycle of a code review.
 * Persists review state in storage and maintains connection to cloud agent.
 */
export class CodeReviewOrchestrator extends DurableObject<Env> {
  /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
  static {
    // Both are storage reads: no state, alarm, credential, or counter write.
    retryable(this.prototype.getStatus, this.prototype.status);
  }
  /* oxlint-enable typescript/unbound-method */

  /** In-memory cache of the review loaded from storage; undefined when none is stored. */
  private reviewState: CodeReview | undefined;

  /**
   * The loaded review. Every caller loads it first, and the throw keeps a missing load from
   * reading through `undefined` instead.
   */
  private get state(): CodeReview {
    if (!this.reviewState) {
      throw new Error('CodeReviewOrchestrator: review state is not loaded');
    }
    return this.reviewState;
  }

  private cloudAgentNextCaller: CloudAgentNextCaller | undefined;

  /** Cleanup delay after review completion (7 days) */
  private static readonly CLEANUP_DELAY_MS = 7 * 24 * 60 * 60 * 1000;

  /**
   * When a stored terminal review becomes eligible for cleanup. Deriving the deadline from
   * the persisted completion time keeps an alarm retry from deleting the review early when
   * scheduling the cleanup alarm failed. A missing or unparseable `completedAt` falls back
   * to the required `updatedAt`; if neither parses, the review is treated as already due so
   * credentials are not retained indefinitely.
   */
  private static cleanupDueAt(state: Pick<CodeReview, 'completedAt' | 'updatedAt'>): number {
    const timestamps = [state.completedAt, state.updatedAt];
    for (const timestamp of timestamps) {
      if (!timestamp) continue;
      const timestampMs = Date.parse(timestamp);
      if (Number.isFinite(timestampMs)) {
        return timestampMs + CodeReviewOrchestrator.CLEANUP_DELAY_MS;
      }
    }
    return 0;
  }

  /** Default delay before a queued review starts on its durable alarm. */
  private static readonly RUN_REVIEW_DELAY_MS = 0;

  /** Jitter range before automatic infra retries start a fresh cloud-agent-next session. */
  private static readonly AUTO_RETRY_MIN_DELAY_MS = 2 * 60_000;
  private static readonly AUTO_RETRY_MAX_DELAY_MS = 5 * 60_000;

  /** Prevents retry scheduling after cancellation. */
  private cancelled = false;

  /**
   * The terminal reason the cancelling caller chose. Kept for the deferred retry write in
   * `runReview`, because a failed first write must still record the caller's reason.
   */
  private cancellationTerminalReason?: CancelReviewTerminalReason;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  private getCloudAgentNextCaller(): CloudAgentNextCaller {
    this.cloudAgentNextCaller ??= createCloudAgentNextCaller(this.env);
    return this.cloudAgentNextCaller;
  }

  private static getAutoRetryDelayMs(): number {
    const delayRangeMs =
      CodeReviewOrchestrator.AUTO_RETRY_MAX_DELAY_MS -
      CodeReviewOrchestrator.AUTO_RETRY_MIN_DELAY_MS;
    return (
      CodeReviewOrchestrator.AUTO_RETRY_MIN_DELAY_MS +
      Math.floor(Math.random() * (delayRangeMs + 1))
    );
  }

  private logCloudAgentNextFreshSessionRetrySkipped(
    source: string,
    error: unknown,
    classification: CloudAgentNextFreshRetryClassification,
    retrySkipReason = classification.retryClassificationReason
  ): void {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';

    console.info('[CodeReviewOrchestrator] Fresh session retry skipped', {
      reviewId: this.state.reviewId,
      source,
      error: errorMessage,
      retryOutcome: 'skipped',
      retrySkipReason,
      sandboxRetryAttempted: this.state.sandboxRetryAttempted === true,
      reviewStatus: this.state.status,
      cancelled: this.cancelled,
      ...classification,
    });
  }

  /**
   * The reason a fresh-session retry must not requeue the review, or undefined when it may.
   * A concurrent cancel() sets the in-memory flag, interrupts the session, and records the
   * terminal status, so the retry helper re-reads all three after any await.
   */
  private freshSessionRetrySkipReason(): string | undefined {
    if (this.state.sandboxRetryAttempted === true) {
      return 'retry_already_attempted';
    }

    if (this.cancelled) {
      return 'review_cancelled';
    }

    if (isTerminalStatus(this.state.status)) {
      return 'review_already_terminal';
    }

    return undefined;
  }

  private async tryRetryFreshSessionAfterSandboxError(
    source: string,
    error: unknown,
    classification: CloudAgentNextFreshRetryClassification
  ): Promise<boolean> {
    const skipReason = this.freshSessionRetrySkipReason();
    if (skipReason) {
      this.logCloudAgentNextFreshSessionRetrySkipped(source, error, classification, skipReason);
      return false;
    }

    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    const previousCloudAgentSessionId = this.state.previousCloudAgentSessionId;
    const previousSessionId = this.state.sessionId;
    const previousCliSessionId = this.state.cliSessionId;
    const previousSandboxId = this.state.sandboxId;

    await this.interruptDiscardedSessions(source, 'retry_replaces_session');

    // The stop requests can overlap a cancellation that already owns the review: cancel()
    // interrupts the session and records the terminal status while this wait is in flight, so
    // requeueing here would resurrect a cancelled review after a Durable Object restart.
    const interruptedSkipReason = this.freshSessionRetrySkipReason();
    if (interruptedSkipReason) {
      this.logCloudAgentNextFreshSessionRetrySkipped(
        source,
        error,
        classification,
        interruptedSkipReason
      );
      return false;
    }

    const retryState: CodeReview = {
      ...this.state,
      sandboxRetryAttempted: true,
      previousCloudAgentSessionId: undefined,
      sessionId: undefined,
      cliSessionId: undefined,
      sandboxId: undefined,
      status: 'queued',
      updatedAt: new Date().toISOString(),
    };
    const retryDelayMs = CodeReviewOrchestrator.getAutoRetryDelayMs();
    await this.ctx.storage.put('state', retryState);
    this.reviewState = retryState;
    await this.ctx.storage.setAlarm(Date.now() + retryDelayMs);

    console.warn(
      '[CodeReviewOrchestrator] Scheduled fresh-session retry after retryable cloud-agent-next failure',
      {
        reviewId: this.state.reviewId,
        source,
        error: errorMessage,
        previousCloudAgentSessionId,
        previousSessionId,
        previousCliSessionId,
        previousSandboxId,
        sandboxRetryAttempted: true,
        retryOutcome: 'scheduled',
        retryDelayMs,
        ...classification,
      }
    );

    return true;
  }

  private async runFreshCloudAgentNextFallback(previousSessionId: string): Promise<void> {
    // Persist the cleared continuation before updating memory; if the write fails, settle the
    // review as failed rather than stranding it in `running` with no active execution.
    const nextState: CodeReview = { ...this.state, previousCloudAgentSessionId: undefined };
    let statePersisted = false;

    try {
      await this.ctx.storage.put('state', nextState);
      this.reviewState = nextState;
      statePersisted = true;

      await this.runWithCloudAgentNext();
    } catch (freshError) {
      const freshErrorMessage = freshError instanceof Error ? freshError.message : 'Unknown error';
      console.error('[CodeReviewOrchestrator] Fresh session fallback also failed', {
        reviewId: nextState.reviewId,
        previousCloudAgentSessionId: previousSessionId,
        error: freshErrorMessage,
      });
      if (!statePersisted) {
        await this.updateStatus('failed', {
          errorMessage: `Failed to start fresh review session fallback: ${freshErrorMessage}`,
        }).catch(statusError => {
          console.error('[CodeReviewOrchestrator] Failed to record fallback failure status', {
            reviewId: nextState.reviewId,
            error: statusError instanceof Error ? statusError.message : String(statusError),
          });
        });
      }
    }
  }

  /**
   * Alarm handler for review recovery and scheduled cleanup tasks.
   */
  async alarm(): Promise<void> {
    try {
      await this.loadState();

      // Guard against missing state (already cleaned up or never initialized)
      if (!this.reviewState) {
        console.log('[CodeReviewOrchestrator] Alarm fired but no state found, skipping');
        return;
      }

      if (
        this.state.status === 'completed' ||
        this.state.status === 'failed' ||
        this.state.status === 'cancelled'
      ) {
        const cleanupDueAt = CodeReviewOrchestrator.cleanupDueAt(this.state);
        if (Date.now() < cleanupDueAt) {
          // A retried alarm can reload a persisted terminal review before the cleanup delay
          // elapses (for example after a failed cleanup re-arm). Keep the stored review and
          // reschedule instead of deleting it early.
          const scheduledAlarm = await this.ctx.storage.getAlarm();
          if (scheduledAlarm === null || scheduledAlarm < cleanupDueAt) {
            await this.ctx.storage.setAlarm(cleanupDueAt);
          }
          console.warn(
            '[CodeReviewOrchestrator] Deferred terminal cleanup until cleanup delay elapses',
            {
              reviewId: this.state.reviewId,
              status: this.state.status,
              cleanupAt: new Date(cleanupDueAt).toISOString(),
            }
          );
          return;
        }

        // Cleanup: Delete all DO storage after 7 days
        console.log('[CodeReviewOrchestrator] Cleaning up completed review', {
          reviewId: this.state.reviewId,
          status: this.state.status,
        });
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
        // The object stays warm; a deleted review must not answer from memory afterwards.
        this.reviewState = undefined;
      } else if (this.state.status === 'queued') {
        console.log('[CodeReviewOrchestrator] Queued review alarm starting review', {
          reviewId: this.state.reviewId,
          ...traceLogFields(this.state.traceContext),
        });
        try {
          await this.runReview();
        } catch (error) {
          // Only a review that is still queued can make progress on a runtime alarm retry.
          // If runReview persisted a terminal state before throwing (for example, a failed
          // DB status callback), a retried alarm would take the cleanup branch and delete
          // the review well before CLEANUP_DELAY_MS instead of retrying that write.
          const failedState = this.reviewState;
          if (failedState && failedState.status !== 'queued') {
            // updateStatus() and setLocalTerminalStateFromDB() persist the terminal state before
            // scheduling cleanup, so a setAlarm() failure leaves a terminal review with no alarm.
            // Re-arm cleanup before suppressing the error; a failed re-arm still propagates so
            // the runtime retries instead of retaining the stored review indefinitely.
            if (isTerminalStatus(failedState.status)) {
              const scheduledAlarm = await this.ctx.storage.getAlarm();
              if (scheduledAlarm === null || scheduledAlarm <= Date.now()) {
                await this.ctx.storage.setAlarm(CodeReviewOrchestrator.cleanupDueAt(failedState));
                console.warn(
                  '[CodeReviewOrchestrator] Re-armed cleanup alarm after terminal review failure',
                  {
                    reviewId: failedState.reviewId,
                    status: failedState.status,
                  }
                );
              }
            }
            console.error(
              '[CodeReviewOrchestrator] Queued review alarm failed after leaving queued state',
              {
                reviewId: failedState.reviewId,
                status: failedState.status,
                errorType: (error as Error)?.constructor?.name,
                errorMessage: error instanceof Error ? error.message : String(error),
              }
            );
            return;
          }
          throw error;
        }
      } else if (this.state.status === 'running') {
        console.log('[CodeReviewOrchestrator] Fallback alarm no-op for running review', {
          reviewId: this.state.reviewId,
        });
      } else {
        // Unexpected state - log for debugging
        console.warn('[CodeReviewOrchestrator] Alarm fired for non-terminal state', {
          reviewId: this.state.reviewId,
          status: this.state.status,
        });
      }
    } catch (error) {
      console.error('[CodeReviewOrchestrator] Alarm handler crashed:', {
        reviewId: this.reviewState?.reviewId,
        status: this.reviewState?.status,
        errorType: (error as Error)?.constructor?.name,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * Load state from durable storage.
   */
  private async loadState(): Promise<void> {
    const storedState = await this.ctx.storage.get<CodeReview>('state');
    // Assign unconditionally: empty storage must clear a cache left warm, never preserve it.
    this.reviewState = storedState;

    if (storedState) {
      console.log('[CodeReviewOrchestrator] State loaded from storage', {
        reviewId: storedState.reviewId,
        status: storedState.status,
        ...traceLogFields(storedState.traceContext),
      });
    }
  }

  /**
   * Update review status locally and in Next.js DB
   */
  private async updateStatus(
    status: CodeReviewStatus,
    options?: {
      sessionId?: string;
      cliSessionId?: string;
      errorMessage?: string;
      terminalReason?: CloudAgentTerminalReason;
    },
    traceContext?: TraceContext
  ): Promise<UpdateStatusResult> {
    // Read the cache once: the whole update is computed from it and persisted as one object.
    const current = this.state;

    // Check if there are any actual changes to process
    const statusChanged = current.status !== status;
    const sessionIdChanged =
      options !== undefined && 'sessionId' in options && options.sessionId !== current.sessionId;
    const cliSessionIdChanged =
      options !== undefined &&
      'cliSessionId' in options &&
      options.cliSessionId !== current.cliSessionId;
    const errorMessageChanged =
      options !== undefined &&
      'errorMessage' in options &&
      options.errorMessage !== current.errorMessage;
    const terminalReasonChanged =
      options !== undefined &&
      'terminalReason' in options &&
      options.terminalReason !== current.terminalReason;

    // Early return only if nothing has changed
    if (
      !statusChanged &&
      !sessionIdChanged &&
      !cliSessionIdChanged &&
      !errorMessageChanged &&
      !terminalReasonChanged
    ) {
      if (status !== 'running') {
        return 'updated';
      }

      try {
        return await this.updateDBStatus(status, options, traceContext);
      } catch (error) {
        console.error('[CodeReviewOrchestrator] Failed to refresh DB running status:', {
          error: error instanceof Error ? error.message : String(error),
          ...traceLogFields(traceContext ?? this.state.traceContext),
        });
        return 'updated';
      }
    }

    // Build the next state and persist it before this object can see it: a failed write must
    // leave both storage and the in-memory cache on the previous state.
    const nextState: CodeReview = { ...current };

    if (statusChanged) {
      nextState.status = status;

      // Update timestamps based on status
      if (status === 'running' && !nextState.startedAt) {
        nextState.startedAt = new Date().toISOString();
      }

      if (status === 'completed' || status === 'failed' || status === 'cancelled') {
        nextState.completedAt = new Date().toISOString();
      }
    }

    // Update metadata (sessionId, cliSessionId, errorMessage) even if status didn't change
    if (options !== undefined && 'sessionId' in options && options.sessionId) {
      nextState.sessionId = options.sessionId;
    }

    if (options !== undefined && 'cliSessionId' in options && options.cliSessionId) {
      nextState.cliSessionId = options.cliSessionId;
    }

    if (options !== undefined && 'errorMessage' in options) {
      // Error messages can be empty strings (though unusual)
      nextState.errorMessage = options.errorMessage;
    }

    if (options !== undefined && 'terminalReason' in options) {
      nextState.terminalReason = options.terminalReason;
    }

    nextState.updatedAt = new Date().toISOString();

    await this.ctx.storage.put('state', nextState);
    this.reviewState = nextState;

    if (
      statusChanged &&
      (status === 'completed' || status === 'failed' || status === 'cancelled')
    ) {
      // Schedule cleanup alarm for 7 days from now
      await this.ctx.storage.setAlarm(CodeReviewOrchestrator.cleanupDueAt(nextState));

      console.log('[CodeReviewOrchestrator] Scheduled cleanup alarm', {
        reviewId: nextState.reviewId,
        status,
        cleanupIn: '7 days',
      });
    }

    // Update Next.js DB via internal API
    try {
      const dbUpdateResult = await this.updateDBStatus(status, options, traceContext);
      if (dbUpdateResult === 'db-terminal') {
        return 'db-terminal';
      }
    } catch (error) {
      console.error('[CodeReviewOrchestrator] Failed to update DB status:', error);

      // For terminal states (completed/failed/cancelled), DB update MUST succeed
      // Otherwise frontend will poll forever thinking review is still running and also blocking the slot in the queue
      const isTerminalState =
        status === 'completed' || status === 'failed' || status === 'cancelled';
      if (isTerminalState) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        throw new Error(`Critical: Failed to update DB status to '${status}': ${errorMessage}`);
      }
      // For non-terminal states (queued/running), continue - we've saved state locally
    }

    return 'updated';
  }

  private async setLocalTerminalStateFromDB(
    status: Extract<CodeReviewStatus, 'completed' | 'failed' | 'cancelled'>,
    terminalReason?: CloudAgentTerminalReason | null
  ): Promise<void> {
    const nextState: CodeReview = { ...this.state, status };
    if (terminalReason !== undefined) {
      nextState.terminalReason = terminalReason ?? undefined;
    }
    nextState.completedAt = nextState.completedAt ?? new Date().toISOString();
    nextState.updatedAt = new Date().toISOString();
    await this.ctx.storage.put('state', nextState);
    this.reviewState = nextState;
    await this.ctx.storage.setAlarm(CodeReviewOrchestrator.cleanupDueAt(nextState));
    console.log('[CodeReviewOrchestrator] Local state synced to terminal DB status', {
      reviewId: nextState.reviewId,
      status,
    });
  }

  /**
   * Call Next.js internal API to update review status in DB
   */
  private async updateDBStatus(
    status: CodeReviewStatus,
    options?: {
      sessionId?: string;
      cliSessionId?: string;
      errorMessage?: string;
      terminalReason?: CloudAgentTerminalReason;
    },
    traceContext?: TraceContext
  ): Promise<UpdateStatusResult> {
    const effectiveTraceContext = traceContext ?? this.state.traceContext;
    const credential = await statusCallbackCredential(
      this.env,
      this.ctx,
      this.state.reviewId,
      this.state.attemptId,
      this.env.API_URL
    );

    // Payload without reviewId (it's in the URL path)
    const payload = {
      status,
      sessionId: options?.sessionId,
      cliSessionId: options?.cliSessionId,
      errorMessage: options?.errorMessage,
      terminalReason: options?.terminalReason,
    };

    const response = await fetchWithTimeout(
      fetch,
      callbackUrlForAttempt(this.env.API_URL, this.state.reviewId, this.state.attemptId),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(effectiveTraceContext ? traceHeaders(effectiveTraceContext) : {}),
          ...credential.headers,
        },
        body: JSON.stringify(payload),
        // A redirect must never carry the callback credential to another location.
        redirect: 'manual',
      },
      STATUS_CALLBACK_TIMEOUT_MS
    );

    if (!response.ok) {
      const boundedError = response.body
        ? await readBoundedBody(response.body, STATUS_CALLBACK_RESPONSE_MAX_BYTES, {
            deadlineMs: STATUS_CALLBACK_TIMEOUT_MS,
          })
        : null;
      let errorText = '';
      if (boundedError?.ok) {
        try {
          errorText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
            boundedError.bytes
          );
        } catch {
          errorText = '';
        }
      }
      throw new Error(`Failed to update DB status: ${response.status} ${errorText}`);
    }

    const boundedBody = response.body
      ? await readBoundedBody(response.body, STATUS_CALLBACK_RESPONSE_MAX_BYTES, {
          deadlineMs: STATUS_CALLBACK_TIMEOUT_MS,
        })
      : null;
    if (boundedBody === null || !boundedBody.ok) {
      throw new Error(`Failed to update DB status: ${response.status} invalid response body`);
    }
    const decodedBody = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
      boundedBody.bytes
    );
    const body = InternalStatusResponseSchema.parse(JSON.parse(decodedBody));
    if (body.message === 'Review already in terminal state' && body.currentStatus) {
      await this.setLocalTerminalStateFromDB(body.currentStatus, body.terminalReason);
      return 'db-terminal';
    }

    return 'updated';
  }

  private getTerminalReason(
    error: unknown,
    retryClassification: CloudAgentNextFreshRetryClassification
  ): CloudAgentTerminalReason | undefined {
    if (error instanceof CloudAgentNextBillingError) {
      return 'billing';
    }

    if (!(error instanceof Error)) {
      return undefined;
    }

    const message = error.message.toLowerCase();

    if (isSelectedModelActionRequiredMessage(message)) {
      return 'selected_model_unavailable';
    }

    if (
      message.includes('timeout') ||
      message.includes('timed out') ||
      message.includes('etimedout')
    ) {
      return 'timeout';
    }

    // Structured prepareSession server errors become upstream_error so the
    // recovery sweep can retry them; known configuration refusals stay unclassified.
    if (
      retryClassification.failureCategory === 'unclassified_5xx' &&
      error instanceof CloudAgentNextError &&
      error.procedure === 'prepareSession' &&
      error.status >= 500 &&
      error.status < 600
    ) {
      const trpcError = parseTrpcErrorBody(error.body);
      if (
        trpcError?.code === 'INTERNAL_SERVER_ERROR' &&
        trpcError.message !== undefined &&
        !PREPARE_SESSION_CONFIGURATION_REFUSAL_MESSAGES.has(trpcError.message.trim().toLowerCase())
      ) {
        return 'upstream_error';
      }
    }

    if (
      message.includes('upstream') ||
      message.includes('internal server') ||
      message.includes('502') ||
      message.includes('503') ||
      message.includes('504')
    ) {
      return 'upstream_error';
    }

    // Return undefined for unrecognized errors so NULL in the DB
    // differentiates "not yet classified" from a known category.
    return undefined;
  }

  /**
   * RPC method: Start the review.
   */
  async start(params: {
    reviewId: string;
    attemptId?: string;
    authToken: string;
    sessionInput: SessionInput;
    owner: {
      type: 'user' | 'org';
      id: string;
      userId: string;
    };
    skipBalanceCheck?: boolean;
    previousCloudAgentSessionId?: string;
    repositorySize?: string | null;
    runReviewDelayMs?: number;
    reviewAgents?: ReviewAgentsConfig;
    traceContext?: TraceContext;
  }): Promise<{ status: CodeReviewStatus }> {
    if (!this.reviewState) {
      await this.loadState();
    }

    if (this.reviewState) {
      console.log('[CodeReviewOrchestrator] Duplicate start ignored', {
        reviewId: this.reviewState.reviewId,
        status: this.reviewState.status,
      });

      return { status: this.reviewState.status };
    }

    const state: CodeReview = {
      reviewId: params.reviewId,
      attemptId: params.attemptId,
      authToken: params.authToken,
      sessionInput: params.sessionInput,
      owner: params.owner,
      status: 'queued',
      updatedAt: new Date().toISOString(),
      skipBalanceCheck: params.skipBalanceCheck,
      previousCloudAgentSessionId:
        params.sessionInput.platform === 'bitbucket'
          ? undefined
          : params.previousCloudAgentSessionId,
      repositorySize: params.repositorySize,
      reviewAgents: params.reviewAgents,
      ...(params.traceContext ? { traceContext: params.traceContext } : {}),
    };
    // Forward plumbing: today execution consumes only the standard reviewer settings
    // (agents[0] / sessionInput). Log the full selection for observability ahead of
    // council (multi-agent) mode, which will consume the rest. This is a pure
    // observability log before the state and alarm write: a malformed payload
    // (non-array agents, null entries, etc.) must never throw here. Keep it total.
    if (params.reviewAgents) {
      const agents = params.reviewAgents.agents;
      console.log('[CodeReviewOrchestrator] Review agent selections', {
        reviewId: params.reviewId,
        reviewType: params.reviewAgents.reviewType,
        agentCount: Array.isArray(agents) ? agents.length : 0,
        agentRoles: Array.isArray(agents) ? agents.map(agent => agent?.role) : [],
      });
    }
    const runReviewDelayMs = params.runReviewDelayMs ?? CodeReviewOrchestrator.RUN_REVIEW_DELAY_MS;
    const alarmAt = Date.now() + runReviewDelayMs;

    // Persist the queued state and its initial alarm together: a failed schedule must not
    // leave an accepted review that no alarm will ever start.
    await this.ctx.storage.transaction(async txn => {
      await txn.put('state', state);
      await txn.setAlarm(alarmAt);
    });
    this.reviewState = state;

    console.log('[CodeReviewOrchestrator] Review created and queued', {
      reviewId: params.reviewId,
      owner: params.owner,
      ...traceLogFields(params.traceContext),
    });

    console.log('[CodeReviewOrchestrator] Scheduled queued review alarm', {
      reviewId: params.reviewId,
      delayMs: runReviewDelayMs,
      ...traceLogFields(params.traceContext),
    });

    return { status: this.state.status };
  }

  /**
   * RPC method: Return current state.
   */
  async status(): Promise<CodeReviewStatusResponse> {
    const currentStatus = await this.getStatus();
    if (!currentStatus) {
      throw new Error('Review not found');
    }

    return currentStatus;
  }

  async getStatus(): Promise<CodeReviewStatusResult> {
    if (!this.reviewState) {
      await this.loadState();
    }

    if (!this.reviewState) {
      return null;
    }

    return {
      reviewId: this.state.reviewId,
      attemptId: this.state.attemptId,
      status: this.state.status,
      sessionId: this.state.sessionId,
      cliSessionId: this.state.cliSessionId,
      startedAt: this.state.startedAt,
      completedAt: this.state.completedAt,
      model: this.state.model,
      totalTokensIn: this.state.totalTokensIn,
      totalTokensOut: this.state.totalTokensOut,
      totalCost: this.state.totalCost,
      errorMessage: this.state.errorMessage,
      terminalReason: this.state.terminalReason,
    };
  }

  async retryFreshAfterInfraFailure(params: {
    sessionId?: string;
    reason: string;
    /**
     * Fresh workflow token minted by the caller for this retry. The token the
     * original dispatch stored expires one hour after that dispatch, so a retry
     * must carry its own. Absent only for a web release that predates the field:
     * the stored token is used then, so a rollout keeps retries that can still run.
     * Remove the fallback after every web deployment sends the field.
     */
    authToken?: string;
    retryAttemptId?: string;
    traceContext?: TraceContext;
  }): Promise<boolean> {
    await this.loadState();

    if (!this.reviewState) {
      return false;
    }

    if (this.state.sandboxRetryAttempted === true) {
      return false;
    }

    if (params.sessionId && this.state.sessionId && params.sessionId !== this.state.sessionId) {
      console.warn(
        '[CodeReviewOrchestrator] retryFreshAfterInfraFailure ignored session mismatch',
        {
          reviewId: this.state.reviewId,
          requestedSessionId: params.sessionId,
          currentSessionId: this.state.sessionId,
        }
      );
      return false;
    }

    if (!params.retryAttemptId) {
      return false;
    }

    const retryState: CodeReview = { ...this.state, sandboxRetryAttempted: true };
    const retryTraceContext = params.traceContext ?? retryState.traceContext;
    await this.ctx.storage.put('state', retryState);
    this.reviewState = retryState;
    const retryDelayMs = CodeReviewOrchestrator.getAutoRetryDelayMs();

    // Everything below reads the local snapshot: a cleanup alarm during the child RPC can clear
    // this object's cache, and the retry was already decided and persisted.
    const retryId = this.env.CODE_REVIEW_ORCHESTRATOR.idFromName(
      doNameForAttempt(retryState.reviewId, params.retryAttemptId)
    );
    const retryStub = this.env.CODE_REVIEW_ORCHESTRATOR.get(retryId);
    const started = await retryStub.start({
      reviewId: retryState.reviewId,
      attemptId: params.retryAttemptId,
      authToken: params.authToken ?? retryState.authToken,
      sessionInput: retryState.sessionInput,
      owner: retryState.owner,
      skipBalanceCheck: retryState.skipBalanceCheck,
      previousCloudAgentSessionId: undefined,
      repositorySize: retryState.repositorySize,
      reviewAgents: retryState.reviewAgents,
      runReviewDelayMs: retryDelayMs,
      ...(retryTraceContext ? { traceContext: retryTraceContext } : {}),
    });

    console.warn(
      '[CodeReviewOrchestrator] Retrying review with fresh session after infra failure',
      {
        reviewId: retryState.reviewId,
        failedAttemptId: retryState.attemptId,
        retryAttemptId: params.retryAttemptId,
        reason: params.reason,
        status: started.status,
        retryDelayMs,
        ...traceLogFields(retryTraceContext),
      }
    );

    return started.status === 'queued' || started.status === 'running';
  }

  /**
   * RPC method: Cancel a running review.
   * Prevents retries, interrupts the Cloud Agent Next session, and keeps the
   * review cancellable when the terminal status write fails.
   *
   * `terminalReason` is the cancelling caller's structured decision (a user
   * cancellation, supersession, and so on). It is stored with the cancellation
   * so the review's outcome is not left unattributed.
   */
  async cancel(
    reason?: string,
    terminalReason?: CancelReviewTerminalReason,
    traceContext?: TraceContext
  ): Promise<boolean> {
    await this.loadState();

    if (!this.reviewState) {
      return false;
    }

    const effectiveTraceContext = traceContext ?? this.state.traceContext;

    // Only cancel if review is queued or running
    const cancellableStatuses: CodeReviewStatus[] = ['queued', 'running'];
    if (!cancellableStatuses.includes(this.state.status)) {
      return false;
    }

    // A repeated cancel can omit the reason. Keep the reason the first caller chose, so a
    // retry write cannot erase it.
    const effectiveTerminalReason = terminalReason ?? this.cancellationTerminalReason;

    this.cancelled = true;
    this.cancellationTerminalReason = effectiveTerminalReason;

    const errorMessage = reason ? `Review cancelled: ${reason}` : 'Review cancelled';

    // Stop the remote execution first: it must not depend on the status write.
    if (this.state.sessionId) {
      try {
        await this.interruptCloudAgentSession(this.state.sessionId, effectiveTraceContext);
        console.log('[CodeReviewOrchestrator] Cloud agent session interrupted', {
          reviewId: this.state.reviewId,
          sessionId: this.state.sessionId,
          ...traceLogFields(effectiveTraceContext),
        });
      } catch (interruptError) {
        console.warn('[CodeReviewOrchestrator] Failed to interrupt cloud agent session', {
          reviewId: this.state.reviewId,
          sessionId: this.state.sessionId,
          error: interruptError instanceof Error ? interruptError.message : String(interruptError),
          ...traceLogFields(effectiveTraceContext),
        });
      }
    }

    // Snapshot the durable inputs so a failed status write can be rolled back.
    try {
      await this.persistCancellation(errorMessage, effectiveTerminalReason, effectiveTraceContext);
    } catch (error) {
      console.warn('[CodeReviewOrchestrator] Cancellation status write failed; restored state', {
        reviewId: this.state.reviewId,
        attemptId: this.state.attemptId,
        status: this.state.status,
        error: error instanceof Error ? error.message : String(error),
        ...traceLogFields(effectiveTraceContext),
      });

      throw error;
    }

    console.log('[CodeReviewOrchestrator] Review cancelled', {
      reviewId: this.state.reviewId,
      reason,
      terminalReason: effectiveTerminalReason,
      ...traceLogFields(effectiveTraceContext),
    });

    return true;
  }

  /**
   * Record the terminal cancellation status. When the status write fails, restore the
   * previous review state and alarm so the review stays cancellable, then rethrow.
   */
  private async persistCancellation(
    errorMessage: string,
    terminalReason?: CancelReviewTerminalReason,
    traceContext?: TraceContext
  ): Promise<void> {
    const previousState = structuredClone(this.state);
    const previousAlarm = await this.ctx.storage.getAlarm();

    try {
      await this.updateStatus('cancelled', { errorMessage, terminalReason }, traceContext);
    } catch (error) {
      // Restore storage first, then the cache: a failed rollback write must not leave the object
      // believing a cancellation that storage never held.
      await this.ctx.storage.put('state', previousState);
      this.reviewState = previousState;

      if (previousAlarm === null) {
        await this.ctx.storage.deleteAlarm();
      } else {
        await this.ctx.storage.setAlarm(previousAlarm);
      }

      throw error;
    }
  }

  /** Interrupt the cloud agent session to stop it from running and posting comments. */
  private async interruptCloudAgentSession(
    sessionId: string,
    traceContext: TraceContext | undefined = this.state.traceContext
  ): Promise<void> {
    await this.getCloudAgentNextCaller().client.interruptSession(
      withTraceHeaders({ Authorization: `Bearer ${this.state.authToken}` }, traceContext),
      { sessionId }
    );
  }

  /**
   * Stop a cloud-agent-next session that must not run or keep running.
   * The caller has decided the review no longer needs the session, so a failed
   * interrupt must not throw.
   */
  private async interruptAbandonedSession(
    source: string,
    cloudAgentSessionId: string,
    reason: string
  ): Promise<void> {
    console.log('[CodeReviewOrchestrator] Abandoning cloud-agent-next session', {
      reviewId: this.state.reviewId,
      attemptId: this.state.attemptId,
      source,
      reason,
      cloudAgentSessionId,
      reviewStatus: this.state.status,
    });

    try {
      await this.interruptCloudAgentSession(cloudAgentSessionId);
    } catch (interruptError) {
      console.warn('[CodeReviewOrchestrator] Failed to interrupt abandoned session', {
        reviewId: this.state.reviewId,
        attemptId: this.state.attemptId,
        source,
        reason,
        cloudAgentSessionId,
        error: interruptError instanceof Error ? interruptError.message : String(interruptError),
      });
    }
  }

  /**
   * Interrupt every cloud-agent-next session the caller is about to discard.
   * Session ids that are unset or repeated across the recorded fields are
   * interrupted once, in the order the session and the previous session are recorded.
   */
  private async interruptDiscardedSessions(source: string, reason: string): Promise<void> {
    const sessionIds = [this.state.sessionId, this.state.previousCloudAgentSessionId].filter(
      (sessionId): sessionId is string => typeof sessionId === 'string' && sessionId.length > 0
    );

    for (const cloudAgentSessionId of new Set(sessionIds)) {
      await this.interruptAbandonedSession(source, cloudAgentSessionId, reason);
    }
  }

  /**
   * Record the cloud-agent-next session and decide whether its execution may start.
   * A cancellation or a terminal review wins over a session that is ready to run:
   * the session is abandoned and the caller must not start it.
   */
  private async confirmExecutionAllowed(
    source: string,
    cloudAgentSessionId: string,
    cliSessionId?: string
  ): Promise<boolean> {
    // A cancel that arrived while the session was being prepared could not interrupt a
    // session id it did not know yet, so this run owns the abandonment.
    if (this.cancelled) {
      await this.interruptAbandonedSession(source, cloudAgentSessionId, 'cancelled_before_record');
      return false;
    }

    const options: { sessionId: string; cliSessionId?: string } = {
      sessionId: cloudAgentSessionId,
    };
    if (cliSessionId) {
      options.cliSessionId = cliSessionId;
    }

    const statusUpdateResult = await this.updateStatus('running', options);
    if (statusUpdateResult === 'db-terminal') {
      await this.interruptAbandonedSession(source, cloudAgentSessionId, 'review_already_terminal');
      return false;
    }

    // A cancel can also land while the status update above is in flight. cancel() interrupts
    // the session once it is recorded, and this run must still not start it.
    if (this.cancelled) {
      await this.interruptAbandonedSession(source, cloudAgentSessionId, 'cancelled_during_record');
      return false;
    }

    return true;
  }

  /**
   * RPC method: Run the review.
   * Called via HTTP context or alarm to start queued work.
   */
  async runReview(): Promise<void> {
    await this.loadState();

    // Guard: only run if queued (prevents double execution)
    if (!this.reviewState || this.reviewState.status !== 'queued') {
      console.log('[CodeReviewOrchestrator] runReview skipped - not in queued state', {
        reviewId: this.reviewState?.reviewId,
        status: this.reviewState?.status,
      });
      return;
    }

    // A cancellation that has not completed must not start work. Retry recording the
    // terminal status so a recovered backend reconciles the record; a queued review has
    // no session, so settling it locally is equivalent and lets cleanup reclaim it.
    if (this.cancelled) {
      try {
        await this.persistCancellation('Review cancelled', this.cancellationTerminalReason);
      } catch (error) {
        console.warn(
          '[CodeReviewOrchestrator] Pending cancellation not recorded; settled locally',
          {
            reviewId: this.state.reviewId,
            error: error instanceof Error ? error.message : String(error),
          }
        );
        await this.setLocalTerminalStateFromDB('cancelled', this.cancellationTerminalReason);
      }
      return;
    }

    if (
      this.state.previousCloudAgentSessionId &&
      this.state.sessionInput.platform !== 'bitbucket'
    ) {
      await this.runWithCloudAgentNextFollowup();
    } else {
      await this.runWithCloudAgentNext();
    }
  }

  // ---------------------------------------------------------------------------
  // cloud-agent-next flow (feature-flagged)
  // Uses prepareSession + initiateFromKilocodeSessionV2 with callback-based completion.
  // ---------------------------------------------------------------------------

  /**
   * Orchestration via cloud-agent-next.
   * Calls prepareSession + initiateFromKilocodeSessionV2.
   * Terminal status is delivered reliably via cloud-agent-next's callback queue.
   */
  private async runWithCloudAgentNext(): Promise<void> {
    const runStartTime = Date.now();
    const { client, credential } = this.getCloudAgentNextCaller();

    try {
      const statusUpdateResult = await this.updateStatus('running');
      if (statusUpdateResult === 'db-terminal') return;

      console.log('[CodeReviewOrchestrator] Starting review via cloud-agent-next', {
        reviewId: this.state.reviewId,
        timestamp: new Date().toISOString(),
        ...traceLogFields(this.state.traceContext),
      });

      // A review that was ended while this run was queued must not allocate a session.
      if (this.cancelled || isTerminalStatus(this.state.status)) {
        console.log(
          '[CodeReviewOrchestrator] Skipping session preparation - review no longer live',
          {
            reviewId: this.state.reviewId,
            reviewStatus: this.state.status,
          }
        );
        return;
      }

      // Build common headers for prepareSession (internalApiProtectedProcedure)
      const internalHeaders: Record<string, string> = {
        Authorization: `Bearer ${this.state.authToken}`,
        ...(await credential('prepare', this.ctx)),
      };
      if (this.state.skipBalanceCheck) {
        internalHeaders['x-skip-balance-check'] = 'true';
        Object.assign(internalHeaders, await credential('balance', this.ctx));
      }

      // Step 1: Prepare session with callback target
      const callbackTarget = await callbackTargetForAttempt(
        this.env.API_URL,
        this.state.reviewId,
        this.state.attemptId,
        await readCodeReviewInfraSecret(this.env, 'CODE_REVIEW_CALLBACK_TOKEN_SECRET', this.ctx),
        this.state.traceContext
      );

      const sessionInput = this.state.sessionInput;
      const githubCloudReviewSkillAttached =
        sessionInput.platform === 'github' &&
        typeof sessionInput.githubRepo === 'string' &&
        sessionInput.githubRepo.trim().length > 0;
      const bitbucketCloudReviewSkillAttached = isBitbucketCloudReviewSessionInput(sessionInput);
      const skillCue = githubCloudReviewSkillAttached
        ? buildGitHubCloudReviewSkillCue(this.state.reviewId)
        : bitbucketCloudReviewSkillAttached
          ? buildBitbucketCloudReviewSkillCue(
              this.state.reviewId,
              sessionInput.bitbucketPullRequestId,
              sessionInput.bitbucketExpectedHeadSha
            )
          : undefined;
      const runtimeSkills = githubCloudReviewSkillAttached
        ? [GITHUB_CLOUD_REVIEW_SKILL]
        : bitbucketCloudReviewSkillAttached
          ? [BITBUCKET_CLOUD_REVIEW_SKILL]
          : undefined;
      const prepareInput = buildPrepareSessionInput({
        sessionInput,
        prompt: skillCue ? `${sessionInput.prompt}\n\n${skillCue}` : sessionInput.prompt,
        ...(runtimeSkills === undefined ? {} : { runtimeSkills }),
        callbackTarget,
      });

      console.log('[CodeReviewOrchestrator] Calling prepareSession', {
        reviewId: this.state.reviewId,
        callbackUrl: callbackTarget.url,
        ...traceLogFields(this.state.traceContext),
        createdOnPlatform: prepareInput.createdOnPlatform,
        sandboxAllocation: prepareInput.sandboxAllocation ?? null,
        skipBalanceCheck: this.state.skipBalanceCheck,
        githubCloudReviewSkill: {
          attached: githubCloudReviewSkillAttached,
          name: GITHUB_CLOUD_REVIEW_SKILL_NAME,
          version: GITHUB_CLOUD_REVIEW_SKILL_VERSION,
        },
        bitbucketCloudReviewSkill: {
          attached: bitbucketCloudReviewSkillAttached,
          name: BITBUCKET_CLOUD_REVIEW_SKILL_NAME,
          version: BITBUCKET_CLOUD_REVIEW_SKILL_VERSION,
        },
      });

      const { cloudAgentSessionId, kiloSessionId } = await client.prepareSession(
        withTraceHeaders(internalHeaders, this.state.traceContext),
        prepareInput
      );

      const repositorySize = this.state.repositorySize ?? null;

      console.log('[CodeReviewOrchestrator] Session prepared', {
        reviewId: this.state.reviewId,
        attemptId: this.state.attemptId,
        cloudAgentSessionId,
        kiloSessionId,
        repositorySize,
        repositorySizeKnown: repositorySize !== null,
        ...traceLogFields(this.state.traceContext),
      });

      // Store session IDs immediately (no stream parsing needed)
      const executionAllowed = await this.confirmExecutionAllowed(
        'cloud-agent-next-fresh',
        cloudAgentSessionId,
        kiloSessionId
      );
      if (!executionAllowed) {
        return;
      }

      // Step 2: Initiate execution
      // initiateFromKilocodeSessionV2 is a protectedProcedure (Bearer token only)
      const userHeaders: Record<string, string> = {
        Authorization: `Bearer ${this.state.authToken}`,
      };
      if (this.state.skipBalanceCheck) {
        userHeaders['x-skip-balance-check'] = 'true';
        Object.assign(userHeaders, await credential('balance', this.ctx));
      }

      console.log('[CodeReviewOrchestrator] Calling initiateFromKilocodeSessionV2', {
        reviewId: this.state.reviewId,
        cloudAgentSessionId,
        ...traceLogFields(this.state.traceContext),
      });

      const initiateResult = await client.initiateFromPreparedSession(
        withTraceHeaders(userHeaders, this.state.traceContext),
        {
          cloudAgentSessionId,
        }
      );

      console.log('[CodeReviewOrchestrator] Execution started', {
        reviewId: this.state.reviewId,
        cloudAgentSessionId,
        executionId: initiateResult.executionId,
        status: initiateResult.status,
        ...traceLogFields(this.state.traceContext),
      });

      // Done — cloud-agent-next callback will deliver terminal status
      console.log('[CodeReviewOrchestrator] Review dispatched to cloud-agent-next', {
        reviewId: this.state.reviewId,
        sessionId: cloudAgentSessionId,
        note: 'Callback will update final status',
        ...traceLogFields(this.state.traceContext),
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      const retryClassification = classifyCloudAgentNextFreshSessionRetry(error);

      if (retryClassification.retryable) {
        if (
          await this.tryRetryFreshSessionAfterSandboxError(
            'cloud-agent-next-fresh',
            error,
            retryClassification
          )
        ) {
          return;
        }

        if (this.cancelled || isTerminalStatus(this.state.status)) {
          return;
        }

        await this.updateStatus('failed', {
          errorMessage,
          terminalReason: 'sandbox_error',
        });

        console.error('[CodeReviewOrchestrator] Review failed after fresh-session retry:', {
          reviewId: this.state.reviewId,
          error: errorMessage,
          retryOutcome: 'exhausted',
          ...retryClassification,
        });
        return;
      }

      this.logCloudAgentNextFreshSessionRetrySkipped(
        'cloud-agent-next-fresh',
        error,
        retryClassification
      );

      const terminalReason = this.getTerminalReason(error, retryClassification);

      await this.updateStatus('failed', { errorMessage, terminalReason });

      console.error('[CodeReviewOrchestrator] Review failed (cloud-agent-next):', {
        reviewId: this.state.reviewId,
        error: errorMessage,
        ...retryClassification,
      });
    } finally {
      const totalExecutionTimeMs = Date.now() - runStartTime;
      const minutes = Math.floor(totalExecutionTimeMs / 60000);
      const seconds = Math.floor((totalExecutionTimeMs % 60000) / 1000);

      console.log('[CodeReviewOrchestrator] Run completed (cloud-agent-next)', {
        reviewId: this.state.reviewId,
        sessionId: this.state.sessionId,
        status: this.state.status,
        totalExecutionTimeMs,
        totalExecutionTime: `${minutes}m ${seconds}s`,
        timestamp: new Date().toISOString(),
      });
    }
  }

  // ---------------------------------------------------------------------------
  // cloud-agent-next follow-up flow (session continuation)
  // Uses sendMessageV2 to reuse an existing session from a previous review.
  // Falls back to fresh session (prepareSession + initiate) on failure.
  // ---------------------------------------------------------------------------

  /**
   * Orchestration via cloud-agent-next with session continuation.
   * Calls sendMessageV2 on an existing session from a previous review.
   * On failure (404, 409, etc.), falls back to runWithCloudAgentNext() for a fresh session.
   */
  private async runWithCloudAgentNextFollowup(): Promise<void> {
    const previousSessionId = this.state.previousCloudAgentSessionId;
    if (!previousSessionId) {
      throw new Error('runWithCloudAgentNextFollowup called without previousCloudAgentSessionId');
    }
    const { client, credential } = this.getCloudAgentNextCaller();

    console.log('[CodeReviewOrchestrator] Attempting session continuation via sendMessageV2', {
      reviewId: this.state.reviewId,
      previousCloudAgentSessionId: previousSessionId,
    });

    try {
      const statusUpdateResult = await this.updateStatus('running');
      if (statusUpdateResult === 'db-terminal') return;

      const userHeaders: Record<string, string> = {
        Authorization: `Bearer ${this.state.authToken}`,
      };
      if (this.state.skipBalanceCheck) {
        userHeaders['x-skip-balance-check'] = 'true';
        Object.assign(userHeaders, await credential('balance', this.ctx));
      }

      let health: CloudAgentSessionHealthOutput;
      try {
        health = await client.getSessionHealth(
          withTraceHeaders(userHeaders, this.state.traceContext),
          {
            cloudAgentSessionId: previousSessionId,
          }
        );
      } catch (error) {
        if (error instanceof CloudAgentNextBillingError) {
          throw error;
        }

        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        console.warn('[CodeReviewOrchestrator] Session health preflight failed', {
          reviewId: this.state.reviewId,
          previousCloudAgentSessionId: previousSessionId,
          error: errorMessage,
        });
        await this.runFreshCloudAgentNextFallback(previousSessionId);
        return;
      }

      if (!canContinueCloudAgentNextSession(health)) {
        console.warn('[CodeReviewOrchestrator] Previous cloud-agent-next session is unhealthy', {
          reviewId: this.state.reviewId,
          previousCloudAgentSessionId: previousSessionId,
          sandboxStatus: health.sandboxStatus,
          executionHealth: health.executionHealth,
          activeExecutionId: health.activeExecutionId,
        });
        await this.runFreshCloudAgentNextFallback(previousSessionId);
        return;
      }

      // A continuation stays on the previous sandbox, so it may reuse the
      // session only while the review's compute choice still matches that
      // sandbox and the owner may still select it. The default placement is
      // always authorized; an older Worker that reports neither field is
      // reused only on that default path.
      const effectiveAllocation =
        this.state.sessionInput.sandboxAllocation === undefined
          ? undefined
          : normalizeSandboxAllocation(this.state.sessionInput.sandboxAllocation);
      const storedAllocation =
        health.sandboxAllocation === undefined
          ? undefined
          : normalizeSandboxAllocation(health.sandboxAllocation);
      const placementMatches = storedAllocation === effectiveAllocation;
      const allocationAuthorized =
        effectiveAllocation === undefined || health.sandboxAllocationAuthorized === true;
      if (!placementMatches || !allocationAuthorized) {
        console.warn(
          '[CodeReviewOrchestrator] Previous session placement changed or is no longer authorized',
          {
            reviewId: this.state.reviewId,
            previousCloudAgentSessionId: previousSessionId,
            storedAllocation: storedAllocation ?? null,
            effectiveAllocation: effectiveAllocation ?? null,
            allocationAuthorized,
          }
        );
        await this.runFreshCloudAgentNextFallback(previousSessionId);
        return;
      }

      // Build internal headers (internalApiProtectedProcedure — API key + Bearer token)
      const internalHeaders: Record<string, string> = {
        Authorization: `Bearer ${this.state.authToken}`,
        ...(await credential('update', this.ctx)),
      };
      if (this.state.skipBalanceCheck) {
        internalHeaders['x-skip-balance-check'] = 'true';
      }

      // Step 1: Update callback target via updateSession (internal-only endpoint).
      // callbackTarget must be set through an internal procedure, not the
      // user-facing sendMessageV2, to prevent SSRF via arbitrary callback URLs.
      const callbackTarget = await callbackTargetForAttempt(
        this.env.API_URL,
        this.state.reviewId,
        this.state.attemptId,
        await readCodeReviewInfraSecret(this.env, 'CODE_REVIEW_CALLBACK_TOKEN_SECRET', this.ctx),
        this.state.traceContext
      );

      await client.updateSession(withTraceHeaders(internalHeaders, this.state.traceContext), {
        cloudAgentSessionId: previousSessionId,
        callbackTarget,
      });

      // A cancellation that landed during the health preflight must not start a turn.
      if (this.cancelled) {
        console.log('[CodeReviewOrchestrator] Follow-up skipped - review cancelled', {
          reviewId: this.state.reviewId,
          cloudAgentSessionId: previousSessionId,
        });
        return;
      }

      // Step 2: Send follow-up message (user-facing, no callbackTarget)
      console.log('[CodeReviewOrchestrator] Calling sendMessageV2', {
        reviewId: this.state.reviewId,
        cloudAgentSessionId: previousSessionId,
        callbackUrl: callbackTarget.url,
      });

      const sendResult = await client.sendMessageV2(
        withTraceHeaders(userHeaders, this.state.traceContext),
        {
          cloudAgentSessionId: previousSessionId,
          prompt: this.state.sessionInput.prompt,
          mode: this.state.sessionInput.mode,
          model: this.state.sessionInput.model,
          variant: this.state.sessionInput.variant,
          githubToken: this.state.sessionInput.githubToken,
          gitToken: this.state.sessionInput.gitToken,
        }
      );

      // Store session ID (reusing the previous one); a cancellation that landed while the
      // message was being sent abandons the execution instead of reporting it as started.
      const executionAllowed = await this.confirmExecutionAllowed(
        'cloud-agent-next-followup',
        previousSessionId
      );
      if (!executionAllowed) {
        return;
      }

      console.log('[CodeReviewOrchestrator] Follow-up execution started via sendMessageV2', {
        reviewId: this.state.reviewId,
        cloudAgentSessionId: previousSessionId,
        executionId: sendResult.executionId,
        status: sendResult.status,
      });

      // Done — cloud-agent-next callback will deliver terminal status
    } catch (error) {
      if (error instanceof CloudAgentNextBillingError) {
        const errorMessage = error.message;
        await this.updateStatus('failed', {
          errorMessage,
          terminalReason: 'billing',
        });

        console.warn(
          '[CodeReviewOrchestrator] cloud-agent-next billing failure, skipping fresh session fallback',
          {
            reviewId: this.state.reviewId,
            previousCloudAgentSessionId: previousSessionId,
            error: errorMessage,
          }
        );
        return;
      }

      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      const retryClassification = classifyCloudAgentNextFreshSessionRetry(error);

      if (retryClassification.retryable) {
        if (
          await this.tryRetryFreshSessionAfterSandboxError(
            'cloud-agent-next-followup',
            error,
            retryClassification
          )
        ) {
          return;
        }

        if (this.cancelled || isTerminalStatus(this.state.status)) {
          return;
        }

        await this.updateStatus('failed', {
          errorMessage,
          terminalReason: 'sandbox_error',
        });

        console.warn('[CodeReviewOrchestrator] sendMessageV2 failure after fresh-session retry', {
          reviewId: this.state.reviewId,
          previousCloudAgentSessionId: previousSessionId,
          error: errorMessage,
          retryOutcome: 'exhausted',
          ...retryClassification,
        });
        return;
      }

      this.logCloudAgentNextFreshSessionRetrySkipped(
        'cloud-agent-next-followup',
        error,
        retryClassification
      );

      console.warn('[CodeReviewOrchestrator] sendMessageV2 failed, falling back to fresh session', {
        reviewId: this.state.reviewId,
        previousCloudAgentSessionId: previousSessionId,
        error: errorMessage,
        ...retryClassification,
      });

      // Reset status to running (it may have been set to running already, but ensure clean state)
      // Clear previousCloudAgentSessionId so the fresh session path doesn't try followup again
      await this.runFreshCloudAgentNextFallback(previousSessionId);
    }
  }
}
