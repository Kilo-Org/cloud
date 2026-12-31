/**
 * Starts the cloud agent session that fixes a code review's comments.
 *
 * Opening the posted link renders the confirmation page (`./confirm`), and the
 * session is prepared only from a same-origin submission of that page's form.
 *
 * The prompt is derived server side from the review row and the review comments
 * it selects, so this endpoint cannot be used to inject arbitrary prompt text
 * into a cloud agent session.
 */

import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { buildFixReviewPrompt } from '@/lib/code-reviews/prompts/fix-review-prompt';
import {
  REVIEW_FIX_SESSION_ERROR_CODES as FIX_SESSION_ERROR,
  getReviewFixConfirmationErrorPath,
  getReviewFixConfirmationPath,
  getReviewFixErrorRedirectPath,
  type ReviewFixSessionErrorCode,
} from '@/lib/code-reviews/fix-session-links';
import {
  DEFAULT_CODE_REVIEW_MODE,
  REVIEW_FIX_SESSION_RATE_LIMIT,
  REVIEW_FIX_SESSION_RATE_WINDOW_SECONDS,
} from '@/lib/code-reviews/core/constants';
import { isSessionStartRateLimited } from '@/lib/code-reviews/core/session-start-rate-limit';
import { launchOwnerScopedSession } from '@/lib/code-reviews/core/session-launch';
import {
  FIX_REVIEW_MAX_COMMENTS,
  filterApprovedFixReviewComments,
  parseApprovedFixReviewCommentTokens,
  selectFixReviewCommentsForReview,
} from '@/lib/code-reviews/fix-review/select-comments';
import { resolveBotModelSlug } from '@/lib/bot/model';
import { getIntegrationForFixSession } from '@/lib/integrations/db/platform-integrations';
import { getGitHubPullRequestCheckoutRef } from '@/lib/integrations/platforms/github/webhook-handlers/pull-request-checkout-ref';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';
import { getCodeReviewForFixSession } from '@/lib/code-reviews/db/code-reviews';
import {
  ensureOrganizationAccess,
  assertSignedOrganizationScope,
} from '@kilocode/web-shared/routers/organizations/utils';
import { createCallerFactory, createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

const createCaller = createCallerFactory(rootRouter);

const RATE_LIMIT_KEY_PREFIX = 'review-fix-session';

type RouteContext = {
  params: Promise<{ reviewId: string }>;
};

/**
 * Redirect to a path on whatever origin the browser is actually using: the dev
 * server binds 0.0.0.0, so an absolute Location built from `request.url` would
 * drop the session cookie and bounce to sign-in.
 */
function relativeRedirect(pathWithQuery: string, status: 302 | 303 = 302) {
  return new NextResponse(null, {
    status,
    headers: { Location: pathWithQuery, 'Cache-Control': 'no-store' },
  });
}

function redirectToError(error: ReviewFixSessionErrorCode) {
  return relativeRedirect(getReviewFixErrorRedirectPath(error));
}

function isFormContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase();
  return mediaType === 'application/x-www-form-urlencoded' || mediaType === 'multipart/form-data';
}

async function readApprovedCommentTokens(request: NextRequest): Promise<ReadonlySet<string>> {
  if (!isFormContentType(request.headers.get('content-type'))) return new Set<string>();
  try {
    const form = await request.formData();
    const values: string[] = [];
    for (const value of form.getAll('approvedComment').slice(0, FIX_REVIEW_MAX_COMMENTS)) {
      if (typeof value === 'string') values.push(value);
    }
    return parseApprovedFixReviewCommentTokens(values);
  } catch {
    return new Set<string>();
  }
}

export async function GET(_request: NextRequest, context: RouteContext) {
  const { reviewId } = await context.params;

  if (!z.uuid().safeParse(reviewId).success) {
    return redirectToError(FIX_SESSION_ERROR.invalidReviewId);
  }

  return relativeRedirect(getReviewFixConfirmationPath(reviewId));
}

