/**
 * Dispatch Pending Reviews
 *
 * Core dispatch logic for code reviews. Checks available slots and dispatches
 * pending reviews to Cloudflare Worker.
 *
 * Triggered by:
 * 1. Webhook handler after creating new pending review
 * 2. Review completion (status update API) to dispatch next in queue
 */

import {
  CODE_REVIEW_CANCELLATION_MESSAGES,
  REVIEW_SUMMARY_MARKER,
} from '@kilocode/app-shared/code-review';
import { gitLabPublicationMarker } from '../summary/gitlab-publication-marker';

import crypto from 'crypto';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  cloud_agent_code_reviews,
  kilocode_users,
  type CloudAgentCodeReview,
} from '@kilocode/db/schema';
import { eq, and, count, sql, inArray } from 'drizzle-orm';
import type { Owner } from '../core';
import { prepareReviewPayload } from '../triggers/prepare-review-payload';
import { GitLabReviewCredentialRejectedError } from '../errors';
import { getAgentConfigForOwner } from '@/lib/agent-config/db/agent-configs';
import {
  bindThreadResolutionToAttempt,
  ensureCurrentCodeReviewAttemptFromReview,
  failReservedQueuedReview,
  releaseQueuedReviewClaim,
  reviewIsStillQueued,
  reviewIsStillReserved,
  reviewIsSuperseded,
  updateCodeReviewAttemptForCallback,
  updateCodeReviewStatusIfNonTerminal,
} from '../db/code-reviews';
import { captureException } from '@sentry/nextjs';
import { isSecretUnavailableError } from '@kilocode/web-shared/lib/server-secret';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  codeReviewWorkerClient,
  isCodeReviewWorkerTimeout,
  type ReviewStatusResponse,
} from '../client/code-review-worker-client';
import { CodeReviewPlatformSchema, type CodeReviewPlatform } from '../core/schemas';
import { DEFAULT_CODE_REVIEW_MODEL } from '../core/constants';
import { resolveEffectiveModel } from '../core/model-selection';
import { enabledSpecialists, isCouncilActive } from '@kilocode/worker-utils/code-review-council';
import { isLocalKiloManualCodeReview, type CodeReviewAgentConfig } from '@kilocode/db/schema-types';
import { appendCodeReviewAnalyticsPromptAppendix } from '../analytics/contracts';
import { getReviewAnalyticsEnabledFromConfig } from '../analytics/settings';
import { getIntegrationById } from '@/lib/integrations/db/platform-integrations';
import { updateCheckRun } from '@/lib/integrations/platforms/github/adapter';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  CODE_REVIEW_TERMINAL_REASONS,
  type CodeReviewTerminalReason,
} from '@kilocode/db/schema-types';
import {
  classifyCodeReviewActionRequiredFailure,
  disableCodeReviewForActionRequiredFailure,
  getCodeReviewActionRequiredCopy,
  getCodeReviewActionRequiredState,
  isCodeReviewActionRequiredReason,
  type CodeReviewActionRequiredReason,
} from '../action-required';
import {
  activeCodeReviewWorkCondition,
  reconsiderableCodeReviewWorkCondition,
  FUNDED_CODE_REVIEW_BALANCE_THRESHOLD_MICRODOLLARS,
  MAX_CONCURRENT_CODE_REVIEWS_PER_DEFAULT_USER,
  MAX_CONCURRENT_CODE_REVIEWS_PER_FUNDED_USER,
  MAX_CONCURRENT_CODE_REVIEWS_PER_ORG,
  staleQueuedCodeReviewCutoffSql,
  staleRunningCodeReviewCutoffSql,
  type PendingCodeReviewCreatedAtWindow,
} from './dispatch-constants';
import { getManualCodeReviewConfig, shouldPublishCodeReviewToProvider } from '../manual-config';
import {
  CODE_REVIEW_BILLING_FAILURE_MESSAGE,
  CODE_REVIEW_RECONNECT_FAILURE_MESSAGE,
  finalizeCodeReviewBillingFailure,
  finalizeCodeReviewReconnectFailure,
} from '../billing';
import { settleCodeReviewLedgerRow } from '../code-review-ledger';
import { resolveCodeReviewDispatchBilling } from './dispatch-billing';
import {
  CODE_REVIEW_DISPATCH_REASONS,
  logCodeReviewDispatchOutcome,
  type CodeReviewDispatchOutcomeDetails,
} from './dispatch-outcome-log';
import { dropStaleLateReservations } from './late-pending-review-staleness';

export type DispatchResult = {
  dispatched: number;
  notDispatched: number;
  activeCount: number;
};

export type TryDispatchPendingReviewsOptions = {
  /**
   * When provided, restricts pending work selection to reviews inside the cron
   * window. The cron drain passes its own window; direct dispatch paths leave
   * this unset. The late-review head check depends on row age, not on this
   * option, so an aged row woken by any caller is checked too.
   */
  pendingCreatedAtWindow?: PendingCodeReviewCreatedAtWindow;
};

type ReservedReview = {
  review: CloudAgentCodeReview;
  dispatchReservationId: string;
  /** False for a row recovered from `queued` rather than reserved from `pending`. */
  reservedFromPending: boolean;
};

type ReviewReservationBatch = {
  activeCount: number;
  reservations: ReservedReview[];
};

class CodeReviewActionRequiredDispatchError extends Error {
  readonly reason: CodeReviewActionRequiredReason;

  constructor(reason: CodeReviewActionRequiredReason) {
    super(getCodeReviewActionRequiredCopy(reason).description);
    this.name = 'CodeReviewActionRequiredDispatchError';
    this.reason = reason;
  }
}

class CodeReviewDisabledDispatchError extends Error {}

class CodeReviewWorkerRefusalPersistenceError extends Error {
  constructor(cause: unknown) {
    super('Failed to persist a confirmed Worker connection refusal', { cause });
  }
}

/**
 * The review's paying account cannot cover the worker's minimum admission
 * balance. Thrown before the worker call so no session is prepared.
 */
