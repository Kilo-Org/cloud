import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { RequestLogListFiltersSchema } from '@/lib/request-logs/filters';
import { getRequestLogDetails, listRequestLogs } from '@/lib/request-logs/request-log-queries';

/** The caller's own personal requests, made outside any organization. */
export const requestLogsRouter = createTRPCRouter({
  list: baseProcedure
    .input(RequestLogListFiltersSchema.omit({ userId: true }))
    .query(({ ctx, input }) =>
      listRequestLogs({ kind: 'personal', kiloUserId: ctx.user.id }, input, 'requestLogs.list')
    ),

  getDetails: baseProcedure.input(z.object({ usageId: z.uuid() })).query(async ({ ctx, input }) => {
    const details = await getRequestLogDetails(
      { kind: 'personal', kiloUserId: ctx.user.id },
      input.usageId
    );
    if (!details) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Request not found.' });
    }
    return details;
  }),
});
