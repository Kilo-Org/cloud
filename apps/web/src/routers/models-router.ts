import { getModelVariantKeys } from '@kilocode/app-shared/model-variants';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { ORGANIZATION_MODEL_AUDIENCES } from '@kilocode/app-shared/organizations';
import {
  KILO_AUTO_EFFICIENT_MODEL,
  KILO_AUTO_FREE_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { publishEnkryptModelStats } from '@kilocode/web-shared/lib/model-stats/enkrypt-publication';
import { getModelStatsSnapshot } from '@kilocode/web-shared/lib/model-stats/model-stats-cache';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import type { OpenRouterModelsResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { getPreferredModels } from '@kilocode/web-shared/lib/ai-gateway/preferred-models';
import { getPersonalModelList } from '@kilocode/web-shared/lib/ai-gateway/handlers/models';
import { loadOrganizationModelCatalog } from '@kilocode/web-shared/lib/ai-gateway/handlers/organization-model-catalog';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { providerDisplayNames } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/provider-display-names';
import { getModelsByProviderSnapshot } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server';
import { requestCountryCode } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/country-deny-list';
import { getCloudAgentModelAvailability } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { loadAvailableModelsForOrganization } from '@kilocode/web-shared/routers/organizations/organization-available-models-procedure';
import {
  assertSignedOrganizationScope,
  resolveOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { ModelProviderDetailsOutput, modelProviderDetails } from '@/routers/model-provider-details';

async function loadSelectorList(
  input: {
    organizationId?: string;
    audience: (typeof ORGANIZATION_MODEL_AUDIENCES)[number];
  },
  ctx: TRPCContext
): Promise<OpenRouterModelsResponse> {
  assertSignedOrganizationScope(ctx, input.organizationId);
  if (!input.organizationId) {
    return getPersonalModelList({
      user: ctx.user,
      countryCode: requestCountryCode(ctx.headersList),
      fromDb: ctx.fromDb,
    });
  }

  const organizationId = input.organizationId;
  // Same gate as `organizationMemberProcedure`, which admits members, Kilo
  // admins and parent-organization owners; the loader below trusts it.
  await resolveOrganizationAccess(ctx, organizationId);
  return loadOrganizationModelCatalog(() =>
    loadAvailableModelsForOrganization({
      userId: ctx.user.id,
      organizationId,
      audience: input.audience,
      headersList: ctx.headersList,
      fromDb: ctx.fromDb,
    })
  );
}

export const modelsRouter = createTRPCRouter({
  preferred: baseProcedure.query(() => getPreferredModels()),

  /** The shared default and free default model IDs, matching `GET /api/defaults`. */
  defaults: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.modelsRead })
    .output(z.object({ defaultModel: z.string(), defaultFreeModel: z.string() }))
    .query(() => ({
      defaultModel: KILO_AUTO_EFFICIENT_MODEL.id,
      defaultFreeModel: KILO_AUTO_FREE_MODEL.id,
    })),

  /**
   * Active model statistics through the sanitized publication projection,
   * matching `GET /api/models/stats`.
   */
  stats: baseProcedure.meta({ uts: KILO_API_UTS_SCOPES.modelsRead }).query(async () => {
    try {
      const snapshot = await getModelStatsSnapshot();
      return snapshot.entries
        .filter(({ stat }) => stat.isActive === true)
        .map(({ stat, verification }) => publishEnkryptModelStats(stat, snapshot, verification));
    } catch (error) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to fetch model statistics',
        cause: error,
      });
    }
  }),

  /**
   * One model's published statistics by slug regardless of active status,
   * matching `GET /api/models/stats/[slug]`.
   */
  statsBySlug: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.modelsRead })
    .input(z.object({ slug: z.string().min(1) }))
    .query(async ({ input }) => {
      try {
        const snapshot = await getModelStatsSnapshot();
        const entry = snapshot.entries.find(({ stat }) => stat.slug === input.slug);
        if (!entry) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: `Model with slug "${input.slug}" not found`,
          });
        }
        return publishEnkryptModelStats(entry.stat, snapshot, entry.verification);
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to fetch model statistics',
          cause: error,
        });
      }
    }),

  list: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.modelsRead })
    .input(
      z
        .object({
          query: z
            .string()
            .trim()
            .max(200)
            .optional()
            .describe('Case-insensitive substring filter matched against model id and name.'),
          preferredOnly: z
            .boolean()
            .optional()
            .describe('When true, return only preferred models.'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .optional()
            .describe('Maximum number of models to return (1-100).'),
          offset: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe('Number of models to skip before returning results.'),
        })
        .optional()
    )
    .query(async ({ ctx, input }) => {
      const [response, preferredModels] = await Promise.all([
        getEnhancedOpenRouterModels({ countryCode: requestCountryCode(ctx.headersList) }),
        getPreferredModels(),
      ]);
      const preferredSet = new Set(preferredModels);

      let models = (response.data ?? []).map(model => ({
        id: model.id,
        name: model.name,
        supportsVision: model.architecture.input_modalities.includes('image'),
        isPreferred: preferredSet.has(model.id),
        variants: getModelVariantKeys(model.opencode, model.id),
        // The providers that can serve this model. This catalog is the whole
        // gateway's, unlike an organization's filtered list, so a client without
        // the providers snapshot (the mobile app) can still name every provider.
        inference_provider_ids: model.inference_provider_ids ?? [],
        ...(model.alias_target ? { alias_target: model.alias_target } : {}),
        ...(model.retires_on ? { retires_on: model.retires_on } : {}),
      }));

      if (input?.preferredOnly) {
        models = models.filter(model => model.isPreferred);
      }
      const query = input?.query?.toLowerCase();
      if (query) {
        models = models.filter(
          model =>
            model.id.toLowerCase().includes(query) || model.name.toLowerCase().includes(query)
        );
      }
      if (input?.offset !== undefined || input?.limit !== undefined) {
        const start = input.offset ?? 0;
        models =
          input.limit !== undefined
            ? models.slice(start, start + input.limit)
            : models.slice(start);
      }
      return models;
    }),

  /**
   * The display name of every provider in the gateway snapshot, for a client
   * that renders `inference_provider_ids` but cannot read the snapshot itself.
   * The mobile app has only the model catalog, so the names are resolved here
   * and it labels providers exactly as the web catalog page does.
   *
   * An absent snapshot resolves to an empty list, which a client renders as the
   * bare provider ids, rather than failing the picker.
   */
  providerNames: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.modelsRead })
    .output(z.array(z.object({ slug: z.string(), displayName: z.string() })))
    .query(async () => providerDisplayNames(await getModelsByProviderSnapshot())),

  /**
   * Every provider's model offerings with the pricing and data-policy
   * details the web providers-and-models page shows in its model and
   * provider detail dialogs, for a client that cannot read the REST
   * `/api/openrouter/models-by-provider` catalog those dialogs derive from.
   * The mobile app renders the same sheets from this projection of the same
   * snapshot, so the two surfaces cannot disagree.
   *
   * An absent snapshot resolves to no providers, which a client renders as
   * an empty catalog, rather than failing. Withheld from the MCP catalog:
   * the whole-catalog payload serves in-app detail sheets, not agent tool
   * calls.
   */
  byProvider: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.modelsRead, mcpExcluded: true })
    .output(ModelProviderDetailsOutput)
    .query(async () => modelProviderDetails(await getModelsByProviderSnapshot())),

  /**
   * The list a model picker offers: the personal catalog, or an organization's
   * with the audience it names.
   *
   * The integration pages (Slack, Linear, Discord, GitHub) read their picker
   * from here instead of the REST routes under `/api`, because the app shell's
   * session cookie only covers `/app-shell`: its pages reach this procedure
   * through `/app-shell/api/trpc`, and the organization branch applies the same
   * membership gate `organizations.settings.listAvailableModels` does.
   */
  selectorList: baseProcedure
    .input(
      z.object({
        organizationId: z.uuid().optional(),
        audience: z.enum(ORGANIZATION_MODEL_AUDIENCES).default('member'),
        cloudAgentSelectedModel: z.string().optional(),
      })
    )
    .output(z.custom<OpenRouterModelsResponse & { cloudAgentModelAvailable?: boolean }>())
    .query(async ({ ctx, input }) => {
      const cloudAgentSelectedModel = input.cloudAgentSelectedModel?.trim();
      const organizationPresent = Boolean(input.organizationId);
      try {
        const catalog = await loadSelectorList(input, ctx);
        if (!cloudAgentSelectedModel) return catalog;
        const cloudAgentModelAvailable = getCloudAgentModelAvailability(
          catalog.data,
          cloudAgentSelectedModel
        );
        if (!cloudAgentModelAvailable) {
          console.warn(
            JSON.stringify({
              event: 'cloud_agent_composer_model_unavailable',
              organizationPresent,
            })
          );
        }
        return { ...catalog, cloudAgentModelAvailable };
      } catch (error) {
        if (cloudAgentSelectedModel) {
          console.warn(
            JSON.stringify({
              event: 'cloud_agent_composer_catalog_failed',
              organizationPresent,
            })
          );
        }
        throw error;
      }
    }),
});