class CodeReviewInsufficientCreditsDispatchError extends Error {
  constructor() {
    super(CODE_REVIEW_BILLING_FAILURE_MESSAGE);
    this.name = 'CodeReviewInsufficientCreditsDispatchError';
  }
}

/**
 * The organization's Claude billing link needs a reconnect, and routing refuses
 * every request for the review model until an owner performs it. Thrown before
 * the worker call so no session is prepared.
 */
class CodeReviewReconnectRequiredDispatchError extends Error {
  constructor() {
    super(CODE_REVIEW_RECONNECT_FAILURE_MESSAGE);
    this.name = 'CodeReviewReconnectRequiredDispatchError';
  }
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Collect the models a review will actually run. A council review pins each
 * enabled specialist sub-agent to its own model (falling back to the review's
 * standard model), and every one of them can bill inference.
 */
function collectCouncilReviewModels(
  councilConfig: CodeReviewAgentConfig['council'] | undefined | null,
  reviewType: string,
  defaultModel: string,
  models: string[]
): void {
  if (reviewType !== 'council') return;
  if (!councilConfig || !isCouncilActive(councilConfig)) return;
  for (const specialist of enabledSpecialists(councilConfig)) {
    models.push(specialist.model_slug ?? defaultModel);
  }
}

/**
 * True when a worker call failed because nothing was listening at the worker
 * URL (TCP connection refused). undici wraps that as a `fetch failed`
 * TypeError whose cause carries the ECONNREFUSED code. Unlike a timeout, a
 * refusal is unambiguous: the request never reached the orchestrator, so no
 * Durable Object can have accepted the review.
 */
function isWorkerConnectionRefused(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    if (
      (current as Error & { code?: unknown }).code === 'ECONNREFUSED' ||
      current.message.includes('ECONNREFUSED')
    ) {
      return true;
    }
    current = (current as Error & { cause?: unknown }).cause;
  }
  return false;
}

/**
 * The class of a failed dispatch call. A timeout is ambiguous and can be
 * recovered; a connection refusal proves no request reached the Worker.
 */
type DispatchFailureKind = 'timeout' | 'connection_refused' | 'other';

/**
 * What the status probe found after a dispatch call failed. `queued` and
 * `terminal` mean the Worker has the review; `released` means the Worker has
 * no Durable Object state and the queued claim was released for another
 * attempt. `claim_changed` means the Worker has no state but the guarded
 * release matched no row, so this dispatch no longer holds the claim; the
 * release cannot tell why. `unrecovered` means the probe could not answer, so
 * the review keeps its queued claim for the stale-queued recovery run.
 */
type DispatchProbeOutcome = 'queued' | 'terminal' | 'released' | 'claim_changed' | 'unrecovered';

/** The Sentry operation of a database write that follows a successful probe. */
const PROBE_RECONCILE_OPERATION = 'dispatch-review-probe-reconcile';

function classifyDispatchFailure(error: unknown): DispatchFailureKind {
  if (isCodeReviewWorkerTimeout(error)) return 'timeout';
  if (isWorkerConnectionRefused(error)) return 'connection_refused';
  return 'other';
}

/**
 * One structured line per probed dispatch failure, so a timeout that the status
 * probe recovered is countable without a Sentry error.
 */
function logDispatchProbe(
  review: CloudAgentCodeReview,
  isManualReview: boolean,
  dispatchError: unknown,
  probeOutcome: DispatchProbeOutcome
): void {
  logExceptInTest(
    JSON.stringify({
      event: 'code_review.dispatch_ambiguous_failure',
      reviewId: review.id,
      platform: review.platform,
      manual: isManualReview,
      dispatchFailure: classifyDispatchFailure(dispatchError),
      probeOutcome,
    })
  );
}

function getActionRequiredReasonFromError(error: unknown): CodeReviewActionRequiredReason | null {
  if (error instanceof CodeReviewActionRequiredDispatchError) {
    return error.reason;
  }

  return classifyCodeReviewActionRequiredFailure(getErrorMessage(error));
}

/**
 * The countable outcome of a dispatch attempt that stopped before the worker
 * call. A refusal names the decision the source can prove, not customer
 * ownership; an error the source cannot classify stays `unknown` instead of
 * being inferred from its text or an HTTP status.
 */
function dispatchFailureOutcome(
  error: unknown,
  actionRequiredReason: CodeReviewActionRequiredReason | null
): CodeReviewDispatchOutcomeDetails {
  if (error instanceof CodeReviewInsufficientCreditsDispatchError) {
    return { outcome: 'refused', reason: CODE_REVIEW_DISPATCH_REASONS.InsufficientCredits };
  }

  if (error instanceof CodeReviewReconnectRequiredDispatchError) {
    return { outcome: 'refused', reason: CODE_REVIEW_DISPATCH_REASONS.ReconnectRequired };
  }

  if (error instanceof GitLabReviewCredentialRejectedError) {
    return { outcome: 'refused', reason: CODE_REVIEW_DISPATCH_REASONS.GitlabCredentialRejected };
  }

  if (error instanceof CodeReviewDisabledDispatchError) {
    return { outcome: 'refused', reason: CODE_REVIEW_DISPATCH_REASONS.ConfigurationDisabled };
  }

  if (actionRequiredReason) {
    return { outcome: 'refused', reason: actionRequiredReason };
  }

  return { outcome: 'failed', reason: CODE_REVIEW_DISPATCH_REASONS.Unknown };
}

/**
 * Record a confirmed dispatch outcome. The platform comes from the review.
 * Skip an invalid platform so corrupt data cannot fail the batch.
 */
function logDispatchOutcome(
  review: CloudAgentCodeReview,
  details: CodeReviewDispatchOutcomeDetails
): void {
  const platform = CodeReviewPlatformSchema.safeParse(review.platform);
  if (!platform.success) return;

  logCodeReviewDispatchOutcome({
    ...details,
    platform: platform.data,
    reviewId: review.id,
  });
}

