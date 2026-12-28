import 'server-only';

import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { app_reported_messages, cliSessions } from '@kilocode/db/schema';
import { generateMessageSignature } from '@/lib/app-reported-messages/messageSignature';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';
import * as z from 'zod';
import { boundedJsonObject } from './bounded-json-object';
import { enforceProcedureRateLimit } from './procedure-rate-limit';

const CreateReportInputSchema = z.object({
  message: boundedJsonObject({ maxBytes: 256 * 1024, maxDepth: 64 }),
  cli_session_id: z.uuid().nullable(),
  mode: z.string().max(100).nullable(),
  model: z.string().max(255).nullable(),
  report_type: z.enum(['unparsed', 'unstyled']),
});

export const appReportedMessagesRouter = createTRPCRouter({
  createReport: baseProcedure.input(CreateReportInputSchema).mutation(async ({ ctx, input }) => {
    await enforceProcedureRateLimit({
      operation: 'app-reported-message',
      subject: ctx.user.id,
      limit: 30,
      windowSeconds: 60,
    });
    if (input.cli_session_id !== null) {
      const [session] = await db
        .select({ id: cliSessions.session_id })
        .from(cliSessions)
        .where(
          and(
            eq(cliSessions.session_id, input.cli_session_id),
            eq(cliSessions.kilo_user_id, ctx.user.id)
          )
        )
        .limit(1);
      if (!session) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
      }
    }
    const signature = generateMessageSignature(input.message);
    if (typeof signature !== 'object' || signature === null || Array.isArray(signature)) {
      throw new Error('Expected signature to be a JSON object');
    }

    const [inserted] = await db
      .insert(app_reported_messages)
      .values({
        ...input,
        kilo_user_id: ctx.user.id,
        signature,
      })
      .returning({ report_id: app_reported_messages.report_id });

    return inserted;
  }),
});
