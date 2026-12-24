import 'server-only';

import { TRPCError } from '@trpc/server';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { isFeedbackRateLimitError } from '@/lib/feedback/rate-limit';
import { isFeedbackTooLargeError, submitUserFeedback } from '@/lib/feedback/submit';
import { SubmitFeedbackInputSchema } from './feedback-router';

export const userFeedbackRouter = createTRPCRouter({
  create: baseProcedure.input(SubmitFeedbackInputSchema).mutation(async ({ ctx, input }) => {
    try {
      return await submitUserFeedback({
        userId: ctx.user.id,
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
  }),
});
