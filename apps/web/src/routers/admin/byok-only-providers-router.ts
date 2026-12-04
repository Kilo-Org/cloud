import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { ai_gateway_config } from '@kilocode/db/schema';
import { ByokOnlyProvidersConfigSchema } from '@kilocode/db/schema-types';
import { DEFAULT_BYOK_ONLY_PROVIDERS_CONFIG } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';
import { OpenRouterInferenceProviderIdSchema } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { eq } from 'drizzle-orm';
import * as z from 'zod';

const SetByokOnlyProvidersConfigSchema = z
  .object({
    config: ByokOnlyProvidersConfigSchema.nullable(),
  })
  .superRefine(({ config }, ctx) => {
    for (const [ruleIndex, rule] of (config?.rules ?? []).entries()) {
      for (const [providerIndex, provider] of rule.providers.entries()) {
        if (!OpenRouterInferenceProviderIdSchema.safeParse(provider).success) {
          ctx.addIssue({
            code: 'custom',
            message: `Unknown provider "${provider}"; use an OpenRouter inference provider id such as "amazon-bedrock"`,
            path: ['config', 'rules', ruleIndex, 'providers', providerIndex],
          });
        }
      }
    }
  });

export const adminByokOnlyProvidersRouter = createTRPCRouter({
  get: adminProcedure.query(async () => {
    const [row] = await db
      .select({ config: ai_gateway_config.byok_only_providers })
      .from(ai_gateway_config)
      .where(eq(ai_gateway_config.id, 1))
      .limit(1);
    return { config: row?.config ?? null, defaultConfig: DEFAULT_BYOK_ONLY_PROVIDERS_CONFIG };
  }),

  set: adminProcedure
    .meta({ adminAudit: { kind: 'declarative', action: 'byok_only_providers.set' } })
    .input(SetByokOnlyProvidersConfigSchema)
    .mutation(async ({ input }) => {
      await db
        .insert(ai_gateway_config)
        .values({ byok_only_providers: input.config })
        .onConflictDoUpdate({
          target: ai_gateway_config.id,
          set: { byok_only_providers: input.config },
        });
      return { config: input.config };
    }),
});
