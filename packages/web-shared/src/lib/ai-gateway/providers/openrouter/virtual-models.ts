import {
  getSnapshotModelVariantId,
  normalizeModelId,
} from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import type {
  OpenRouterModel as SnapshotModel,
  OpenRouterProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import type { GatewayModelMap } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';

/**
 * Snapshot home for gateway models that no inference provider lists, such as
 * `openrouter/auto` or `typesafe/jev-router`. Routers pick the concrete model
 * and provider per request, so they have no provider of their own.
 */
export const VIRTUAL_PROVIDER = {
  name: 'Virtual',
  displayName: 'Virtual',
  slug: 'virtual',
  // A placeholder, not a claim: routers pick a provider per request. Screens show the policy as
  // unknown (`getOfferingDataPolicy`), and dispatch enforces privacy settings.
  dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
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

function toVirtualSnapshotModel(model: OpenRouterCatalogModel): SnapshotModel {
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
      openrouter_required: true,
      ...(variant && { variant }),
      is_free: isFree,
      pricing: { prompt, completion },
      ...(isFree && { data_policy: { training: true, retainsPrompts: true } }),
    },
  };
}

/**
 * Adds gateway catalog models that are missing from every provider's model
 * list. A latest alias (`~vendor/family-latest`) is listed under each provider
 * that serves its alias target, so provider allow lists and routing treat it
 * like the target. Anything else goes to `VIRTUAL_PROVIDER`.
 */
export function injectVirtualModels(params: {
  providerModelData: ProviderModels;
  catalogModels: OpenRouterCatalogModel[];
  storedModels: GatewayModelMap;
  unavailableModelIds: ReadonlySet<string>;
}): void {
  const { providerModelData, catalogModels, storedModels, unavailableModelIds } = params;
  const snapshotModelIds = new Set(
    providerModelData.flatMap(({ models }) => models.map(snapshotModelKey))
  );
  const virtualModels: SnapshotModel[] = [];

  for (const catalogModel of catalogModels) {
    const modelId = normalizeModelId(catalogModel.id);
    const isAlias = catalogModel.id.startsWith('~');
    const snapshotId = isAlias ? catalogModel.id : modelId;
    if (
      snapshotModelIds.has(snapshotId) ||
      catalogModel.id.endsWith(':batch') ||
      unavailableModelIds.has(catalogModel.id)
    ) {
      continue;
    }
    snapshotModelIds.add(snapshotId);

    const aliasTargetSlug = isAlias ? storedModels[catalogModel.id]?.alias_target?.slug : undefined;
    let isListedUnderAliasTarget = false;
    if (aliasTargetSlug) {
      const variant = catalogModel.id.slice(modelId.length + 1);
      for (const { models } of providerModelData) {
        const target = models.find(model => getSnapshotModelVariantId(model) === aliasTargetSlug);
        if (!target) continue;
        models.push({
          ...target,
          slug: modelId,
          name: catalogModel.name,
          description: catalogModel.description,
          // Policy enrichment mutates endpoints. Keep each alias independent of its target.
          endpoint: target.endpoint
            ? { ...target.endpoint, variant: variant || null }
            : target.endpoint,
        });
        isListedUnderAliasTarget = true;
      }
    }

    if (!isListedUnderAliasTarget) {
      virtualModels.push(toVirtualSnapshotModel(catalogModel));
    }
  }

  if (virtualModels.length > 0) {
    providerModelData.push({ provider: VIRTUAL_PROVIDER, models: virtualModels });
  }
}