function parseTerminalReason(reason?: string): CodeReviewTerminalReason | undefined {
  return CODE_REVIEW_TERMINAL_REASONS.find(candidate => candidate === reason);
}

function parseCodeReviewPlatform(platform: string): CodeReviewPlatform {
  return CodeReviewPlatformSchema.parse(platform);
}

async function finalizeActionRequiredGateCheck(
  review: CloudAgentCodeReview,
  reason: CodeReviewActionRequiredReason
): Promise<void> {
  if (!shouldPublishCodeReviewToProvider(review)) return;
  const platform = parseCodeReviewPlatform(review.platform);
  if (platform !== PLATFORM.GITHUB || !review.check_run_id || !review.platform_integration_id)
    return;

  const integration = await getIntegrationById(review.platform_integration_id);
  if (!integration?.platform_installation_id) return;

  const [repoOwner, repoName] = review.repo_full_name.split('/');
  const copy = getCodeReviewActionRequiredCopy(reason);
  await updateCheckRun(
    integration.platform_installation_id,
    repoOwner,
    repoName,
    review.check_run_id,
    {
      status: 'completed',
      conclusion: 'action_required',
      detailsUrl: `${APP_URL}/code-reviews/${review.id}`,
      output: {
        title: copy.checkTitle,
        summary: copy.checkSummary,
      },
    },
    integration.github_app_type ?? 'standard'
  );
}

async function getMaxConcurrentReviewsForOwner(
  tx: DrizzleTransaction,
  owner: Owner
): Promise<number> {
  if (owner.type === 'org') return MAX_CONCURRENT_CODE_REVIEWS_PER_ORG;

  const [user] = await tx
    .select({
      totalMicrodollarsAcquired: kilocode_users.total_microdollars_acquired,
      microdollarsUsed: kilocode_users.microdollars_used,
      // The stored balance still counts credits whose due expiration is unprocessed.
      hasCurrentBalance: sql<boolean>`COALESCE(${kilocode_users.next_credit_expiration_at} > now(), true)`,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, owner.id))
    .limit(1);

  if (!user) {
    logExceptInTest('[getMaxConcurrentReviewsForOwner] User owner not found', { owner });
    return MAX_CONCURRENT_CODE_REVIEWS_PER_DEFAULT_USER;
  }

  const balanceMicrodollars = user.totalMicrodollarsAcquired - user.microdollarsUsed;
  return user.hasCurrentBalance &&
    balanceMicrodollars > FUNDED_CODE_REVIEW_BALANCE_THRESHOLD_MICRODOLLARS
    ? MAX_CONCURRENT_CODE_REVIEWS_PER_FUNDED_USER
    : MAX_CONCURRENT_CODE_REVIEWS_PER_DEFAULT_USER;
}

function ownerReviewCondition(owner: Owner) {
  return owner.type === 'org'
    ? eq(cloud_agent_code_reviews.owned_by_organization_id, owner.id)
    : eq(cloud_agent_code_reviews.owned_by_user_id, owner.id);
}

