import Link from 'next/link';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  ensureOrganizationAccess,
  assertSignedOrganizationScope,
} from '@kilocode/web-shared/routers/organizations/utils';
import { KiloCardLayout } from '@/components/KiloCardLayout';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { getCodeReviewForFixSession } from '@/lib/code-reviews/db/code-reviews';
import { getIntegrationForFixSession } from '@/lib/integrations/db/platform-integrations';
import {
  FIX_REVIEW_APPROVED_COMMENT_FIELD,
  computeFixReviewCommentDigest,
  selectFixReviewCommentsForReview,
  type FixReviewComment,
} from '@/lib/code-reviews/fix-review/select-comments';
import {
  REVIEW_FIX_CONFIRM_RATE_LIMIT,
  REVIEW_FIX_CONFIRM_RATE_WINDOW_SECONDS,
} from '@/lib/code-reviews/core/constants';
import { isSessionStartRateLimited } from '@/lib/code-reviews/core/session-start-rate-limit';
import {
  REVIEW_FIX_SESSION_ERROR_CODES as FIX_SESSION_ERROR,
  getReviewFixConfirmationPath,
  getReviewFixErrorRedirectPath,
  getReviewFixSessionPath,
} from '@/lib/code-reviews/fix-session-links';

/**
 * Confirmation step for "fix these issues" links in review comments. Opening the
 * link lands here; the fix session starts only when the signed-in reader submits
 * this page's form. Automated review comments are shown for explicit per-comment
 * approval and are never selected without a matching approval digest.
 */
