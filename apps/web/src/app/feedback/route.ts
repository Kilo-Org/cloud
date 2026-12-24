import 'server-only';

import { NextResponse, type NextRequest } from 'next/server';
import { isFeedbackRateLimitError } from '@/lib/feedback/rate-limit';
import { submitUserFeedback } from '@/lib/feedback/submit';
import { SubmitFeedbackInputSchema } from '@/routers/feedback-router';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';

/**
 * HTTP twin of the `feedback.submit` tRPC mutation. An authenticated agent
 * posts feedback or a bug report here; the submission lands in the same
 * `user_feedback` store and shares the same input bounds and per-user limit. Unauthenticated
 * callers get 401, a caller inside the rolling window gets 429 with the
 * batch-into-one-submission message.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const { user, authFailedResponse } = await getUserFromAuth({
    adminOnly: false,
    uts: { scope: KILO_API_UTS_SCOPES.feedbackWrite },
  });
  if (!user) return authFailedResponse;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = SubmitFeedbackInputSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid feedback submission' }, { status: 400 });
  }

  try {
    const { id } = await submitUserFeedback({
      userId: user.id,
      feedbackText: parsed.data.feedback_text,
      feedbackFor: parsed.data.feedback_for,
      feedbackBatch: parsed.data.feedback_batch,
      source: parsed.data.source,
      contextJson: parsed.data.context_json,
    });
    return NextResponse.json({ id }, { status: 200 });
  } catch (error) {
    if (isFeedbackRateLimitError(error)) {
      return NextResponse.json(
        { error: error.message },
        {
          status: 429,
          headers: { 'Retry-After': String(Math.ceil(error.retryAfterMs / 1000)) },
        }
      );
    }
    throw error;
  }
}
