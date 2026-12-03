import { getModelVariantKeys } from '@kilocode/app-shared/model-variants';
import { KILO_API_MCP_READ_SCOPE, KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import * as z from 'zod';
import { ORGANIZATION_MODEL_AUDIENCES } from '@kilocode/app-shared/organizations';
import {
  AutoModelPreviewInputSchema,
  AutoModelPreviewResultSchema,
  type AutoModelPreviewCurrentModel,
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
import { isAutoModelId, normalizePreviewModelId } from '@/lib/auto-model-preview/model-utils';
import type { EnrichedPreviewCurrentModel } from '@/lib/auto-model-preview/stub';

const autoModelPreviewCache = createAutoModelPreviewCache();

function parsePerMillionPrice(perToken: string | undefined): number | null {
  if (perToken === undefined) return null;
  const parsed = Number(perToken);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed * 1_000_000;
}

async function resolveCurrentModelForPreview(
  currentModel: AutoModelPreviewCurrentModel,
  organizationId: string | undefined,
  ctx: TRPCContext
): Promise<EnrichedPreviewCurrentModel> {
  const normalizedId = normalizePreviewModelId(currentModel.id);
  if (!normalizedId || isAutoModelId(normalizedId)) {
    return currentModel;
  }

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
    const found = catalog.data.find(
      item => item.id === currentModel.id || normalizePreviewModelId(item.id) === normalizedId
    );
    const inputCost = parsePerMillionPrice(found?.pricing?.prompt);
    const outputCost = parsePerMillionPrice(found?.pricing?.completion);
    const name = currentModel.name ?? found?.name;
    return {
      ...currentModel,
      id: normalizedId,
      ...(name ? { name } : {}),
      ...(inputCost !== null && outputCost !== null
        ? { cost: { input: inputCost, output: outputCost } }
        : {}),
    };
  } catch {
    return { ...currentModel, id: normalizedId };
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
   * Previews how Auto Model classifies a prompt, which model it would pick,
   * and how cost and task fit compare against candidate models. Currently
   * backed by the illustrative placeholder classifier (`illustrative: true`)
   * until the Cloud auto-routing preview service ships.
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
      const currentModel = input.currentModel
        ? await resolveCurrentModelForPreview(input.currentModel, input.organizationId, ctx)
        : undefined;
      const scope = `${ctx.user.id}:${input.organizationId ?? ''}`;
      return autoModelPreviewCache.getOrCompute(scope, {
        prompt: input.prompt,
        ...(input.agent ? { agent: input.agent } : {}),
        ...(input.profile ? { profile: input.profile } : {}),
        ...(currentModel ? { currentModel } : {}),
      });
    }),
});
