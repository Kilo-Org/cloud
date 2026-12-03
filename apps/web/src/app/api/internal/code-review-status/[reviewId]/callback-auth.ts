import { NextResponse } from 'next/server';
import * as z from 'zod';
import { getCodeReviewAttemptForReview } from '@/lib/code-reviews/db/code-reviews';
import { authorizeInternalServiceRequest } from '@/lib/internal-api-auth';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { verifyCallbackToken } from '@kilocode/worker-utils/callback-token';

function unauthorized(): NextResponse {
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
}

export async function authorizeCodeReviewCallback(
  request: Request,
  reviewId: string,
  attemptId: string | null
): Promise<NextResponse | null> {
  const admission = await authorizeInternalServiceRequest(
    request,
    'code_review_status',
    'code_review_status',
    async () => unauthorized()
  );
  if (admission instanceof NextResponse) return admission;

  const proof = request.headers.get('X-Code-Review-Attempt-Proof');
  if (
    !proof ||
    !z.uuid().safeParse(reviewId).success ||
    !attemptId ||
    !z.uuidv4().safeParse(attemptId).success
  ) {
    return unauthorized();
  }
  const secret = await readServerSecret('CALLBACK_TOKEN_SECRET').catch(() => null);
  if (!secret) {
    return NextResponse.json({ error: 'Service temporarily unavailable' }, { status: 503 });
  }
  if (
    !(await verifyCallbackToken({
      token: proof,
      secret,
      scope: 'code-review-attempt-proof',
      resourceParts: [reviewId, attemptId],
    })) ||
    !(await getCodeReviewAttemptForReview(reviewId, attemptId))
  ) {
    return unauthorized();
  }
  return null;
}
