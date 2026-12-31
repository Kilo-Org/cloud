import Link from 'next/link';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import {
  ensureOrganizationAccess,
  assertSignedOrganizationScope,
} from '@kilocode/web-shared/routers/organizations/utils';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { KiloCardLayout } from '@/components/KiloCardLayout';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  REVIEW_FIX_SESSION_ERROR_CODES as FIX_SESSION_ERROR,
  getReviewFixConfirmationPath,
  getReviewFixErrorRedirectPath,
  getReviewFixSessionPath,
  type ReviewFixSessionErrorCode,
} from '@/lib/code-reviews/fix-session-links';
import {
  computeFixReviewCommentApprovalToken,
  isKiloBotReviewComment,
  selectFixReviewCommentsForReview,
  type FixReviewComment,
} from '@/lib/code-reviews/fix-review/select-comments';
import { getCodeReviewForFixSession } from '@/lib/code-reviews/db/code-reviews';
import { getIntegrationForFixSession } from '@/lib/integrations/db/platform-integrations';
import {
  REVIEW_FIX_SESSION_RATE_LIMIT,
  REVIEW_FIX_SESSION_RATE_WINDOW_SECONDS,
} from '@/lib/code-reviews/core/constants';
import { isSessionStartRateLimited } from '@/lib/code-reviews/core/session-start-rate-limit';

const CONFIRMATION_RATE_LIMIT_KEY_PREFIX = 'review-fix-confirmation';

type ConfirmationSetup =
  | {
      ok: true;
      status: 'ready';
      comments: FixReviewComment[];
      unapprovedBotComments: FixReviewComment[];
    }
  | { ok: true; status: 'rate_limited' | 'comments_unavailable' }
  | { ok: false; failure: ReviewFixSessionErrorCode };

async function loadConfirmationComments(reviewId: string): Promise<ConfirmationSetup> {
  const ctxOutcome = await createTRPCContext().then(
    ctx => ({ ok: true as const, ctx }),
    (error: unknown) => ({ ok: false as const, error })
  );
  if (!ctxOutcome.ok) {
    if (ctxOutcome.error instanceof TRPCError && ctxOutcome.error.code === 'UNAUTHORIZED') {
      return { ok: false, failure: FIX_SESSION_ERROR.accessDenied };
    }
    return { ok: false, failure: FIX_SESSION_ERROR.fixSessionFailed };
  }
  const ctx = ctxOutcome.ctx;

  const reviewOutcome = await getCodeReviewForFixSession(reviewId).then(
    review => ({ ok: true as const, review }),
    (error: unknown) => ({ ok: false as const, error })
  );
  if (!reviewOutcome.ok) {
    if (reviewOutcome.error instanceof TRPCError) {
      if (reviewOutcome.error.code === 'NOT_FOUND') {
        return { ok: false, failure: FIX_SESSION_ERROR.reviewNotFound };
      }
      if (reviewOutcome.error.code === 'UNAUTHORIZED' || reviewOutcome.error.code === 'FORBIDDEN') {
        return { ok: false, failure: FIX_SESSION_ERROR.accessDenied };
      }
    }
    return { ok: false, failure: FIX_SESSION_ERROR.fixSessionFailed };
  }
  const review = reviewOutcome.review;

  if (!review) return { ok: false, failure: FIX_SESSION_ERROR.reviewNotFound };

  try {
    if (review.owned_by_organization_id) {
      await ensureOrganizationAccess(ctx, review.owned_by_organization_id);
    } else if (review.owned_by_user_id) {
      assertSignedOrganizationScope(ctx, undefined);
      if (review.owned_by_user_id !== ctx.user.id) {
        return { ok: false, failure: FIX_SESSION_ERROR.accessDenied };
      }
    } else {
      return { ok: false, failure: FIX_SESSION_ERROR.fixSessionFailed };
    }
  } catch (error) {
    if (error instanceof TRPCError) {
      if (error.code === 'NOT_FOUND') {
        return { ok: false, failure: FIX_SESSION_ERROR.reviewNotFound };
      }
      if (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN') {
        return { ok: false, failure: FIX_SESSION_ERROR.accessDenied };
      }
    }
    return { ok: false, failure: FIX_SESSION_ERROR.fixSessionFailed };
  }

  if (review.platform !== 'github') {
    return { ok: false, failure: FIX_SESSION_ERROR.unsupportedPlatform };
  }

  const integrationOutcome = review.platform_integration_id
    ? await getIntegrationForFixSession(review.platform_integration_id).then(
        integration => ({ ok: true as const, integration }),
        () => ({ ok: false as const })
      )
    : { ok: true as const, integration: null };
  if (!integrationOutcome.ok) {
    return { ok: false, failure: FIX_SESSION_ERROR.fixSessionFailed };
  }
  const integration = integrationOutcome.integration;

  if (
    integration &&
    (integration.platform !== review.platform ||
      integration.owned_by_user_id !== review.owned_by_user_id ||
      integration.owned_by_organization_id !== review.owned_by_organization_id)
  ) {
    return { ok: false, failure: FIX_SESSION_ERROR.fixSessionFailed };
  }

  // Abuse cap for the GitHub reads below, keyed separately from the session
  // start cap so reloading the preview cannot consume a user's session budget.
  const rateLimited = await isSessionStartRateLimited({
    keyPrefix: CONFIRMATION_RATE_LIMIT_KEY_PREFIX,
    ownerScope: review.owned_by_organization_id ?? 'personal',
    userId: ctx.user.id,
    limit: REVIEW_FIX_SESSION_RATE_LIMIT,
    windowSeconds: REVIEW_FIX_SESSION_RATE_WINDOW_SECONDS,
  });
  if (rateLimited) {
    return { ok: true, status: 'rate_limited' };
  }

  try {
    const selection = await selectFixReviewCommentsForReview({
      repositoryFullName: review.repo_full_name,
      pullNumber: review.pr_number,
      prAuthor: review.pr_author,
      initiatorKiloUserId: ctx.user.id,
      integration,
      includeUnapprovedBotComments: true,
    });
    return {
      ok: true,
      status: 'ready',
      comments: selection.comments,
      unapprovedBotComments: selection.unapprovedBotComments ?? [],
    };
  } catch {
    return { ok: true, status: 'comments_unavailable' };
  }
}

