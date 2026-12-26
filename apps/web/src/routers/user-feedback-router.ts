import 'server-only';

import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { SubmitFeedbackInputSchema, submitUserFeedbackForTrpc } from './feedback-router';

export const userFeedbackRouter = createTRPCRouter({
  create: baseProcedure
    .input(SubmitFeedbackInputSchema)
    .mutation(({ ctx, input }) => submitUserFeedbackForTrpc(ctx.user.id, input)),
});