async function reservePendingReviewsForDispatch(
  owner: Owner,
  options: TryDispatchPendingReviewsOptions = {}
): Promise<ReviewReservationBatch> {
  return await db.transaction(async tx => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`code-review-dispatch:${owner.type}:${owner.id}`}))`
    );

    const staleQueuedCutoff = staleQueuedCodeReviewCutoffSql();
    const staleRunningCutoff = staleRunningCodeReviewCutoffSql();
    const { pendingCreatedAtWindow } = options;
    const ownerCondition = ownerReviewCondition(owner);

    const activeCountResult = await tx
      .select({ count: count() })
      .from(cloud_agent_code_reviews)
      .where(
        and(ownerCondition, activeCodeReviewWorkCondition(staleQueuedCutoff, staleRunningCutoff))
      );

    const activeCount = Number(activeCountResult[0]?.count) || 0;
    const maxConcurrentReviews = await getMaxConcurrentReviewsForOwner(tx, owner);
    const availableSlots = maxConcurrentReviews - activeCount;

    logExceptInTest('[tryDispatchPendingReviews] Active count check', {
      owner,
      activeCount,
      maxConcurrentReviews,
      availableSlots,
    });

    if (availableSlots <= 0) {
      return { activeCount, reservations: [] };
    }

    // Lock the candidate rows so the status this snapshot records cannot be
    // changed by a concurrent claim release before the reservation update. The
    // release then waits, and its old-reservation condition no longer matches.
    const candidates = await tx
      .select()
      .from(cloud_agent_code_reviews)
      .where(
        and(
          ownerCondition,
          reconsiderableCodeReviewWorkCondition(staleQueuedCutoff, pendingCreatedAtWindow)
        )
      )
      .orderBy(
        sql`CASE WHEN ${cloud_agent_code_reviews.status} = 'pending' THEN 0 ELSE 1 END`,
        cloud_agent_code_reviews.created_at
      )
      .limit(availableSlots)
      .for('update');

    logExceptInTest('[tryDispatchPendingReviews] Found dispatchable reviews', {
      owner,
      dispatchableCount: candidates.length,
      availableSlots,
    });

    if (candidates.length === 0) {
      return { activeCount, reservations: [] };
    }

    const dispatchReservationId = crypto.randomUUID();
    const reservedReviews = await tx
      .update(cloud_agent_code_reviews)
      .set({
        status: 'queued',
        dispatch_reservation_id: dispatchReservationId,
      })
      .where(
        and(
          ownerCondition,
          inArray(
            cloud_agent_code_reviews.id,
            candidates.map(candidate => candidate.id)
          ),
          reconsiderableCodeReviewWorkCondition(staleQueuedCutoff, pendingCreatedAtWindow)
        )
      )
      .returning();

    const reservedReviewsById = new Map(reservedReviews.map(review => [review.id, review]));
    const reservations = candidates.flatMap(candidate => {
      const review = reservedReviewsById.get(candidate.id);
      return review
        ? [
            {
              review,
              dispatchReservationId,
              reservedFromPending: candidate.status === 'pending',
            },
          ]
        : [];
    });

    return { activeCount, reservations };
  });
}

/**
 * Try to dispatch pending reviews for an owner.
 * Checks available slots and dispatches up to available capacity.
 *
 * The default unbounded behavior is intended for direct dispatch paths
 * (webhook, status callbacks, manual retrigger). The cron drain passes
 * `pendingCreatedAtWindow` to restrict selection to its window. Any caller that
 * wakes a pending row older than the inline window runs the late-review head
 * check before dispatch; stale queued recovery still runs independently and
 * keeps its re-dispatch behavior.
 */
export async function tryDispatchPendingReviews(
  owner: Owner,
  options: TryDispatchPendingReviewsOptions = {}
): Promise<DispatchResult> {
  try {
    logExceptInTest('[tryDispatchPendingReviews] Starting dispatch check', { owner });

    const { activeCount, reservations } = await reservePendingReviewsForDispatch(owner, options);

    if (reservations.length === 0) {
      logExceptInTest('[tryDispatchPendingReviews] No reviews reserved', { owner, activeCount });
      return { dispatched: 0, notDispatched: 0, activeCount };
    }

    const dispatchableReservations = await dropStaleLateReservations(reservations, owner);

    const results = await Promise.allSettled(
      dispatchableReservations.map(reservation => dispatchReservedReview(reservation, owner))
    );

    let dispatched = 0;
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      const reservation = dispatchableReservations[i];
      if (result.status === 'fulfilled') {
        if (result.value) {
          dispatched++;
          logDispatchOutcome(reservation.review, { outcome: 'dispatched' });
        }
      } else {
        const persistenceFailure =
          result.reason instanceof CodeReviewWorkerRefusalPersistenceError ? result.reason : null;
        const error = persistenceFailure ? persistenceFailure.cause : result.reason;
        const errorMessage = getErrorMessage(error);

        // A failed server-secret read is transient: return the review to pending so a later
        // dispatch can retry once the secret is readable again, instead of failing it terminally.
        if (isSecretUnavailableError(error)) {
          logExceptInTest(
            '[tryDispatchPendingReviews] Releasing review after temporary secret read failure',
            { reviewId: reservation.review.id, owner }
          );
          try {
            const released = await releaseQueuedReviewClaim(
              reservation.review.id,
              reservation.dispatchReservationId
            );
            logExceptInTest(
              '[tryDispatchPendingReviews] Released review reservation after temporary secret read failure',
              { reviewId: reservation.review.id, released }
            );
          } catch (releaseError) {
            errorExceptInTest(
              '[tryDispatchPendingReviews] Failed to release secret-unavailable review reservation',
              { reviewId: reservation.review.id, releaseError }
            );
            captureException(releaseError, {
              tags: { operation: 'release-secret-unavailable-review-reservation' },
              extra: { reviewId: reservation.review.id, owner },
            });
          }
          continue;
        }

        // One classification per rejected attempt feeds both the countable
        // outcome and the existing action-required handling below.
        const actionRequiredReason = getActionRequiredReasonFromError(error);

        if (!persistenceFailure) {
          logDispatchOutcome(
            reservation.review,
            dispatchFailureOutcome(error, actionRequiredReason)
          );
        }

        if (error instanceof CodeReviewInsufficientCreditsDispatchError) {
          await failReviewForBillingRefusal(reservation.review, reservation.dispatchReservationId, {
            reason: 'insufficient-credits',
            message: CODE_REVIEW_BILLING_FAILURE_MESSAGE,
            finalize: finalizeCodeReviewBillingFailure,
          });
          continue;
        }

        if (error instanceof CodeReviewReconnectRequiredDispatchError) {
          await failReviewForBillingRefusal(reservation.review, reservation.dispatchReservationId, {
            reason: 'reconnect-required',
            message: CODE_REVIEW_RECONNECT_FAILURE_MESSAGE,
            finalize: finalizeCodeReviewReconnectFailure,
          });
          continue;
        }

        const actionRequiredStateAlreadyPresent =
          error instanceof CodeReviewActionRequiredDispatchError;
        const manualConfig = getManualCodeReviewConfig(reservation.review);
        const isManualReview = manualConfig !== null;

        if (actionRequiredReason) {
          if (!actionRequiredStateAlreadyPresent && !isManualReview) {
            logExceptInTest(
              '[tryDispatchPendingReviews] Disabling Code Reviewer after action-required failure',
              {
                reviewId: reservation.review.id,
                owner,
                reason: actionRequiredReason,
              }
            );

            try {
              await disableCodeReviewForActionRequiredFailure({
                owner,
                platform: parseCodeReviewPlatform(reservation.review.platform),
                reviewId: reservation.review.id,
                platformProjectId: reservation.review.platform_project_id,
                reason: actionRequiredReason,
                errorMessage,
              });
            } catch (disableError) {
              errorExceptInTest('[tryDispatchPendingReviews] Failed to disable Code Reviewer', {
                reviewId: reservation.review.id,
                owner,
                reason: actionRequiredReason,
                disableError,
              });
              captureException(disableError, {
                tags: { operation: 'disable-code-review-action-required' },
                extra: { reviewId: reservation.review.id, owner, reason: actionRequiredReason },
              });
            }
          }

          try {
            await failReservedQueuedReview(
              reservation.review.id,
              reservation.dispatchReservationId,
              `Dispatch failed: ${getCodeReviewActionRequiredCopy(actionRequiredReason).description}`,
              actionRequiredReason
            );
          } catch (updateError) {
            errorExceptInTest(
              '[tryDispatchPendingReviews] Failed to mark review as action-required',
              {
                reviewId: reservation.review.id,
                updateError,
              }
            );
            try {
              const released = await releaseQueuedReviewClaim(
                reservation.review.id,
                reservation.dispatchReservationId
              );
              logExceptInTest(
                '[tryDispatchPendingReviews] Released action-required review reservation',
                {
                  reviewId: reservation.review.id,
                  released,
                }
              );
            } catch (releaseError) {
              errorExceptInTest(
                '[tryDispatchPendingReviews] Failed to release action-required review reservation',
                {
                  reviewId: reservation.review.id,
                  releaseError,
                }
              );
              captureException(releaseError, {
                tags: { operation: 'release-action-required-review-reservation' },
                extra: { reviewId: reservation.review.id, owner },
              });
            }
            continue;
          }

          if (!isManualReview) {
            try {
              await finalizeActionRequiredGateCheck(reservation.review, actionRequiredReason);
            } catch (updateError) {
              errorExceptInTest(
                '[tryDispatchPendingReviews] Failed to finalize action-required check run',
                {
                  reviewId: reservation.review.id,
                  updateError,
                }
              );
            }
          }

          continue;
        }

        // A rejected GitLab credential is an expected customer-side state: prepare has
        // already logged it with its reason, and the failure stored below is the
        // user-visible outcome. It is not an unexpected error, so it stays out of Sentry.
        if (!(error instanceof GitLabReviewCredentialRejectedError)) {
          errorExceptInTest('[tryDispatchPendingReviews] Failed to dispatch review', {
            reviewId: reservation.review.id,
            error,
          });
          captureException(error, {
            tags: { operation: 'dispatch-pending-review' },
            extra: { reviewId: reservation.review.id, owner },
          });
        }

        try {
          await failReservedQueuedReview(
            reservation.review.id,
            reservation.dispatchReservationId,
            `Dispatch failed: ${errorMessage}`
          );
        } catch (updateError) {
          errorExceptInTest('[tryDispatchPendingReviews] Failed to mark review as failed', {
            reviewId: reservation.review.id,
            updateError,
          });
        }
      }
    }

    logExceptInTest('[tryDispatchPendingReviews] Dispatch complete', {
      owner,
      dispatched,
      total: dispatchableReservations.length,
    });

    return {
      dispatched,
      notDispatched: dispatchableReservations.length - dispatched,
      activeCount: activeCount + dispatched,
    };
  } catch (error) {
    errorExceptInTest('[tryDispatchPendingReviews] Error during dispatch', { owner, error });
    captureException(error, {
      tags: { operation: 'try-dispatch-pending-reviews' },
      extra: { owner },
    });
    return { dispatched: 0, notDispatched: 0, activeCount: 0 };
  }
}

/**
 * A review refusal decided before any worker call: the reason stored on the
 * review and the attempt, and the provider-side record of it.
 */
type DispatchBillingRefusal = {
  /** Names the refusal in logs and Sentry operation tags. */
  reason: 'insufficient-credits' | 'reconnect-required';
  /** Stored on the review and its attempt, and shown in the app. */
  message: string;
  /** Closes the provider gate with the copy that matches the reason. */
  finalize: (review: CloudAgentCodeReview) => Promise<void>;
};

/**
 * Terminalize a review refused on billing grounds before any worker call:
 * persist the refusal, settle the ledger, and close the provider gate the same
 * way the status callback does for a worker-side billing failure.
 */
async function failReviewForBillingRefusal(
  review: CloudAgentCodeReview,
  dispatchReservationId: string,
  refusal: DispatchBillingRefusal
): Promise<void> {
  let failed = false;
  try {
    failed = await failReservedQueuedReview(
      review.id,
      dispatchReservationId,
      refusal.message,
      'billing'
    );
  } catch (error) {
    errorExceptInTest(`[dispatchReview] Failed to mark review failed for ${refusal.reason}`, {
      reviewId: review.id,
      error,
    });
    captureException(error, {
      tags: { operation: `dispatch-review-${refusal.reason}` },
      extra: { reviewId: review.id },
    });
    try {
      await releaseQueuedReviewClaim(review.id, dispatchReservationId);
    } catch (releaseError) {
      errorExceptInTest('[dispatchReview] Failed to release review claim', {
        reviewId: review.id,
        releaseError,
      });
      captureException(releaseError, {
        tags: { operation: `release-${refusal.reason}-review-reservation` },
        extra: { reviewId: review.id },
      });
    }
    return;
  }

  if (!failed) {
    logExceptInTest('[dispatchReview] Review claim changed before the credit refusal landed', {
      reviewId: review.id,
    });
    return;
  }

  try {
    const attempt = await ensureCurrentCodeReviewAttemptFromReview(review);
    await updateCodeReviewAttemptForCallback({
      codeReviewId: review.id,
      attemptId: attempt.id,
      status: 'failed',
      errorMessage: refusal.message,
      terminalReason: 'billing',
      completedAt: new Date(),
    });
  } catch (error) {
    errorExceptInTest(`[dispatchReview] Failed to record ${refusal.reason} attempt`, {
      reviewId: review.id,
      error,
    });
    captureException(error, {
      tags: { operation: `dispatch-review-${refusal.reason}-attempt` },
      extra: { reviewId: review.id },
    });
  }

  try {
    await settleCodeReviewLedgerRow({
      reviewId: review.id,
      status: 'failed',
      terminalReason: 'billing',
      triggerSource: review.trigger_source ?? null,
    });
  } catch (error) {
    errorExceptInTest('[dispatchReview] Failed to settle code review ledger row', {
      reviewId: review.id,
      error,
    });
    captureException(error, {
      tags: { operation: `dispatch-review-${refusal.reason}-ledger` },
      extra: { reviewId: review.id },
    });
  }

  if (!shouldPublishCodeReviewToProvider(review)) return;
  await refusal.finalize(review);
}

async function dispatchReservedReview(reservation: ReservedReview, owner: Owner): Promise<boolean> {
  const { review, dispatchReservationId } = reservation;
  const platform = parseCodeReviewPlatform(review.platform);
  const manualConfig = getManualCodeReviewConfig(review);

  logExceptInTest('[dispatchReview] Dispatching review', {
    reviewId: review.id,
    owner,
    platform,
  });

  if (!(await reviewIsStillReserved(review.id, dispatchReservationId))) {
    logExceptInTest('[dispatchReview] Review reservation changed before preparation', {
      reviewId: review.id,
    });
    return false;
  }

  let agentConfig: Parameters<typeof prepareReviewPayload>[0]['agentConfig'];
  let reviewModel: string;
  const councilModels: string[] = [];

  if (manualConfig) {
    agentConfig = { config: manualConfig.agentConfig };
    reviewModel = manualConfig.agentConfig.model_slug || DEFAULT_CODE_REVIEW_MODEL;
    collectCouncilReviewModels(
      manualConfig.agentConfig.council,
      review.review_type,
      reviewModel,
      councilModels
    );
  } else {
    const persistedAgentConfig = await getAgentConfigForOwner(owner, 'code_review', platform);
    if (!persistedAgentConfig) {
      throw new Error(
        `Agent config not found for owner ${owner.type}:${owner.id} on platform ${platform}`
      );
    }

    const actionRequiredState = getCodeReviewActionRequiredState(persistedAgentConfig);
    if (actionRequiredState) {
      throw new CodeReviewActionRequiredDispatchError(actionRequiredState.reason);
    }

    if (!persistedAgentConfig.is_enabled) {
      throw new CodeReviewDisabledDispatchError(
        `Code Reviewer is disabled for owner ${owner.type}:${owner.id} on ${platform}`
      );
    }

    // Resolve the per-repository model override (if any) against the live config.
    // Manual reviews are intentionally excluded — they keep the model the user
    // picked in the manual dialog (handled by the `manualConfig` branch above).
    // Only rewrite the config when an override actually applies, so the no-override
    // path passes the live config through untouched.
    const persistedConfig = persistedAgentConfig.config as CodeReviewAgentConfig;
    const effectiveModel = resolveEffectiveModel(
      persistedConfig,
      review.repo_full_name,
      DEFAULT_CODE_REVIEW_MODEL
    );
    reviewModel = effectiveModel.modelSlug;
    collectCouncilReviewModels(
      persistedConfig.council,
      review.review_type,
      reviewModel,
      councilModels
    );
    if (effectiveModel.source === 'repository_override') {
      logExceptInTest('[dispatchReview] Applying per-repository model override', {
        reviewId: review.id,
        repo: review.repo_full_name,
        model: effectiveModel.modelSlug,
      });
      agentConfig = {
        ...persistedAgentConfig,
        config: {
          ...persistedConfig,
          model_slug: effectiveModel.modelSlug,
          thinking_effort: effectiveModel.thinkingEffort,
        },
      };
    } else {
      agentConfig = persistedAgentConfig;
    }
  }

  const billing = await resolveCodeReviewDispatchBilling({
    owner,
    models: [reviewModel, ...councilModels],
  });
  if (!billing.skipBalanceCheck && billing.reconnectRequired) {
    logExceptInTest('[dispatchReview] Review waits on a Claude billing reconnect', {
      reviewId: review.id,
      owner,
      models: [reviewModel, ...councilModels],
    });
    throw new CodeReviewReconnectRequiredDispatchError();
  }
  if (!billing.skipBalanceCheck && !billing.canAfford) {
    logExceptInTest('[dispatchReview] Review requires more credits than the payer has', {
      reviewId: review.id,
      owner,
      models: [reviewModel, ...councilModels],
      balanceMicrodollars: billing.balanceMicrodollars,
    });
    throw new CodeReviewInsufficientCreditsDispatchError();
  }

  const payload = await prepareReviewPayload({
    reviewId: review.id,
    owner,
    agentConfig,
    platform,
  });
  const analyticsPrompt =
    owner.type === 'org' &&
    !isLocalKiloManualCodeReview(manualConfig) &&
    platform !== PLATFORM.BITBUCKET
      ? appendCodeReviewAnalyticsPromptAppendix(payload.sessionInput.prompt)
      : null;
  const shouldEnrollAnalytics =
    owner.type === 'org' &&
    !isLocalKiloManualCodeReview(manualConfig) &&
    platform !== PLATFORM.BITBUCKET &&
    getReviewAnalyticsEnabledFromConfig(agentConfig.config) &&
    analyticsPrompt !== null;

  if (!(await reviewIsStillReserved(review.id, dispatchReservationId))) {
    logExceptInTest('[dispatchReview] Review reservation changed after preparation', {
      reviewId: review.id,
    });
    return false;
  }

  const attempt = await ensureCurrentCodeReviewAttemptFromReview(review, shouldEnrollAnalytics);
  if (payload.threadResolution) {
    try {
      await bindThreadResolutionToAttempt({
        codeReviewId: review.id,
        attemptId: attempt.id,
        binding: payload.threadResolution,
      });
    } catch (bindError) {
      // Resolution is optional. A binding write failure must not fail the review;
      // without the binding the completion callback simply resolves nothing.
      logExceptInTest('code_review_thread_resolution_binding_skipped', {
        reviewId: review.id,
        attemptId: attempt.id,
        platform,
        reason: 'persist_failed',
        error: bindError instanceof Error ? bindError.message : String(bindError),
      });
    }
  }
  const analyticsEnabledAtDispatch =
    owner.type === 'org' &&
    platform !== PLATFORM.BITBUCKET &&
    attempt.analytics_enabled_at_dispatch === true;

  let dispatchPayload = payload;
  if (analyticsEnabledAtDispatch) {
    if (analyticsPrompt === null) {
      throw new Error(
        `Analytics-enabled attempt ${attempt.id} cannot be dispatched without the analytics protocol`
      );
    }
    dispatchPayload = {
      ...payload,
      sessionInput: {
        ...payload.sessionInput,
        prompt: analyticsPrompt,
      },
    };
  }

  if (platform === PLATFORM.GITLAB && !isLocalKiloManualCodeReview(manualConfig)) {
    dispatchPayload = {
      ...dispatchPayload,
      sessionInput: {
        ...dispatchPayload.sessionInput,
        prompt: `${dispatchPayload.sessionInput.prompt}\n\nFor the GitLab summary note, put this exact HTML comment on the line immediately after \`${REVIEW_SUMMARY_MARKER}\`. Replace any previous \`kilo-review-write\` comment. Include it even when the visible summary did not change.\n\n${gitLabPublicationMarker(attempt.id)}`,
      },
    };
  }

  if (!(await reviewIsStillReserved(review.id, dispatchReservationId))) {
    if (!(await reviewIsStillQueued(review.id))) {
      const superseded = await reviewIsSuperseded(review.id);
      await updateCodeReviewAttemptForCallback({
        codeReviewId: review.id,
        attemptId: attempt.id,
        status: 'cancelled',
        errorMessage: superseded
          ? CODE_REVIEW_CANCELLATION_MESSAGES.supersededByNewPush
          : CODE_REVIEW_CANCELLATION_MESSAGES.cancelledBeforeDispatch,
        terminalReason: superseded ? 'superseded' : undefined,
        completedAt: new Date(),
      });
      logExceptInTest('[dispatchReview] Review was cancelled before worker dispatch', {
        reviewId: review.id,
        attemptId: attempt.id,
        superseded,
      });
    } else {
      logExceptInTest('[dispatchReview] Review reservation was reclaimed before worker dispatch', {
        reviewId: review.id,
        attemptId: attempt.id,
      });
    }
    return false;
  }

  try {
    // The worker never needs the resolution binding: only this service's
    // authenticated completion callback reads it and performs the write.
    const workerPayload = { ...dispatchPayload };
    delete workerPayload.threadResolution;
    await codeReviewWorkerClient.dispatchReview({
      ...workerPayload,
      attemptId: attempt.id,
      skipBalanceCheck: billing.skipBalanceCheck,
    });
  } catch (dispatchError) {
    errorExceptInTest('[dispatchReview] Worker dispatch failed', {
      reviewId: review.id,
      error: dispatchError,
    });
    // A timeout is ambiguous, not a failure: the Worker may have accepted the
    // review. The status probe below decides that, and reports the timeout to
    // Sentry only when the probe cannot recover it.
    if (!isCodeReviewWorkerTimeout(dispatchError)) {
      captureException(dispatchError, {
        tags: { operation: 'dispatch-review-worker-call' },
        extra: { reviewId: review.id, owner },
      });
    }
    return handleAmbiguousDispatchFailure(
      review,
      owner,
      attempt.id,
      dispatchReservationId,
      dispatchError
    );
  }

  try {
    await db
      .update(cloud_agent_code_reviews)
      .set({
        agent_version: 'v2',
        ...(typeof dispatchPayload.sessionInput.model === 'string'
          ? { model: dispatchPayload.sessionInput.model }
          : {}),
      })
      .where(eq(cloud_agent_code_reviews.id, review.id));
  } catch (error) {
    errorExceptInTest('[dispatchReview] Failed to persist agent version after dispatch', {
      reviewId: review.id,
      error,
    });
    captureException(error, {
      tags: { operation: 'dispatch-review-record-agent-version' },
      extra: { reviewId: review.id, owner },
    });
  }

  logExceptInTest('[dispatchReview] Review dispatched successfully', {
    reviewId: review.id,
    platform,
  });

  return true;
}