function renderComment(comment: FixReviewComment) {
  const location = comment.line === null ? comment.path : `${comment.path}:${comment.line}`;
  return (
    <li key={comment.id} className="rounded border p-3 text-sm">
      <p className="text-muted-foreground text-xs">
        {location} · {comment.authorLogin}
      </p>
      <p className="whitespace-pre-wrap">{comment.body}</p>
      {isKiloBotReviewComment(comment) ? (
        <label className="mt-2 flex items-start gap-2 text-xs">
          <input
            type="checkbox"
            name="approvedComment"
            value={computeFixReviewCommentApprovalToken(comment)}
            defaultChecked={false}
          />
          <span>Approve this automated review comment</span>
        </label>
      ) : null}
    </li>
  );
}

/**
 * Confirmation step for "fix these issues" links in review comments. Opening the
 * link lands here; the fix session starts only when the signed-in reader submits
 * this page's form after reviewing the candidate comments and explicitly
 * approving any automated Kilo review-bot comments.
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

  const setup = await loadConfirmationComments(reviewId);
  if (!setup.ok) {
    redirect(getReviewFixErrorRedirectPath(setup.failure));
  }
  const comments = setup.status === 'ready' ? setup.comments : null;
  const unapprovedBotComments = setup.status === 'ready' ? setup.unapprovedBotComments : [];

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
            Review and approve at least one automated review comment before starting a fix session.
          </AlertDescription>
        </Alert>
      ) : null}
      {setup.status === 'rate_limited' ? (
        <Alert variant="destructive">
          <AlertDescription>
            You have opened this page several times in the last hour. Try again later.
          </AlertDescription>
        </Alert>
      ) : null}
      {setup.status === 'comments_unavailable' ? (
        <Alert variant="destructive">
          <AlertDescription>
            Kilo could not load the review comments for this pull request. If your GitHub connection
            has expired, reconnect GitHub and reload this page.
          </AlertDescription>
        </Alert>
      ) : null}
      <form
        method="post"
        action={getReviewFixSessionPath(reviewId)}
        className="flex flex-col gap-3"
      >
        {comments !== null ? (
          <>
            <section className="flex flex-col gap-2">
              <h2 className="text-sm font-medium">Review comments</h2>
              {comments.length === 0 && unapprovedBotComments.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  There are no review comments in scope for this session.
                </p>
              ) : null}
              {comments.length > 0 ? (
                <ul className="flex flex-col gap-3">
                  {comments.map(comment => renderComment(comment))}
                </ul>
              ) : null}
            </section>
            {unapprovedBotComments.length > 0 ? (
              <section className="flex flex-col gap-2">
                <h2 className="text-sm font-medium">Automated review comments</h2>
                <p className="text-muted-foreground text-sm">
                  Approve any automated review comments you want this session to address.
                </p>
                <ul className="flex flex-col gap-3">
                  {unapprovedBotComments.map(comment => renderComment(comment))}
                </ul>
              </section>
            ) : null}
          </>
        ) : null}
        {comments !== null ? (
          <>
            <Button type="submit">Start fix session</Button>
            <Button asChild variant="ghost">
              <Link href="/code-reviews">Cancel</Link>
            </Button>
          </>
        ) : (
          <Button asChild variant="ghost">
            <Link href="/code-reviews">Back to code reviews</Link>
          </Button>
        )}
      </form>
    </KiloCardLayout>
  );
}