export default async function ConfirmFixSessionPage({
  params,
  searchParams,
}: {
  params: Promise<{ reviewId: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const { reviewId } = await params;
  const { error } = await searchParams;

  if (!z.uuid().safeParse(reviewId).success) {
    redirect(getReviewFixErrorRedirectPath(FIX_SESSION_ERROR.invalidReviewId));
  }

  await getUserFromAuthOrRedirect(
    `/users/sign_in?callbackPath=${encodeURIComponent(getReviewFixConfirmationPath(reviewId))}`
  );

  let ctx: Awaited<ReturnType<typeof createTRPCContext>>;
  try {
    ctx = await createTRPCContext();
  } catch {
    redirect(getReviewFixErrorRedirectPath(FIX_SESSION_ERROR.fixSessionFailed));
  }

  let review: Awaited<ReturnType<typeof getCodeReviewForFixSession>>;
  try {
    review = await getCodeReviewForFixSession(reviewId);
  } catch (lookupError) {
    if (lookupError instanceof TRPCError) {
      if (lookupError.code === 'NOT_FOUND') {
        redirect(getReviewFixErrorRedirectPath(FIX_SESSION_ERROR.reviewNotFound));
      }
      if (lookupError.code === 'UNAUTHORIZED' || lookupError.code === 'FORBIDDEN') {
        redirect(getReviewFixErrorRedirectPath(FIX_SESSION_ERROR.accessDenied));
      }
    }
    redirect(getReviewFixErrorRedirectPath(FIX_SESSION_ERROR.fixSessionFailed));
  }

  if (!review) {
    redirect(getReviewFixErrorRedirectPath(FIX_SESSION_ERROR.reviewNotFound));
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
  } catch (accessError) {
    if (accessError instanceof TRPCError) {
      if (accessError.code === 'UNAUTHORIZED' || accessError.code === 'FORBIDDEN') {
        redirect(getReviewFixErrorRedirectPath(FIX_SESSION_ERROR.accessDenied));
      }
      if (accessError.code === 'NOT_FOUND') {
        redirect(getReviewFixErrorRedirectPath(FIX_SESSION_ERROR.reviewNotFound));
      }
    }
    redirect(getReviewFixErrorRedirectPath(FIX_SESSION_ERROR.fixSessionFailed));
  }

  if (review.platform !== 'github') {
    redirect(getReviewFixErrorRedirectPath(FIX_SESSION_ERROR.unsupportedPlatform));
  }

  let integration: Awaited<ReturnType<typeof getIntegrationForFixSession>> | null;
  try {
    integration = review.platform_integration_id
      ? await getIntegrationForFixSession(review.platform_integration_id)
      : null;
  } catch {
    redirect(getReviewFixErrorRedirectPath(FIX_SESSION_ERROR.fixSessionFailed));
  }

  if (
    integration &&
    (integration.platform !== review.platform ||
      integration.owned_by_user_id !== review.owned_by_user_id ||
      integration.owned_by_organization_id !== review.owned_by_organization_id)
  ) {
    redirect(getReviewFixErrorRedirectPath(FIX_SESSION_ERROR.fixSessionFailed));
  }

  const commentsRateLimited = await isSessionStartRateLimited({
    keyPrefix: 'review-fix-confirm',
    ownerScope: review.owned_by_organization_id ?? 'personal',
    userId: ctx.user.id,
    limit: REVIEW_FIX_CONFIRM_RATE_LIMIT,
    windowSeconds: REVIEW_FIX_CONFIRM_RATE_WINDOW_SECONDS,
  });

  let pendingApprovalComments: FixReviewComment[] = [];
  if (!commentsRateLimited) {
    try {
      const selection = await selectFixReviewCommentsForReview({
        repositoryFullName: review.repo_full_name,
        pullNumber: review.pr_number,
        prAuthor: review.pr_author,
        initiatorKiloUserId: ctx.user.id,
        integration,
        pendingApprovalOnly: true,
      });
      pendingApprovalComments = selection.pendingApprovalComments;
    } catch {
      redirect(getReviewFixErrorRedirectPath(FIX_SESSION_ERROR.fixSessionFailed));
    }
  }

  return (
    <KiloCardLayout title="Start a fix session">
      <p className="text-muted-foreground text-sm">
        Kilo starts a cloud agent session that applies this review&apos;s comments to the pull
        request, commits each fix, and pushes the commits to the branch. The session uses Kilo
        credits: the organization&apos;s balance for organization reviews, otherwise yours.
      </p>
      {error === FIX_SESSION_ERROR.rateLimited ? (
        <Alert variant="destructive">
          <AlertDescription>
            You have started several fix sessions in the last hour. Try again later.
          </AlertDescription>
        </Alert>
      ) : null}
      {error === FIX_SESSION_ERROR.invalidOrigin ? (
        <Alert variant="destructive">
          <AlertDescription>
            Kilo could not confirm this request came from here. Reload the page and try again.
          </AlertDescription>
        </Alert>
      ) : null}
      {error === FIX_SESSION_ERROR.approvalRequired ? (
        <Alert variant="destructive">
          <AlertDescription>
            Select at least one automated review comment to approve before starting a fix session.
          </AlertDescription>
        </Alert>
      ) : null}
      {commentsRateLimited ? (
        <Alert variant="destructive">
          <AlertDescription>
            Too many review comment loads in the last hour. Try again later.
          </AlertDescription>
        </Alert>
      ) : null}
      <form
        method="post"
        action={getReviewFixSessionPath(reviewId)}
        className="flex flex-col gap-3"
      >
        {pendingApprovalComments.length > 0 ? (
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium">Automated review comments awaiting approval</p>
            <p className="text-muted-foreground text-sm">
              Automated review comments are not included unless you explicitly select them below.
            </p>
            <ul className="flex flex-col gap-3">
              {pendingApprovalComments.map(comment => (
                <li key={comment.id} className="rounded-md border p-3">
                  <label className="flex cursor-pointer items-start gap-2">
                    <input
                      type="checkbox"
                      name={FIX_REVIEW_APPROVED_COMMENT_FIELD}
                      value={`${comment.id}:${computeFixReviewCommentDigest(comment)}`}
                      defaultChecked={false}
                      className="mt-1"
                    />
                    <span className="flex flex-col gap-1">
                      <span className="text-sm font-medium">
                        {comment.authorLogin} — {comment.path}
                        {comment.line === null ? '' : `:${comment.line}`}
                      </span>
                      <span className="text-sm whitespace-pre-wrap">{comment.body}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <Button type="submit">Start fix session</Button>
        <Button asChild variant="ghost">
          <Link href="/code-reviews">Cancel</Link>
        </Button>
      </form>
    </KiloCardLayout>
  );
}