/**
 * One structured line when a successful status response cannot be reconciled
 * into the database, so a write failure is countable without being reported as
 * a dispatch timeout. The line keeps only classification fields: Drizzle query
 * errors carry the SQL and its bound values in their message, so the message is
 * never logged.
 */
function logDispatchReconcileFailure(
  review: CloudAgentCodeReview,
  dispatchError: unknown,
  workerStatus: ReviewStatusResponse | null,
  error: unknown
): void {
  logExceptInTest(
    JSON.stringify({
      event: 'code_review.dispatch_probe_reconcile_failed',
      reviewId: review.id,
      platform: review.platform,
      probeObservation: workerStatus === null ? 'no_state' : workerStatus.status,
      dispatchFailure: classifyDispatchFailure(dispatchError),
      errorName: error instanceof Error ? error.name : typeof error,
    })
  );
}

async function handleAmbiguousDispatchFailure(
  review: CloudAgentCodeReview,
  owner: Owner,
  attemptId: string,
  dispatchReservationId: string,
  dispatchError: unknown
): Promise<boolean> {
  const isManualReview = getManualCodeReviewConfig(review) !== null;

  let workerStatus: ReviewStatusResponse | null;
  try {
    workerStatus = await codeReviewWorkerClient.getReviewStatus(review.id, attemptId);
  } catch (statusError) {
    return handleWorkerStatusRequestFailure(
      review,
      owner,
      attemptId,
      dispatchReservationId,
      isManualReview,
      dispatchError,
      statusError
    );
  }

  try {
    return await reconcileProbedDispatch(
      review,
      owner,
      attemptId,
      dispatchReservationId,
      isManualReview,
      dispatchError,
      workerStatus
    );
  } catch (reconcileError) {
    // The Worker answered the probe, but a database write failed. The write's
    // helper captures the error once under `PROBE_RECONCILE_OPERATION`, so this
    // path only logs the result: a second capture would be deduplicated and
    // lose that operation tag. The review keeps its claim for stale-queued
    // recovery.
    logDispatchReconcileFailure(review, dispatchError, workerStatus, reconcileError);
    return false;
  }
}

