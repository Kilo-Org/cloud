import { getModelVariantKeys } from '@kilocode/app-shared/model-variants';
import { KILO_API_MCP_READ_SCOPE, KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import * as z from 'zod';
import { ORGANIZATION_MODEL_AUDIENCES } from '@kilocode/app-shared/organizations';
import {
  AutoModelPreviewInputSchema,
  AutoModelPreviewResultSchema,
} from '@kilocode/auto-routing-contracts';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import type { OpenRouterModelsResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { getPreferredModels } from '@kilocode/web-shared/lib/ai-gateway/preferred-models';
import { getPersonalModelList } from '@kilocode/web-shared/lib/ai-gateway/handlers/models';
import { addAutoRoutingModels } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { providerDisplayNames } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/provider-display-names';
import { getModelsByProviderSnapshot } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server';
import { requestCountryCode } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/country-deny-list';
import { loadAvailableModelsForOrganization } from '@kilocode/web-shared/routers/organizations/organization-available-models-procedure';
import { resolveOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { createAutoModelPreviewCache } from '@/lib/auto-model-preview/cache';
import {
  fetchGatewayAutoRoutingPreview,
  mapGatewayAutoRoutingPreviewToResult,
} from '@/lib/auto-model-preview/gateway-client';
import {
  isAutoModelId,
  normalizePreviewModelId,
  normalizePreviewVariant,
  profileForAutoModel,
} from '@/lib/auto-model-preview/model-utils';

const autoModelPreviewCache = createAutoModelPreviewCache();

async function resolveCatalogModelNames(
  modelIds: readonly string[],
  organizationId: string | undefined,
  ctx: TRPCContext
): Promise<ReadonlyMap<string, string>> {
  const uniqueIds = [...new Set(modelIds.map(id => id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) return new Map();

  try {
    const catalog = organizationId
      ? await loadAvailableModelsForOrganization({
          userId: ctx.user.id,
          organizationId,
          audience: 'member',
          headersList: ctx.headersList,
          fromDb: ctx.fromDb,
        })
      : await getPersonalModelList({
          user: ctx.user,
          countryCode: requestCountryCode(ctx.headersList),
          fromDb: ctx.fromDb,
        });
    const namesById = new Map<string, string>();
    for (const item of catalog.data) {
      const displayName = item.name?.trim();
      if (!displayName) continue;
      namesById.set(item.id, displayName);
      const normalized = normalizePreviewModelId(item.id);
      if (normalized && !namesById.has(normalized)) {
        namesById.set(normalized, displayName);
      }
    }
    const resolved = new Map<string, string>();
    for (const modelId of uniqueIds) {
      const name = namesById.get(modelId) ?? namesById.get(normalizePreviewModelId(modelId));
      if (name) resolved.set(modelId, name);
    }
    return resolved;
  } catch {
    return new Map();
  }
}

async function loadSelectorList(
  input: {
    organizationId?: string;
    audience: (typeof ORGANIZATION_MODEL_AUDIENCES)[number];
  },
  ctx: TRPCContext
): Promise<OpenRouterModelsResponse> {
  if (!input.organizationId) {
    return getPersonalModelList({
      user: ctx.user,
      countryCode: requestCountryCode(ctx.headersList),
      fromDb: ctx.fromDb,
    });
  }

  // Same gate as `organizationMemberProcedure`, which admits members, Kilo
  // admins and parent-organization owners; the loader below trusts it.
  await resolveOrganizationAccess(ctx, input.organizationId);
  const result = await loadAvailableModelsForOrganization({
    userId: ctx.user.id,
    organizationId: input.organizationId,
    audience: input.audience,
    headersList: ctx.headersList,
    fromDb: ctx.fromDb,
  });
  return { ...result, data: await addAutoRoutingModels(result.data) };
}

export const modelsRouter = createTRPCRouter({
  preferred: baseProcedure.meta({ uts: KILO_API_MCP_READ_SCOPE }).query(() => getPreferredModels()),

  list: baseProcedure.meta({ uts: KILO_API_UTS_SCOPES.modelsRead }).query(async ({ ctx }) => {
    const [response, preferredModels] = await Promise.all([
      getEnhancedOpenRouterModels({ countryCode: requestCountryCode(ctx.headersList) }),
      getPreferredModels(),
    ]);
    const preferredSet = new Set(preferredModels);

    return (response.data ?? []).map(model => ({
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
    .meta({ uts: KILO_API_UTS_SCOPES.modelsRead, utsAlternate: KILO_API_MCP_READ_SCOPE })
    .output(z.array(z.object({ slug: z.string(), displayName: z.string() })))
    .query(async () => providerDisplayNames(await getModelsByProviderSnapshot())),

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
        const dispatchedModel = cloudAgentSelectedModel.replace(/^kilo\//, '');
        const cloudAgentModelAvailable = catalog.data.some(
          model => model.id === cloudAgentSelectedModel || model.id === dispatchedModel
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

  /**
   * Previews how Auto Model classifies a prompt, which model it would pick, and
   * published benchmark candidate comparisons using the live AI gateway draft
   * preview endpoint (`POST /api/v1/auto-routing/preview`).
   */
  autoModelPreview: baseProcedure
    .input(
      AutoModelPreviewInputSchema.extend({
        organizationId: z.uuid().optional(),
      })
    )
    .output(AutoModelPreviewResultSchema)
    .query(async ({ ctx, input }) => {
      if (input.organizationId) {
        await resolveOrganizationAccess(ctx, input.organizationId);
      }
      const profile = input.profile ?? profileForAutoModel(input.currentModel?.id) ?? 'efficient';
      const normalizedCurrentId = normalizePreviewModelId(input.currentModel?.id);
      const gatewayCurrentModel =
        normalizedCurrentId && !isAutoModelId(normalizedCurrentId)
          ? {
              model: normalizedCurrentId,
              variant: normalizePreviewVariant(input.currentModel?.variant),
            }
          : undefined;
      const scope = `${ctx.user.id}:${input.organizationId ?? ''}`;
      return autoModelPreviewCache.getOrCompute(
        scope,
        {
          prompt: input.prompt,
          profile,
          ...(gatewayCurrentModel ? { currentModel: gatewayCurrentModel } : {}),
        },
        async ({ prompt, profile: targetProfile, currentModel }) => {
          const gateway = await fetchGatewayAutoRoutingPreview({
            user: ctx.user,
            headersList: ctx.headersList,
            organizationId: input.organizationId,
            prompt,
            profile: targetProfile,
            ...(currentModel ? { currentModel } : {}),
          });
          const modelIdsToResolve = [
            ...(gateway.model ? [gateway.model] : []),
            ...(gateway.comparisons?.status === 'available'
              ? gateway.comparisons.candidates.map(candidate => candidate.model)
              : []),
          ];
          const resolvedNames = await resolveCatalogModelNames(
            modelIdsToResolve,
            input.organizationId,
            ctx
          );
          return mapGatewayAutoRoutingPreviewToResult({
            profile: targetProfile,
            gateway,
            resolveModelName: modelId => resolvedNames.get(modelId),
          });
        }
      );
    }),
});
