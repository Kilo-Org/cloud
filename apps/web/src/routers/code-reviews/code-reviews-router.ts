/**
 * Code Reviews tRPC Router
 *
 * API endpoints for managing cloud agent code reviews.
 * Supports both organization and personal user code reviews.
 */

import {
  isInFlightReviewStatus,
  isRetriggerableReviewStatus,
  isTerminalReviewStatus,
} from '@kilocode/app-shared/code-review';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { createTRPCRouter, baseProcedure } from '@kilocode/web-shared/lib/trpc/init';
import {
  organizationMemberProcedure,
  ensureOrganizationAccess,
  assertSignedOrganizationScope,
} from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import { captureException } from '@sentry/nextjs';
import {
  successResult,
  failureResult,
  type SuccessResult,
} from '@kilocode/web-shared/lib/maybe-result';
import * as z from 'zod';
import {
  listCodeReviews,
  countCodeReviews,
  getCodeReviewById,
  getCodeReviewCouncilResult,
  cancelCodeReview,
  listCodeReviewAttempts,
  getCodeReviewAttemptForReview,
  getLatestCodeReviewAttempt,
  getSessionUsageFromBilling,
} from '@/lib/code-reviews/db/code-reviews';
import { getIntegrationById } from '@/lib/integrations/db/platform-integrations';
import { readCodeReviewContainerCost } from '@/lib/code-reviews/compute-billing';
import { updateCheckRun } from '@/lib/integrations/platforms/github/adapter';
import { setCommitStatus } from '@/lib/integrations/platforms/gitlab/adapter';
import { resolveGitLabCommitStatusRef } from '@/lib/integrations/platforms/gitlab/commit-status-ref';
import {
  getValidGitLabProjectAccessToken,
  getValidGitLabToken,
} from '@/lib/integrations/gitlab-service';
import type { GitLabCredentialActor } from '@/lib/integrations/platforms/gitlab/credential-broker-client';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { ensureGitLabReviewInstance } from '@/lib/code-reviews/platform/gitlab-access';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { CodeReviewPlatformSchema } from '@/lib/code-reviews/core/schemas';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  ListCodeReviewsInputSchema,
  ListCodeReviewsForUserInputSchema,
  GetCodeReviewInputSchema,
  CancelCodeReviewInputSchema,
  RetriggerCodeReviewInputSchema,
  type Owner,
} from '@/lib/code-reviews/core';
import { DEFAULT_LIST_LIMIT, DEFAULT_LIST_OFFSET } from '@/lib/code-reviews/core/constants';
import { selectedModelFromReviewSources } from '@/lib/code-reviews/core/model-selection';
import type { CodeReviewAgentConfig } from '@kilocode/db/schema-types';
import { codeReviewWorkerClient } from '@/lib/code-reviews/client/code-review-worker-client';
import { getBotUserId } from '@/lib/bot-users/bot-user-service';
import { getAgentConfigForOwner } from '@/lib/agent-config/db/agent-configs';
import type { CloudAgentCodeReview, CloudAgentCodeReviewAttempt } from '@kilocode/db/schema';
import { cliSessions, cli_sessions_v2 } from '@kilocode/db/schema';
import { isNewSession } from '@/lib/cloud-agent/session-type';
import { readSessionTranscriptForDisplay } from '@/lib/session-transcript';
import { describeTranscriptFailure } from '@/lib/transcript-read-failure';
import { getBlobContent } from '@/lib/r2/cli-sessions';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, isNull } from 'drizzle-orm';
import {
  v2SnapshotToLogEntries,
  v1BlobToLogEntries,
  type SessionLogEntry,
} from '@/lib/code-reviews/session-log';
import { applySessionLogCursor } from '@/lib/code-reviews/session-log-cursor';
import {
  getCachedSessionTranscript,
  invalidateSessionTranscriptCache,
} from '@/lib/code-reviews/session-transcript-cache';
import { codeReviewAnalyticsRouter } from './code-review-analytics-router';
import {
  getManualCodeReviewConfigForDetail,
  isLocalKiloCodeReview,
  shouldPublishCodeReviewToProvider,
} from '@/lib/code-reviews/manual-config';
import { settleCodeReviewLedgerRow } from '@/lib/code-reviews/code-review-ledger';
import {
  retryFailedCodeReview,
  type CodeReviewRetryRefusalReason,
} from '@/lib/code-reviews/retry-review';
import { withControlPlaneReadBudget } from '@/lib/control-plane-read-budget';

/**
 * Retryable copy for a code review list that did not settle inside the mobile
 * procedure budget.
 */
const CODE_REVIEWS_UNAVAILABLE_MESSAGE = 'Your code reviews took too long to load. Try again.';

