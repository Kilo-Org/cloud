import 'server-only';

import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { FeedbackFor, FeedbackSource } from '@/lib/feedback/enums';
import {
  MAX_FEEDBACK_CONTEXT_BYTES,
  MAX_FEEDBACK_LABEL_LENGTH,
  MAX_FEEDBACK_TEXT_LENGTH,
} from '@/lib/feedback/limits';
import { isFeedbackRateLimitError } from '@/lib/feedback/rate-limit';
import { isFeedbackTooLargeError, submitUserFeedback } from '@/lib/feedback/submit';
import { boundedJsonObject } from './bounded-json-object';

const feedbackLabelField = z.string().min(1).max(MAX_FEEDBACK_LABEL_LENGTH);

/**
 * MCP-facing feedback entry point. `feedback.submit` is the tRPC twin of the
 * HTTP `POST /feedback` route: both authenticate, both funnel into the shared
 * submission service, and both surface the same rate-limit message. An
 * unauthenticated tRPC caller is refused by `createTRPCContext`, which throws
 * `UNAUTHORIZED` before this procedure runs.
 */
export const SubmitFeedbackInputSchema = z.object({
  feedback_text: z.string().max(MAX_FEEDBACK_TEXT_LENGTH).optional().default(''),
  feedback_for: feedbackLabelField.default(FeedbackFor.Unknown),
  feedback_batch: feedbackLabelField.optional(),
  source: feedbackLabelField.default(FeedbackSource.Web),
  context_json: boundedJsonObject({
    maxBytes: MAX_FEEDBACK_CONTEXT_BYTES,
    maxDepth: 32,
  }).default({}),
});

export async function submitUserFeedbackForTrpc(
  userId: string,
  input: z.infer<typeof SubmitFeedbackInputSchema>
) {
  try {
    return await submitUserFeedback({
      userId,
      feedbackText: input.feedback_text,
      feedbackFor: input.feedback_for,
      feedbackBatch: input.feedback_batch,
      source: input.source,
      contextJson: input.context_json,
    });
  } catch (error) {
    if (isFeedbackRateLimitError(error)) {
      throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: error.message });
    }
    if (isFeedbackTooLargeError(error)) {
      throw new TRPCError({ code: 'PAYLOAD_TOO_LARGE', message: error.message });
    }
    throw error;
  }
}

export const feedbackRouter = createTRPCRouter({
  submit: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.feedbackWrite })
    .input(SubmitFeedbackInputSchema)
    .mutation(({ ctx, input }) => submitUserFeedbackForTrpc(ctx.user.id, input)),
});
