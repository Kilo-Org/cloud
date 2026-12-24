import {
  getSnapshotModelVariantId,
  normalizeModelId,
} from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import type {
  OpenRouterModel as SnapshotModel,
  OpenRouterProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
import { isLatestAliasId } from '@kilocode/web-shared/lib/ai-gateway/latest-model-aliases';
import type { GatewayModelMap } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';

/**
 * Snapshot home for gateway models that no inference provider lists, such as
 * `openrouter/auto`, `vercel/auto` or `typesafe/jev-router`. Routers pick the concrete model
 * and provider per request, so they have no provider of their own.
 */
export const VIRTUAL_PROVIDER = {
  name: 'Virtual',
  displayName: 'Virtual',
  slug: 'virtual',
  // A placeholder, not a claim: routers pick a provider per request. Screens show the policy as
  // unknown (`getOfferingDataPolicy`), and dispatch enforces privacy settings.
  dataPolicy: { noTraining: true, zdr: true, canPublish: false },
  icon: {
    url: 'https://placehold.co/100?text=VI&font=roboto',
    className: 'rounded-sm',
  },
} satisfies OpenRouterProvider;

/** Upstream gateways do not know the snapshot-only virtual provider slug. */
export function withoutVirtualProvider(providerSlugs: readonly string[]): string[] {
  return providerSlugs.filter(slug => slug !== VIRTUAL_PROVIDER.slug);
}

type ProviderModels = Array<{
  provider: OpenRouterProvider;
  models: SnapshotModel[];
}>;

// Concrete provider cards are grouped by family. Aliases can pin distinct models per variant.
export function snapshotModelKey(model: SnapshotModel): string {
  return model.slug.startsWith('~')
    ? getSnapshotModelVariantId(model)
    : normalizeModelId(model.slug);
}

function toVirtualSnapshotModel(
  model: OpenRouterCatalogModel,
  gateway: 'openrouter' | 'vercel'
): SnapshotModel {
  const { prompt, completion } = model.pricing;
  const isFree = Number(prompt) === 0 && Number(completion) === 0;
  const slug = normalizeModelId(model.id);
  const variant = model.id.slice(slug.length + 1);
  return {
    slug,
    name: model.name,
    author: slug.split('/')[0] ?? '',
    description: model.description,
    context_length: model.context_length,
    input_modalities: model.architecture.input_modalities,
    output_modalities: model.architecture.output_modalities,
    group: model.architecture.tokenizer,
    updated_at: new Date(model.created * 1000).toISOString(),
    endpoint: {
      provider_display_name: VIRTUAL_PROVIDER.displayName,
      ...(gateway === 'openrouter' && { openrouter_required: true }),
      ...(variant && { variant }),
      is_free: isFree,
      pricing: { prompt, completion },
      ...(isFree && { data_policy: { noTraining: false, zdr: false } }),
    },
  };
}

/** Lists an alias under each provider that serves its target. Returns whether any provider does. */
function listUnderAliasTarget(
  providerModelData: ProviderModels,
  alias: { id: string; name: string; description?: string },
  aliasTargetSlug: string
): boolean {
  const slug = normalizeModelId(alias.id);
  const variant = alias.id.slice(slug.length + 1);
  let isListed = false;
  for (const { models } of providerModelData) {
    const target = models.find(model => getSnapshotModelVariantId(model) === aliasTargetSlug);
    if (!target) continue;
    models.push({
      ...target,
      slug,
      name: alias.name,
      description: alias.description ?? target.description,
      // Policy enrichment mutates endpoints. Keep each alias independent of its target.
      endpoint: target.endpoint
        ? { ...target.endpoint, variant: variant || null }
        : target.endpoint,
    });
    isListed = true;
  }
  return isListed;
}

/**
 * Adds gateway catalog models that are missing from every provider's model
 * list. A latest alias (`~vendor/family-latest`) is listed under each provider
 * that serves its alias target, so provider allow lists and routing treat it
 * like the target. Anything else goes to `VIRTUAL_PROVIDER`.
 *
 * `catalogModels` only has text-output models. Aliases of other models, such as
 * System One models, come from `storedModels` and are listed only under the
 * providers of their target.
 */
export function injectVirtualModels(params: {
  providerModelData: ProviderModels;
  catalogModels: OpenRouterCatalogModel[];
  storedModels: GatewayModelMap;
  unavailableModelIds: ReadonlySet<string>;
  /** Routers only Vercel AI Gateway serves, with the inference regions they can be pinned to. */
  vercelRouters?: readonly {
    model: OpenRouterCatalogModel;
    inferenceRegions: OrganizationDataRegion[];
  }[];
}): void {
  const {
    providerModelData,
    catalogModels,
    storedModels,
    unavailableModelIds,
    vercelRouters = [],
  } = params;
  const snapshotModelIds = new Set(
    providerModelData.flatMap(({ models }) => models.map(snapshotModelKey))
  );
  const virtualModels: SnapshotModel[] = [];

  for (const catalogModel of catalogModels) {
    const isAlias = isLatestAliasId(catalogModel.id);
    const snapshotId = isAlias ? catalogModel.id : normalizeModelId(catalogModel.id);
    if (
      snapshotModelIds.has(snapshotId) ||
      catalogModel.id.endsWith(':batch') ||
      unavailableModelIds.has(catalogModel.id)
    ) {
      continue;
    }
    snapshotModelIds.add(snapshotId);

    const aliasTargetSlug = isAlias ? storedModels[catalogModel.id]?.alias_target?.slug : undefined;
    if (
      !aliasTargetSlug ||
      !listUnderAliasTarget(providerModelData, catalogModel, aliasTargetSlug)
    ) {
      virtualModels.push(toVirtualSnapshotModel(catalogModel, 'openrouter'));
    }
  }

  for (const { id, name, alias_target } of Object.values(storedModels)) {
    if (
      !isLatestAliasId(id) ||
      !alias_target ||
      snapshotModelIds.has(id) ||
      id.endsWith(':batch') ||
      unavailableModelIds.has(id)
    ) {
      continue;
    }
    listUnderAliasTarget(providerModelData, { id, name }, alias_target.slug);
  }

  for (const { model, inferenceRegions } of vercelRouters) {
    // A custom LLM can own a router's ID.
    if (unavailableModelIds.has(model.id) || snapshotModelIds.has(model.id)) continue;
    const snapshotModel = toVirtualSnapshotModel(model, 'vercel');
    if (snapshotModel.endpoint && inferenceRegions.length > 0) {
      snapshotModel.endpoint.vercel_inference_regions = inferenceRegions;
    }
    virtualModels.push(snapshotModel);
  }

  if (virtualModels.length > 0) {
    providerModelData.push({ provider: VIRTUAL_PROVIDER, models: virtualModels });
  }
}
