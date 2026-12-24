import 'server-only';

import { TRPCError } from '@trpc/server';
import { NextResponse, type NextRequest } from 'next/server';
import * as z from 'zod';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { isForgeableCookieSubmission } from '@/lib/auth/same-origin';
import { FeedbackFor, FeedbackSource } from '@/lib/feedback/enums';
import { isFeedbackRateLimitError } from '@/lib/feedback/rate-limit';
import { isFeedbackTooLargeError, submitUserFeedback } from '@/lib/feedback/submit';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';

/**
 * HTTP twin of the `feedback.submit` tRPC mutation. An authenticated agent
 * posts feedback or a bug report here; the submission lands in the same
 * `user_feedback` store and shares the same per-user limit. Unauthenticated
 * callers get 401, a caller inside the rolling window gets 429 with the
 * batch-into-one-submission message. A browser submission must come from the
 * app origin (403), and a body over the byte bound gets 413.
 */
const MAX_FEEDBACK_BODY_BYTES = 64 * 1024;

const SubmitFeedbackRequestSchema = z.object({
  feedback_text: z.string().max(32_000).optional().default(''),
  feedback_for: z.string().min(1).max(256).default(FeedbackFor.Unknown),
  feedback_batch: z.string().min(1).max(1_000).optional(),
  source: z.string().min(1).max(256).default(FeedbackSource.Web),
  context_json: z.record(z.string(), z.unknown()).default({}),
});

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (isForgeableCookieSubmission(request)) {
    return NextResponse.json({ error: 'Cross-origin request refused' }, { status: 403 });
  }

  const { user, authFailedResponse } = await getUserFromAuth({
    adminOnly: false,
    uts: { scope: KILO_API_UTS_SCOPES.feedbackWrite },
  });
  if (!user) return authFailedResponse;

  let rawBody: unknown;
  try {
    rawBody = await readBoundedJson(request, MAX_FEEDBACK_BODY_BYTES);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  }
  if (rawBody === undefined) {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = SubmitFeedbackRequestSchema.safeParse(rawBody);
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
    if (
      isFeedbackTooLargeError(error) ||
      (error instanceof TRPCError && error.code === 'PAYLOAD_TOO_LARGE')
    ) {
      return NextResponse.json({ error: error.message }, { status: 413 });
    }
    throw error;
  }
}