/** The status request itself failed: report it with the dispatch error context. */
async function handleWorkerStatusRequestFailure(
  review: CloudAgentCodeReview,
  owner: Owner,
  attemptId: string,
  dispatchReservationId: string,
  isManualReview: boolean,
  dispatchError: unknown,
  statusError: unknown
): Promise<boolean> {
  if (
    isManualReview &&
    isWorkerConnectionRefused(dispatchError) &&
    isWorkerConnectionRefused(statusError)
  ) {
    // The worker refused the dispatch and then refused the status probe, so
    // it never accepted this review. A manual review is started by a user
    // who is watching the detail screen; leaving it `queued` there would
    // strand them on "Queued" with the transcript sheet stuck on "Waiting
    // for the review transcript" and no way out. Surface a retryable
    // failure instead. Webhook reviews keep the stale-queued cron recovery.
    logDispatchOutcome(review, {
      outcome: 'failed',
      reason: CODE_REVIEW_DISPATCH_REASONS.ConnectionRefused,
    });
    const errorMessage =
      'Dispatch failed: could not reach the code review service. ' +
      'It may be offline — retry the review once it is running.';
    try {
      await updateCodeReviewAttemptForCallback({
        codeReviewId: review.id,
        attemptId,
        status: 'failed',
        errorMessage,
        terminalReason: 'upstream_error',
        completedAt: new Date(),
      });
      await failReservedQueuedReview(
        review.id,
        dispatchReservationId,
        errorMessage,
        'upstream_error'
      );
    } catch (error) {
      // The batch handler still handles the write error. The dispatch outcome is already logged.
      throw new CodeReviewWorkerRefusalPersistenceError(error);
    }
    errorExceptInTest(
      '[dispatchReview] Worker refused dispatch and status probe, failing manual review',
      {
        reviewId: review.id,
        attemptId,
        error: dispatchError,
      }
    );
    logDispatchProbe(review, isManualReview, dispatchError, 'unrecovered');
    return false;
  }

  errorExceptInTest('[dispatchReview] Worker status probe failed, leaving review queued', {
    reviewId: review.id,
    error: statusError,
  });
  logDispatchProbe(review, isManualReview, dispatchError, 'unrecovered');
  if (isCodeReviewWorkerTimeout(dispatchError)) {
    // The dispatch call timed out and the probe could not say whether the
    // Worker took the review, so this timeout is not recovered: report it,
    // with the probe failure as context.
    captureException(dispatchError, {
      tags: { operation: 'dispatch-review-worker-call' },
      extra: {
        reviewId: review.id,
        owner,
        probeOutcome: 'unrecovered',
        statusProbeError: getErrorMessage(statusError),
      },
    });
  } else {
    captureException(statusError, {
      tags: { operation: 'dispatch-review-worker-status-probe' },
      extra: { reviewId: review.id, owner },
    });
  }
  return false;
}

