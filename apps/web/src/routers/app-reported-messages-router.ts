import 'server-only';

import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { app_reported_messages } from '@kilocode/db/schema';
import { generateMessageSignature } from '@/lib/app-reported-messages/messageSignature';
import * as z from 'zod';

const CreateReportInputSchema = z.object({
  message: z.looseObject({}),
  cli_session_id: z.uuid().nullable(),
  mode: z.string().nullable(),
  model: z.string().nullable(),
  report_type: z.enum(['unparsed', 'unstyled']),
});

export const appReportedMessagesRouter = createTRPCRouter({
  createReport: baseProcedure.input(CreateReportInputSchema).mutation(async ({ ctx, input }) => {
    const signature = generateMessageSignature(input.message);
    if (typeof signature !== 'object' || signature === null || Array.isArray(signature)) {
      throw new Error('Expected signature to be a JSON object');
    }

    try {
      const [inserted] = await db
        .insert(app_reported_messages)
        .values({
          ...input,
          signature,
          kilo_user_id: ctx.user.id,
        })
        .returning({ report_id: app_reported_messages.report_id });

      return inserted;
    } catch {
      // The driver error embeds the INSERT bind parameters, which include the
      // reported message payload. Re-throw a payload-free error so neither the
      // client response nor the tRPC error/Sentry path can carry it.
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to submit report',
      });
    }
  }),
});