type SessionMessagesPayload = {
  entries: SessionLogEntry[];
  nextCursor?: string;
  incremental?: boolean;
  fromIndex?: number;
};

function sessionMessagesResult(
  entries: SessionLogEntry[],
  cursor?: string
): SuccessResult<SessionMessagesPayload> {
  if (!cursor && entries.length === 0) {
    return successResult({ entries: [] });
  }
  const page = applySessionLogCursor(entries, cursor);
  return successResult({
    entries: page.entries,
    nextCursor: page.nextCursor,
    ...(cursor === undefined ? {} : { incremental: page.incremental, fromIndex: page.fromIndex }),
  });
}

type ReviewStreamInfoPayload = {
  cloudAgentSessionId: string | null;
  organizationId: string | undefined;
  status: string;
  agentVersion: string;
};

function buildReviewStreamInfo(
  review: CloudAgentCodeReview,
  attempt: CloudAgentCodeReviewAttempt | null
): ReviewStreamInfoPayload {
  return {
    cloudAgentSessionId: attempt ? (attempt.session_id ?? null) : review.session_id,
    organizationId: review.owned_by_organization_id ?? undefined,
    status: attempt?.status ?? review.status,
    agentVersion: review.agent_version ?? 'v1',
  };
}

function resolveDefaultCodeReviewAttempt(
  attempts: readonly CloudAgentCodeReviewAttempt[]
): CloudAgentCodeReviewAttempt | null {
  const latestAttempt = attempts.at(-1);
  if (!latestAttempt) return null;
  if (isInFlightReviewStatus(latestAttempt.status)) return latestAttempt;
  const latestCompletedAttempt = [...attempts]
    .reverse()
    .find(attempt => attempt.status === 'completed');
  return latestCompletedAttempt ?? latestAttempt;
}

function invalidateCodeReviewTranscriptCache(review: CloudAgentCodeReview): void {
  invalidateSessionTranscriptCache({
    reviewId: review.id,
    sessionIds: [review.session_id, review.cli_session_id],
  });
}

/**
 * The answer a person gets when the reviewer configuration refuses a retry.
 * The sequence owns the decision, so the message is chosen from its reason.
 */
function retryRefusalMessage(reason: CodeReviewRetryRefusalReason): string {
  switch (reason) {
    case 'local_development_only':
      return 'Local Code Reviewer jobs can only be retried in local development.';
    case 'action_required':
      return 'Code Reviewer is disabled because configuration needs attention. Fix settings, enable Code Reviewer again, then retry this review.';
    case 'gitlab_instance_unavailable':
      return 'This review cannot be retried because its original GitLab instance is unknown or no longer connected.';
    case 'reviewer_disabled':
      return 'Enable Code Reviewer before retrying this review.';
    case 'superseded':
      return 'A newer commit replaced this review, and the newer review covers this pull request.';
  }
}

/**
 * Finalizes the PR gate check as cancelled for a review that never left pending.
 * Without this, cancelling a pending review leaves a stale queued/pending gate
 * that permanently blocks protected branches.
 */
async function cancelPRGateCheck(review: CloudAgentCodeReview, actor: GitLabCredentialActor) {
  const platform = CodeReviewPlatformSchema.parse(review.platform);
  if (!shouldPublishCodeReviewToProvider(review)) return;
  if (platform === PLATFORM.BITBUCKET || !review.platform_integration_id) return;

  const integration = await getIntegrationById(review.platform_integration_id);
  if (!integration) return;

  const detailsUrl = `${APP_URL}/code-reviews/${review.id}`;

  if (platform === PLATFORM.GITHUB && integration.platform_installation_id) {
    if (!review.check_run_id) return;

    const appType = integration.github_app_type ?? 'standard';
    const [repoOwner, repoName] = review.repo_full_name.split('/');
    await updateCheckRun(
      integration.platform_installation_id,
      repoOwner,
      repoName,
      review.check_run_id,
      {
        status: 'completed',
        conclusion: 'cancelled',
        detailsUrl,
        output: { title: 'Kilo Code Review cancelled', summary: 'Review was cancelled.' },
      },
      appType
    );
    logExceptInTest(
      `[cancel] Finalized check run for ${review.repo_full_name}#${review.pr_number}`
    );
  } else if (platform === PLATFORM.GITLAB) {
    const instanceUrl = await ensureGitLabReviewInstance(integration, review);
    if (!instanceUrl) return;
    const accessToken = review.platform_project_id
      ? await getValidGitLabProjectAccessToken(integration, review.platform_project_id, actor)
      : await getValidGitLabToken(integration, actor);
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
      'canceled',
      { targetUrl: detailsUrl, description: 'Kilo Code Review cancelled', ref },
      instanceUrl
    );
    logExceptInTest(
      `[cancel] Set commit status 'canceled' on ${review.repo_full_name}!${review.pr_number}`
    );
  }
}