/** Apply a status response the Worker returned after the dispatch call failed. */
async function reconcileProbedDispatch(
  review: CloudAgentCodeReview,
  owner: Owner,
  attemptId: string,
  dispatchReservationId: string,
  isManualReview: boolean,
  dispatchError: unknown,
  workerStatus: ReviewStatusResponse | null
): Promise<boolean> {
  if (!workerStatus) {
    const released = await releaseQueuedReviewClaim(
      review.id,
      dispatchReservationId,
      PROBE_RECONCILE_OPERATION
    );
    logExceptInTest('[dispatchReview] Worker has no DO state after dispatch failure', {
      reviewId: review.id,
      released,
    });
    logDispatchProbe(
      review,
      isManualReview,
      dispatchError,
      released ? 'released' : 'claim_changed'
    );
    return false;
  }

  if (workerStatus.status === 'queued' || workerStatus.status === 'running') {
    logExceptInTest('[dispatchReview] Worker accepted review despite dispatch failure', {
      reviewId: review.id,
      status: workerStatus.status,
    });
    logDispatchProbe(review, isManualReview, dispatchError, 'queued');
    return true;
  }

  const completedAt = workerStatus.completedAt ? new Date(workerStatus.completedAt) : undefined;
  const workerTerminalReason = parseTerminalReason(workerStatus.terminalReason);
  const classifiedReason = classifyCodeReviewActionRequiredFailure(workerStatus.errorMessage);
  const terminalReason = workerTerminalReason ?? classifiedReason ?? undefined;
  const actionRequiredReason = isCodeReviewActionRequiredReason(workerTerminalReason)
    ? workerTerminalReason
    : classifiedReason;

  if (actionRequiredReason && !isManualReview) {
    try {
      await disableCodeReviewForActionRequiredFailure({
        owner,
        platform: parseCodeReviewPlatform(review.platform),
        reviewId: review.id,
        platformProjectId: review.platform_project_id,
        reason: actionRequiredReason,
        errorMessage: workerStatus.errorMessage ?? actionRequiredReason,
      });
      await finalizeActionRequiredGateCheck(review, actionRequiredReason);
    } catch (disableError) {
      errorExceptInTest('[dispatchReview] Failed to disable Code Reviewer', {
        reviewId: review.id,
        reason: actionRequiredReason,
        disableError,
      });
      captureException(disableError, {
        tags: { operation: 'dispatch-review-action-required-disable' },
        extra: { reviewId: review.id, owner, reason: actionRequiredReason },
      });
    }
  }

  await updateCodeReviewAttemptForCallback(
    {
      codeReviewId: review.id,
      attemptId,
      status: workerStatus.status,
      sessionId: workerStatus.sessionId,
      cliSessionId: workerStatus.cliSessionId,
      errorMessage: workerStatus.errorMessage,
      terminalReason,
      completedAt,
    },
    PROBE_RECONCILE_OPERATION
  );
  const parentUpdated = await updateCodeReviewStatusIfNonTerminal(
    review.id,
    workerStatus.status,
    {
      sessionId: workerStatus.sessionId,
      cliSessionId: workerStatus.cliSessionId,
      errorMessage: workerStatus.errorMessage,
      terminalReason,
      completedAt,
    },
    dispatchReservationId,
    PROBE_RECONCILE_OPERATION
  );

  logExceptInTest('[dispatchReview] Worker returned terminal status for fresh dispatch', {
    reviewId: review.id,
    attemptId,
    status: workerStatus.status,
    parentUpdated,
  });
  logDispatchProbe(review, isManualReview, dispatchError, 'terminal');
  return true;
}
