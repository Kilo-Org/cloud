import { NextResponse } from 'next/server';
import * as z from 'zod';
import type { CloudAgentCodeReview, CloudAgentCodeReviewAttempt } from '@kilocode/db/schema';
import { getCodeReviewCallbackContext } from '@/lib/code-reviews/db/code-reviews';
import { authorizeInternalStsOnlyRequest } from '@/lib/internal-api-auth';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  CODE_REVIEW_ATTEMPT_PROOF_HEADER,
  CODE_REVIEW_ATTEMPT_PROOF_SCOPE,
  verifyCallbackToken,
} from '@kilocode/worker-utils/callback-token';

function unauthorized(): NextResponse {
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
}

export type CodeReviewCallbackAuthorization =
  | { kind: 'refused'; response: NextResponse }
  | {
      kind: 'admitted';
      proofAttempt: CloudAgentCodeReviewAttempt | null;
      preloaded: {
        review: CloudAgentCodeReview | null;
        latestAttempt: CloudAgentCodeReviewAttempt | null;
      } | null;
    };

/**
 * Admits a code-review status callback only with its STS bearer and the persisted review-attempt
 * proof derived from `CALLBACK_TOKEN_SECRET`. The legacy callback-token header is never read.
 */
export async function authorizeCodeReviewCallback(
  request: Request,
  reviewId: string,
  attemptId: string | undefined
): Promise<CodeReviewCallbackAuthorization> {
  const admission = await authorizeInternalStsOnlyRequest(
    request,
    'code_review_status',
    'code_review_status'
  );
  if (admission instanceof NextResponse) return { kind: 'refused', response: admission };

  const token = request.headers.get(CODE_REVIEW_ATTEMPT_PROOF_HEADER);
  if (
    !token ||
    !z.uuid().safeParse(reviewId).success ||
    attemptId === undefined ||
    !z.uuidv4().safeParse(attemptId).success
  ) {
    return { kind: 'refused', response: unauthorized() };
  }
  const secret = await readServerSecret('CALLBACK_TOKEN_SECRET').catch(() => null);
  if (!secret) {
    logExceptInTest('[code-review-status] Callback token secret unavailable', { reviewId });
    return {
      kind: 'refused',
      response: NextResponse.json({ error: 'Service temporarily unavailable' }, { status: 503 }),
    };
  }
  const validProof = await verifyCallbackToken({
    token,
    secret,
    scope: CODE_REVIEW_ATTEMPT_PROOF_SCOPE,
    resourceParts: [reviewId, attemptId],
  });
  if (!validProof) return { kind: 'refused', response: unauthorized() };

  // One query anchors on the proof attempt, joins its review, and returns a
  // strictly newer attempt only when this callback is stale. A missing proof
  // attempt refuses before the route reads or parses the request body.
  const context = await getCodeReviewCallbackContext(reviewId, attemptId);
  if (!context) return { kind: 'refused', response: unauthorized() };
  return {
    kind: 'admitted',
    proofAttempt: context.proofAttempt,
    preloaded: {
      review: context.review,
      latestAttempt: context.latestAttempt,
    },
  };
}