export async function POST(request: NextRequest, context: RouteContext) {
  const { reviewId } = await context.params;

  if (!z.uuid().safeParse(reviewId).success) {
    return redirectToError(FIX_SESSION_ERROR.invalidReviewId);
  }

  if (!isSameOriginSubmission(request)) {
    return relativeRedirect(
      getReviewFixConfirmationErrorPath(reviewId, FIX_SESSION_ERROR.invalidOrigin),
      303
    );
  }

  let ctx: Awaited<ReturnType<typeof createTRPCContext>>;

  try {
    ctx = await createTRPCContext();
  } catch (error) {
    if (error instanceof TRPCError) {
      if (error.code === 'UNAUTHORIZED') {
        const params = new URLSearchParams({
          callbackPath: getReviewFixConfirmationPath(reviewId),
        });
        return relativeRedirect(`/users/sign_in?${params.toString()}`);
      }
    }
    return redirectToError(FIX_SESSION_ERROR.fixSessionFailed);
  }

  let review: Awaited<ReturnType<typeof getCodeReviewForFixSession>>;

  try {
    review = await getCodeReviewForFixSession(reviewId);
  } catch (error) {
    if (error instanceof TRPCError) {
      if (error.code === 'NOT_FOUND') {
        return redirectToError(FIX_SESSION_ERROR.reviewNotFound);
      }
      if (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN') {
        return redirectToError(FIX_SESSION_ERROR.accessDenied);
      }
    }
    return redirectToError(FIX_SESSION_ERROR.fixSessionFailed);
  }

  if (!review) {
    return redirectToError(FIX_SESSION_ERROR.reviewNotFound);
  }

  try {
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
  } catch (error) {
    if (error instanceof TRPCError) {
      if (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN') {
        return redirectToError(FIX_SESSION_ERROR.accessDenied);
      }
      if (error.code === 'NOT_FOUND') {
        return redirectToError(FIX_SESSION_ERROR.reviewNotFound);
      }
    }
    return redirectToError(FIX_SESSION_ERROR.fixSessionFailed);
  }

  const caller = createCaller(ctx);

  if (review.platform !== 'github') {
    return redirectToError(FIX_SESSION_ERROR.unsupportedPlatform);
  }

  try {
    const organizationId = review.owned_by_organization_id;
    const integration = review.platform_integration_id
      ? await getIntegrationForFixSession(review.platform_integration_id)
      : null;

    if (
      integration &&
      (integration.platform !== review.platform ||
        integration.owned_by_user_id !== review.owned_by_user_id ||
        integration.owned_by_organization_id !== review.owned_by_organization_id)
    ) {
      return redirectToError(FIX_SESSION_ERROR.fixSessionFailed);
    }

    // Abuse cap — AFTER the review read above proved access, so an arbitrary org
    // id cannot touch that org's counter. Enforced regardless of model/credits
    // since free-model sessions otherwise skip balance backpressure.
    const rateLimited = await isSessionStartRateLimited({
      keyPrefix: RATE_LIMIT_KEY_PREFIX,
      ownerScope: organizationId ?? 'personal',
      userId: ctx.user.id,
      limit: REVIEW_FIX_SESSION_RATE_LIMIT,
      windowSeconds: REVIEW_FIX_SESSION_RATE_WINDOW_SECONDS,
    });
    if (rateLimited) {
      return relativeRedirect(
        getReviewFixConfirmationErrorPath(reviewId, FIX_SESSION_ERROR.rateLimited),
        303
      );
    }

    const approvedCommentTokens = await readApprovedCommentTokens(request);
    const selection = await selectFixReviewCommentsForReview({
      repositoryFullName: review.repo_full_name,
      pullNumber: review.pr_number,
      prAuthor: review.pr_author,
      initiatorKiloUserId: ctx.user.id,
      integration,
      approvedCommentTokens,
    });
    const comments = filterApprovedFixReviewComments(selection.comments, approvedCommentTokens);
    const droppedByFilter = selection.comments.length - comments.length;
    const unapprovedBotCount = selection.unapprovedBotCount + droppedByFilter;
    if (unapprovedBotCount > 0 && comments.length === 0) {
      return relativeRedirect(
        getReviewFixConfirmationErrorPath(reviewId, FIX_SESSION_ERROR.approvalRequired),
        303
      );
    }

    const trimmedHeadRef = review.head_ref.trim();
    const sessionInput = {
      ...(integration ? { githubIntegrationId: integration.id } : {}),
      upstreamBranch: getGitHubPullRequestCheckoutRef(review.pr_number),
      githubRepo: review.repo_full_name,
      prompt: buildFixReviewPrompt({
        prUrl: review.pr_url,
        repositoryFullName: review.repo_full_name,
        pullNumber: review.pr_number,
        headRef: trimmedHeadRef,
        headSha: review.head_sha,
        comments,
        omittedCommentCount: selection.omittedCount + droppedByFilter,
        nonce: randomUUID(),
      }),
      mode: DEFAULT_CODE_REVIEW_MODE,
      model: resolveBotModelSlug(integration),
      autoInitiate: true,
      autoCommit: false,
    };
    const chatHref = await launchOwnerScopedSession({ caller, sessionInput, organizationId });

    return relativeRedirect(chatHref, 303);
  } catch {
    return redirectToError(FIX_SESSION_ERROR.fixSessionFailed);
  }
}
