import 'server-only';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { custom_llm_data_consents } from '@kilocode/db/schema';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { isBrowserSessionCredential } from '@kilocode/web-shared/lib/admin/privileged-access';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  findCustomLlm,
  requiresCustomLlmDataConsent,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { getCustomLlmDataConsentDate } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/data-consent';

export const customLlmDataConsentRouter = createTRPCRouter({
  accept: baseProcedure
    .input(
      z.object({
        modelId: z.string().min(1).max(1000),
        /** The account the page showed, so a tab left open across an account switch cannot
         * consent for the other account. */
        kiloUserId: z.string().min(1),
      })
    )
    .output(z.object({ consentedAt: z.string() }))
    .mutation(async ({ ctx, input }) => {
      // A consent is given by a person on the consent page, never by a client holding a token.
      if (ctx.authViaToken || !isBrowserSessionCredential(ctx.credential)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Accept the data terms of a model from the Kilo web app.',
        });
      }
      if (input.kiloUserId !== ctx.user.id) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'You are signed in to another account. Reload the page to continue.',
        });
      }
      const customLlm = await findCustomLlm(input.modelId);
      if (!customLlm || !requiresCustomLlmDataConsent(customLlm.definition)) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Model not found' });
      }
      await db
        .insert(custom_llm_data_consents)
        .values({ user_numeric_id: ctx.user.user_numeric_id, model_id: customLlm.public_id })
        .onConflictDoNothing();
      const consentedAt = await getCustomLlmDataConsentDate(
        db,
        ctx.user.user_numeric_id,
        customLlm.public_id
      );
      if (consentedAt === null) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Consent was not stored' });
      }
      return { consentedAt: new Date(consentedAt).toISOString() };
    }),
});