/**
 * Cancels a review locally, then settles its ledger row and finalizes its PR
 * gate check — but only when the guarded cancel actually changed a row.
 *
 * A review that reached a terminal state between the caller's status read and
 * this write is left untouched, and then there is nothing to settle: the row's
 * own terminal transition already settled the ledger. Reporting `false` keeps
 * the caller from answering with a success it did not achieve.
 */
async function cancelReviewLocally(
  review: CloudAgentCodeReview,
  credentialActor: GitLabCredentialActor
): Promise<boolean> {
  const cancelled = await cancelCodeReview(review.id);
  if (!cancelled) return false;

  await settleCodeReviewLedgerRow({
    reviewId: review.id,
    status: 'cancelled',
    terminalReason: 'user_cancelled',
    triggerSource: review.trigger_source,
  });

  try {
    await cancelPRGateCheck(review, credentialActor);
  } catch (gateError) {
    logExceptInTest('[cancel] Failed to finalize PR gate check:', gateError);
  }

  return true;
}

export const codeReviewRouter = createTRPCRouter({
  analytics: codeReviewAnalyticsRouter,

  /**
   * List code reviews for an organization
   * Requires organization membership
   */
  listForOrganization: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .input(ListCodeReviewsInputSchema.omit({ organizationId: true }))
    .query(async ({ input, ctx }) => {
      try {
        // organizationId comes from organizationMemberProcedure's input
        // TypeScript doesn't know about it due to .omit(), but it exists at runtime
        const fullInput = input as typeof input & { organizationId: string };

        const owner: Owner = {
          type: 'org',
          id: fullInput.organizationId,
          userId: ctx.user.id,
        };

        const limit = fullInput.limit ?? DEFAULT_LIST_LIMIT;
        const offset = fullInput.offset ?? DEFAULT_LIST_OFFSET;
        const keyset = fullInput.cursor !== undefined;
        const includeTotal = fullInput.includeTotal ?? !keyset;
        const fetchLimit = includeTotal && !keyset ? limit : limit + 1;

        const [fetchedReviews, total] = await withControlPlaneReadBudget({
          clock: ctx,
          message: CODE_REVIEWS_UNAVAILABLE_MESSAGE,
          read: () =>
            Promise.all([
              listCodeReviews({
                owner,
                limit: fetchLimit,
                offset,
                cursor: fullInput.cursor,
                status: fullInput.status,
                repoFullName: fullInput.repoFullName,
                platform: fullInput.platform,
              }),
              includeTotal
                ? countCodeReviews({
                    owner,
                    status: fullInput.status,
                    repoFullName: fullInput.repoFullName,
                    platform: fullInput.platform,
                  })
                : Promise.resolve(undefined),
            ]),
        });
        const reviews = includeTotal && !keyset ? fetchedReviews : fetchedReviews.slice(0, limit);
        const hasMore =
          includeTotal && !keyset
            ? offset + reviews.length < (total ?? 0)
            : fetchedReviews.length > limit;
        const lastReview = reviews.at(-1);
        const nextCursor =
          hasMore && lastReview
            ? { createdAt: lastReview.created_at, id: lastReview.id }
            : undefined;

        // Role-gated DTO: raw ledger/transaction identifiers are admin+ only.
        // Per-field decision:
        // - session_id: internal cloud agent session id -> null for non-admin.
        // - cli_session_id: internal CLI session id used to look up the billing
        //   ledger (getSessionUsageFromBilling) -> null for non-admin.
        // - dispatch_reservation_id: internal dispatch reservation id -> null
        //   for non-admin.
        // - check_run_id: internal GitHub Check Run ID -> null for non-admin.
        // total_cost_musd (display cost) is retained: the mobile review detail
        // screen renders it (review-detail-screen.tsx).
        const callerRole = await ensureOrganizationAccess(ctx, fullInput.organizationId);
        const canSeeRawIds = callerRole === 'owner' || callerRole === 'admin';
        const visibleReviews = canSeeRawIds
          ? reviews
          : reviews.map(review => ({
              ...review,
              session_id: null,
              cli_session_id: null,
              dispatch_reservation_id: null,
              check_run_id: null,
            }));

        const response: {
          reviews: typeof visibleReviews;
          total?: number;
          hasMore: boolean;
          nextCursor?: { createdAt: string; id: string };
        } = {
          reviews: visibleReviews,
          ...(includeTotal ? { total: total ?? 0 } : {}),
          hasMore,
          ...(nextCursor ? { nextCursor } : {}),
        };

        return successResult(response);
      } catch (error) {
        if (error instanceof TRPCError && error.code === 'SERVICE_UNAVAILABLE') throw error;
        return failureResult(
          error instanceof Error ? error.message : 'Failed to list code reviews'
        );
      }
    }),

  /**
   * List code reviews for the current user (personal)
   */
  listForUser: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .input(ListCodeReviewsForUserInputSchema)
    .query(async ({ input, ctx }) => {
      assertSignedOrganizationScope(ctx, undefined);

      const owner: Owner = {
        type: 'user',
        id: ctx.user.id,
        userId: ctx.user.id,
      };

      const limit = input.limit ?? DEFAULT_LIST_LIMIT;
      const offset = input.offset ?? DEFAULT_LIST_OFFSET;
      const keyset = input.cursor !== undefined;
      const includeTotal = input.includeTotal ?? !keyset;
      const fetchLimit = includeTotal && !keyset ? limit : limit + 1;

      try {
        // Both reads are unbounded lists/counts over one owner, so a slow
        // database would hold the whole procedure open until its budget fired.
        const [fetchedReviews, total] = await withControlPlaneReadBudget({
          clock: ctx,
          message: CODE_REVIEWS_UNAVAILABLE_MESSAGE,
          read: () =>
            Promise.all([
              listCodeReviews({
                owner,
                limit: fetchLimit,
                offset,
                cursor: input.cursor,
                status: input.status,
                repoFullName: input.repoFullName,
                platform: input.platform,
              }),
              includeTotal
                ? countCodeReviews({
                    owner,
                    status: input.status,
                    repoFullName: input.repoFullName,
                    platform: input.platform,
                  })
                : Promise.resolve(undefined),
            ]),
        });
        const reviews = includeTotal && !keyset ? fetchedReviews : fetchedReviews.slice(0, limit);
        const hasMore =
          includeTotal && !keyset
            ? offset + reviews.length < (total ?? 0)
            : fetchedReviews.length > limit;
        const lastReview = reviews.at(-1);
        const nextCursor =
          hasMore && lastReview
            ? { createdAt: lastReview.created_at, id: lastReview.id }
            : undefined;

        const response: {
          reviews: typeof reviews;
          total?: number;
          hasMore: boolean;
          nextCursor?: { createdAt: string; id: string };
        } = {
          reviews,
          ...(includeTotal ? { total: total ?? 0 } : {}),
          hasMore,
          ...(nextCursor ? { nextCursor } : {}),
        };

        return successResult(response);
      } catch (error) {
        if (error instanceof TRPCError && error.code === 'SERVICE_UNAVAILABLE') throw error;
        return failureResult(
          error instanceof Error ? error.message : 'Failed to list code reviews'
        );
      }
    }),

  /**
   * Get a specific code review by ID
   * Verifies user ownership
   */
  get: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .input(GetCodeReviewInputSchema)
    .query(async ({ input, ctx }) => {
      try {
        const review = await getCodeReviewById(input.reviewId);

        if (!review) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Code review not found',
          });
        }

        // Authorization check based on owner type
        let canSeeRawIds = true;
        if (review.owned_by_organization_id) {
          // Organization review: verify user is org member
          const callerRole = await ensureOrganizationAccess(ctx, review.owned_by_organization_id);
          canSeeRawIds = callerRole === 'owner' || callerRole === 'admin';
        } else if (review.owned_by_user_id) {
          // Personal review: verify user owns it
          assertSignedOrganizationScope(ctx, undefined);
          if (review.owned_by_user_id !== ctx.user.id) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'You do not have access to this code review',
            });
          }
        } else {
          // Should not happen, but handle edge case
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Invalid review ownership data',
          });
        }

        const cliSessionId = review.cli_session_id;
        const isTerminal = isTerminalReviewStatus(review.status);
        const shouldLoadBillingUsage = isTerminal && cliSessionId !== null;
        // `council_result` is written only once, at terminal completion (no streaming), so
        // there's nothing to load while a council review is in flight — skip the query on the
        // 5s in-flight polls. `getCodeReviewById` omits the heavy JSONB, so the detail screen
        // (the one consumer) loads it explicitly here, in parallel with attempts/billing.
        const shouldLoadCouncilResult = review.review_type === 'council' && isTerminal;
        const attemptsPromise = listCodeReviewAttempts(input.reviewId);
        const [attempts, billingUsage, council_result, containerCostMusd] = await Promise.all([
          attemptsPromise,
          shouldLoadBillingUsage
            ? getSessionUsageFromBilling(
                cliSessionId,
                review.created_at,
                review.completed_at ?? undefined
              )
            : Promise.resolve(null),
          shouldLoadCouncilResult
            ? getCodeReviewCouncilResult(input.reviewId)
            : Promise.resolve(null),
          attemptsPromise.then(attempts =>
            readCodeReviewContainerCost(
              db,
              review.owned_by_organization_id
                ? { type: 'org', id: review.owned_by_organization_id }
                : { type: 'user', id: ctx.user.id },
              [
                ...new Set(
                  [review.session_id, ...attempts.map(attempt => attempt.session_id)].filter(
                    (id): id is string => id !== null
                  )
                ),
              ],
              review.created_at
            ).catch(error => {
              captureException(error, {
                tags: { operation: 'readCodeReviewContainerCost' },
                extra: { reviewId: input.reviewId },
              });
              return null;
            })
          ),
        ]);
        const tokenUsage = billingUsage
          ? {
              input: billingUsage.tokensIn,
              output: billingUsage.tokensOut,
              cached: billingUsage.cachedTokens,
            }
          : {
              input: review.total_tokens_in ?? 0,
              output: review.total_tokens_out ?? 0,
              cached: 0,
            };

        let selectedModel = review.model ?? (isTerminal ? (billingUsage?.model ?? null) : null);
        if (!selectedModel && !isTerminal) {
          selectedModel = selectedModelFromReviewSources({
            persistedModel: null,
            repoFullName: review.repo_full_name,
            // Detail-read tolerance: a legacy row whose stored manual_config
            // fails the strict schema must not fail the whole load; read it as
            // "no manual config" and fall through to the owner agent config.
            config: getManualCodeReviewConfigForDetail(review)?.agentConfig ?? null,
          });
          if (!selectedModel) {
            const owner = review.owned_by_organization_id
              ? { type: 'org' as const, id: review.owned_by_organization_id }
              : review.owned_by_user_id
                ? { type: 'user' as const, id: review.owned_by_user_id }
                : null;
            if (owner) {
              const agentConfig = await getAgentConfigForOwner(
                owner,
                'code_review',
                review.platform
              );
              selectedModel = selectedModelFromReviewSources({
                persistedModel: null,
                repoFullName: review.repo_full_name,
                config: (agentConfig?.config as CodeReviewAgentConfig | undefined) ?? null,
              });
            }
          }
        }

        // Role-gated DTO: raw ledger/transaction identifiers are admin+ only,
        // matching listForOrganization. Non-owner/non-admin org members get nulls.
        const visibleReview = canSeeRawIds
          ? review
          : {
              ...review,
              session_id: null,
              cli_session_id: null,
              dispatch_reservation_id: null,
              check_run_id: null,
            };
        const visibleAttempts = canSeeRawIds
          ? attempts
          : attempts.map(attempt => ({
              ...attempt,
              session_id: null,
              cli_session_id: null,
              execution_id: null,
            }));

        // Stream metadata for the default attempt is derived from the raw rows
        // already loaded and authorized above, before identifier redaction, so
        // the detail prefetch does not need a second authorized lookup.
        const defaultAttempt = resolveDefaultCodeReviewAttempt(attempts);
        return successResult({
          review: {
            ...visibleReview,
            rawIdsRedacted: !canSeeRawIds,
            council_result,
            model: selectedModel ?? review.model,
          },
          attempts: visibleAttempts,
          tokenUsage,
          sessionCostMusd: billingUsage?.totalCostMusd ?? null,
          containerCostMusd,
          streamInfo: successResult(buildReviewStreamInfo(review, defaultAttempt)),
        });
      } catch (error) {
        if (error instanceof TRPCError) {
          throw error;
        }
        // A non-TRPC failure here resolves to the client as a generic, retryable
        // `success: false`. Without this line the real cause is invisible in
        // production: the resolved failure never reaches Sentry and the request
        // logs show only a 200/207. reviewId identifies the row; the line
        // carries no user data.
        logExceptInTest('[codeReviews.get] Failed to load review', {
          reviewId: input.reviewId,
          error: error instanceof Error ? error.message : String(error),
        });
        return failureResult(error instanceof Error ? error.message : 'Failed to get code review');
      }
    }),

  /**
   * Cancel a code review
   * For running/queued reviews: calls the worker to stop execution and interrupt the cloud agent session
   * For pending reviews: just updates DB status (not dispatched to worker yet)
   */
  cancel: baseProcedure.input(CancelCodeReviewInputSchema).mutation(async ({ input, ctx }) => {
    try {
      const review = await getCodeReviewById(input.reviewId);

      if (!review) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Code review not found',
        });
      }

      // Authorization check based on owner type
      if (review.owned_by_organization_id) {
        // Organization review: verify user is org member
        await ensureOrganizationAccess(ctx, review.owned_by_organization_id);
      } else if (review.owned_by_user_id) {
        // Personal review: verify user owns it
        assertSignedOrganizationScope(ctx, undefined);
        if (review.owned_by_user_id !== ctx.user.id) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'You do not have access to this code review',
          });
        }
      } else {
        // Should not happen, but handle edge case
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Invalid review ownership data',
        });
      }

      const credentialActor: GitLabCredentialActor = {
        userId: ctx.user.id,
        ...(review.owned_by_organization_id
          ? { organizationId: review.owned_by_organization_id }
          : {}),
      };

      // Don't allow cancelling already terminal reviews
      if (isTerminalReviewStatus(review.status)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Cannot cancel a review that is already ${review.status}`,
        });
      }

      // For running or queued reviews, call the worker to trigger full interrupt chain
      // This will: stop stream processing, update DB, and interrupt cloud agent session (kill processes)
      if (['running', 'queued'].includes(review.status)) {
        try {
          const latestAttempt = await getLatestCodeReviewAttempt(input.reviewId);
          const cancelResult = await codeReviewWorkerClient.cancelReview(
            input.reviewId,
            'Cancelled by user',
            latestAttempt?.id,
            'user_cancelled'
          );
          if (!cancelResult.success && review.status === 'queued' && !review.session_id) {
            logExceptInTest(
              '[cancel] Worker cancel returned false, cancelling queued review locally',
              {
                reviewId: input.reviewId,
                status: review.status,
              }
            );
            if (!(await cancelReviewLocally(review, credentialActor))) {
              return failureResult('Code review is no longer running');
            }
            invalidateCodeReviewTranscriptCache(review);
            return successResult({ message: 'Code review cancelled successfully' });
          }
          if (!cancelResult.success) {
            return failureResult('Worker could not cancel code review');
          }
          // Worker updates DB status and interrupts cloud agent session when cancellation succeeds.
          invalidateCodeReviewTranscriptCache(review);
          return successResult({ message: 'Code review cancelled successfully' });
        } catch (workerError) {
          if (review.status === 'queued' && !review.session_id) {
            console.error('Worker cancel failed, updating DB directly:', workerError);
            if (!(await cancelReviewLocally(review, credentialActor))) {
              return failureResult('Code review is no longer running');
            }
            invalidateCodeReviewTranscriptCache(review);
            return successResult({ message: 'Code review cancelled (worker unreachable)' });
          }
          console.error('Worker cancel failed:', workerError);
          return failureResult('Worker could not cancel code review');
        }
      }

      // For pending reviews (not yet dispatched to worker), update DB and finalize gate
      if (!(await cancelReviewLocally(review, credentialActor))) {
        return failureResult('Code review is no longer running');
      }

      invalidateCodeReviewTranscriptCache(review);
      return successResult({ message: 'Code review cancelled successfully' });
    } catch (error) {
      if (error instanceof TRPCError) {
        throw error;
      }
      return failureResult(error instanceof Error ? error.message : 'Failed to cancel code review');
    }
  }),

  /**
   * Retrigger a failed, cancelled, or interrupted code review
   * Resets status to 'pending' and dispatches for processing
   */
  retrigger: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsWrite })
    .input(RetriggerCodeReviewInputSchema)
    .mutation(async ({ input, ctx }) => {
      try {
        const review = await getCodeReviewById(input.reviewId);

        if (!review) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Code review not found',
          });
        }

        // Authorization check based on owner type
        if (review.owned_by_organization_id) {
          // Organization review: verify user is org member
          await ensureOrganizationAccess(ctx, review.owned_by_organization_id);
        } else if (review.owned_by_user_id) {
          // Personal review: verify user owns it
          assertSignedOrganizationScope(ctx, undefined);
          if (review.owned_by_user_id !== ctx.user.id) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'You do not have access to this code review',
            });
          }
        } else {
          // Should not happen, but handle edge case
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Invalid review ownership data',
          });
        }

        // Allow retriggering failed, cancelled, and interrupted reviews
        if (!isRetriggerableReviewStatus(review.status)) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `Cannot retrigger a review that is ${review.status}. Only failed, cancelled, or interrupted reviews can be retriggered.`,
          });
        }

        // Build owner object for dispatch.
        // For org reviews, use the bot user ID so retrigger dispatch matches webhook-created reviews.
        let owner: Owner;
        if (review.owned_by_organization_id) {
          const botUserId = await getBotUserId(review.owned_by_organization_id, 'code-review');
          owner = {
            type: 'org',
            id: review.owned_by_organization_id,
            userId: botUserId ?? ctx.user.id,
          };
        } else {
          owner = { type: 'user', id: review.owned_by_user_id as string, userId: ctx.user.id };
        }

        const retry = await retryFailedCodeReview({
          review,
          owner,
          retryReason: 'manual_retrigger',
        });

        if (retry.outcome === 'refused') {
          throw new TRPCError({ code: 'BAD_REQUEST', message: retryRefusalMessage(retry.reason) });
        }

        if (retry.outcome === 'already_in_flight') {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'This code review is already being retried.',
          });
        }

        if (retry.outcome === 'active_review') {
          // A manual refusal resolves as a conflict, which production tRPC does
          // not log. Emit a stable event so the refusal is countable in Axiom;
          // it carries no review, user or organization identifiers.
          logExceptInTest(
            JSON.stringify({
              event: 'code_review.retrigger_active_review',
              platform: review.platform,
            })
          );
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'A code review is already in progress for this pull request.',
          });
        }

        if (retry.outcome === 'still_failed') {
          return failureResult(retry.errorMessage ?? 'The code review retry did not start');
        }

        invalidateCodeReviewTranscriptCache(review);
        return successResult({ message: 'Code review retriggered successfully' });
      } catch (error) {
        if (error instanceof TRPCError) {
          throw error;
        }
        return failureResult(
          error instanceof Error ? error.message : 'Failed to retrigger code review'
        );
      }
    }),

  /**
   * Get stream info for a code review (for WebSocket streaming via cloud-agent-next)
   * Returns the cloudAgentSessionId and organizationId so the frontend can
   * get a stream ticket and connect to cloud-agent-next's WebSocket.
   *
   * Verifies user has access to the review:
   * - For org reviews: user must be org member
   * - For personal reviews: user must be the owner
   */
  getReviewStreamInfo: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .input(
      z.object({
        reviewId: z.string().uuid(),
        attemptId: z.string().uuid().optional(),
      })
    )
    .query(async ({ input, ctx }) => {
      try {
        const review = await getCodeReviewById(input.reviewId);

        if (!review) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Code review not found',
          });
        }

        // Authorization check based on owner type
        if (review.owned_by_organization_id) {
          await ensureOrganizationAccess(ctx, review.owned_by_organization_id);
        } else if (review.owned_by_user_id) {
          assertSignedOrganizationScope(ctx, undefined);
          if (review.owned_by_user_id !== ctx.user.id) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'You do not have access to this code review',
            });
          }
        } else {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Invalid review ownership data',
          });
        }

        const attempt = input.attemptId
          ? await getCodeReviewAttemptForReview(input.reviewId, input.attemptId)
          : null;
        if (input.attemptId && !attempt) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Code review attempt not found',
          });
        }

        return successResult(buildReviewStreamInfo(review, attempt));
      } catch (error) {
        if (error instanceof TRPCError) {
          throw error;
        }
        return failureResult(
          error instanceof Error ? error.message : 'Failed to get review stream info'
        );
      }
    }),

  getSessionMessages: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .input(
      z.object({
        reviewId: z.string().uuid(),
        attemptId: z.string().uuid().optional(),
        cursor: z.string().max(128).optional(),
        includeStreamInfo: z.boolean().optional(),
      })
    )
    .query(async ({ input, ctx }) => {
      let streamInfo: ReviewStreamInfoPayload | undefined;
      try {
        const review = await getCodeReviewById(input.reviewId);

        if (!review) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Code review not found',
          });
        }

        // Authorization check based on owner type
        if (review.owned_by_organization_id) {
          await ensureOrganizationAccess(ctx, review.owned_by_organization_id);
        } else if (review.owned_by_user_id) {
          assertSignedOrganizationScope(ctx, undefined);
          if (review.owned_by_user_id !== ctx.user.id) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'You do not have access to this code review',
            });
          }
        } else {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Invalid review ownership data',
          });
        }

        const attempt = input.attemptId
          ? await getCodeReviewAttemptForReview(input.reviewId, input.attemptId)
          : null;
        if (input.attemptId && !attempt) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Code review attempt not found',
          });
        }

        const currentStreamInfo = buildReviewStreamInfo(review, attempt);
        streamInfo = currentStreamInfo;
        const withStreamInfo = <T extends { success: boolean }>(result: T) =>
          input.includeStreamInfo ? { ...result, streamInfo: currentStreamInfo } : result;

        const source = attempt ?? review;
        const cliSessionId = source.cli_session_id;
        const cloudAgentSessionId = source.session_id;
        if (!cliSessionId && !cloudAgentSessionId) {
          return withStreamInfo(successResult({ entries: [] }));
        }

        const transcriptStatus = attempt?.status ?? review.status;
        const includeFullAssistantText = isLocalKiloCodeReview(review);
        const isV2Transcript = cliSessionId
          ? isNewSession(cliSessionId)
          : review.agent_version === 'v2';
        const sessionIdentity = cloudAgentSessionId ?? cliSessionId;
        if (!sessionIdentity) {
          return withStreamInfo(successResult({ entries: [] }));
        }

        const ownerScope = review.owned_by_organization_id
          ? `organization:${review.owned_by_organization_id}`
          : `personal:${ctx.user.id}`;
        const entries = await getCachedSessionTranscript(
          {
            reviewId: review.id,
            ownerScope,
            sessionId: sessionIdentity,
            status: transcriptStatus,
            variant: `${isV2Transcript ? 'v2' : 'v1'}:${
              includeFullAssistantText ? 'full' : 'summary'
            }`,
          },
          async () => {
            if (isV2Transcript) {
              const [session, duplicateSession] = await db
                .select({
                  sessionId: cli_sessions_v2.session_id,
                  userId: cli_sessions_v2.kilo_user_id,
                  organizationId: cli_sessions_v2.organization_id,
                  version: cli_sessions_v2.version,
                  cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
                })
                .from(cli_sessions_v2)
                .where(
                  and(
                    cloudAgentSessionId
                      ? eq(cli_sessions_v2.cloud_agent_session_id, cloudAgentSessionId)
                      : undefined,
                    cliSessionId ? eq(cli_sessions_v2.session_id, cliSessionId) : undefined,
                    review.owned_by_organization_id
                      ? eq(cli_sessions_v2.organization_id, review.owned_by_organization_id)
                      : and(
                          eq(cli_sessions_v2.kilo_user_id, ctx.user.id),
                          isNull(cli_sessions_v2.organization_id)
                        )
                  )
                )
                .limit(2);

              if (!session || duplicateSession) {
                return [];
              }

              const read = await readSessionTranscriptForDisplay(session);
              if (
                read.messages.length === 0 &&
                read.incompleteMessageCount === 0 &&
                read.failures.length > 0
              ) {
                logExceptInTest(
                  JSON.stringify({
                    event: 'code_review_session_log_read',
                    outcome: 'failed',
                    sources: read.failures.map(failure => failure.source),
                  })
                );
                throw new Error(
                  `Failed to load the session transcript: ${describeTranscriptFailure(
                    read.failures[0]?.error
                  )}`
                );
              }
              if (
                read.messages.length === 0 &&
                read.incompleteMessageCount > 0 &&
                read.failures.length > 0
              ) {
                logExceptInTest(
                  JSON.stringify({
                    event: 'code_review_session_log_read',
                    outcome: 'incomplete',
                    failedSources: read.failures.map(failure => failure.source),
                  })
                );
              }
              if (read.source === 'cloud-agent' || read.source === 'ingest-history') {
                logExceptInTest(
                  JSON.stringify({
                    event: 'code_review_session_log_read',
                    outcome: 'fallback',
                    source: read.source,
                    ...(read.failures.length > 0
                      ? { failedSources: read.failures.map(failure => failure.source) }
                      : {}),
                  })
                );
              }

              return v2SnapshotToLogEntries(
                {
                  messages: read.messages,
                  incompleteMessageCount: read.incompleteMessageCount,
                },
                { includeFullAssistantText }
              );
            }

            if (!cliSessionId) {
              return [];
            }

            // V1 sessions (UUID): fetch from R2 blob storage
            const [session] = await db
              .select({ ui_messages_blob_url: cliSessions.ui_messages_blob_url })
              .from(cliSessions)
              .where(eq(cliSessions.session_id, cliSessionId))
              .limit(1);

            if (!session?.ui_messages_blob_url) {
              return [];
            }

            const blobContent = await getBlobContent(session.ui_messages_blob_url);
            return v1BlobToLogEntries(blobContent, { includeFullAssistantText });
          },
          {
            // Never retain failed reads (they reject) or empty terminal reads so
            // a late ingest can still be observed on the next request.
            shouldCache: loaded => loaded.length > 0 || !isTerminalReviewStatus(transcriptStatus),
          }
        );
        return withStreamInfo(sessionMessagesResult(entries, input.cursor));
      } catch (error) {
        if (error instanceof TRPCError) {
          throw error;
        }
        const failure = failureResult(
          error instanceof Error ? error.message : 'Failed to get session messages'
        );
        return streamInfo && input.includeStreamInfo ? { ...failure, streamInfo } : failure;
      }
    }),
});
