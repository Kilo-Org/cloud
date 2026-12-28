import { captureException } from '@sentry/nextjs';
import { formatPricePerToken } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing.constants';
import {
  getSnapshotModelVariantId,
  normalizeModelId,
} from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import {
  directByokEstimatePricing,
  getDirectByokProviderListings,
  listDirectByokCatalogModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import {
  getOpenRouterAliasTarget,
  type GatewayModelMap,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import type {
  NormalizedProvider,
  OpenRouterModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';

type SnapshotModelIndex = {
  byVariantId: Map<string, OpenRouterModel>;
  byNormalizedSlug: Map<string, OpenRouterModel>;
};

type AliasEntry = { aliasId: string; targetId: string };

function buildSnapshotModelIndex(providers: readonly NormalizedProvider[]): SnapshotModelIndex {
  const byVariantId = new Map<string, OpenRouterModel>();
  const byNormalizedSlug = new Map<string, OpenRouterModel>();
  for (const provider of providers) {
    for (const model of provider.models) {
      const variantId = getSnapshotModelVariantId(model);
      if (!byVariantId.has(variantId)) byVariantId.set(variantId, model);
      const normalizedId = normalizeModelId(model.slug);
      if (!byNormalizedSlug.has(normalizedId)) byNormalizedSlug.set(normalizedId, model);
    }
  }
  return { byVariantId, byNormalizedSlug };
}

function findSnapshotModel(
  index: SnapshotModelIndex,
  catalogModelId: string
): OpenRouterModel | undefined {
  const exact = index.byVariantId.get(catalogModelId);
  if (exact) return exact;
  if (catalogModelId.startsWith('~')) return undefined;
  return index.byNormalizedSlug.get(normalizeModelId(catalogModelId));
}

function getAliasEntries(storedModels: GatewayModelMap): AliasEntry[] {
  const entries: AliasEntry[] = [];
  for (const aliasId of Object.keys(storedModels)) {
    const targetId = getOpenRouterAliasTarget(storedModels, aliasId);
    if (targetId) entries.push({ aliasId, targetId });
  }
  return entries;
}

/**
 * The snapshot's latest aliases (`~vendor/family-latest`) whose target is among `models`, listed
 * like their target, as catalog-mode keys serve an alias by its target.
 */
function latestAliasModels(
  snapshotIndex: SnapshotModelIndex,
  aliasEntries: readonly AliasEntry[],
  models: readonly OpenRouterModel[]
): OpenRouterModel[] {
  const targetByVariantId = new Map<string, OpenRouterModel>();
  const listedSlugs = new Set<string>();
  for (const model of models) {
    const variantId = getSnapshotModelVariantId(model);
    if (!targetByVariantId.has(variantId)) targetByVariantId.set(variantId, model);
    listedSlugs.add(model.slug);
  }
  const aliasModels: OpenRouterModel[] = [];
  for (const { aliasId, targetId } of aliasEntries) {
    const target = targetByVariantId.get(targetId);
    if (!target) continue;
    const alias = findSnapshotModel(snapshotIndex, aliasId);
    if (!alias || listedSlugs.has(alias.slug)) continue;
    aliasModels.push({
      ...target,
      slug: alias.slug,
      name: alias.name,
      description: alias.description,
    });
  }
  return aliasModels;
}

/**
 * Appends the direct BYOK providers with their own listing as BYOK-only providers, with the catalog
 * models their keys serve in catalog mode and the latest aliases of those models, so provider
 * allow-lists can name them. Other direct BYOK providers serve under a provider the snapshot already
 * lists. A listing whose slug the snapshot already has, or that serves no snapshot model, is left
 * out.
 */
export async function injectDirectByokProviders(
  providers: readonly NormalizedProvider[],
  storedModels: GatewayModelMap
): Promise<NormalizedProvider[]> {
  const snapshotSlugs = new Set(providers.map(provider => provider.slug));
  const snapshotIndex = buildSnapshotModelIndex(providers);
  const aliasEntries = getAliasEntries(storedModels);
  const injected: NormalizedProvider[] = [];
  for (const listing of getDirectByokProviderListings()) {
    if (snapshotSlugs.has(listing.slug)) continue;
    let catalogModels;
    try {
      catalogModels = await listDirectByokCatalogModels(listing.slug);
    } catch (error) {
      // One provider's model list must not fail the whole sync; it reappears on the next one.
      captureException(error, {
        tags: { component: 'sync-providers-direct-byok' },
        extra: { provider: listing.slug },
      });
      continue;
    }
    const models: OpenRouterModel[] = [];
    for (const { catalogModelId, model: byokModel } of catalogModels) {
      const model = findSnapshotModel(snapshotIndex, catalogModelId);
      if (!model) continue;
      const shortRequestPricing = directByokEstimatePricing(listing.slug, byokModel)?.[0];
      models.push({
        ...model,
        // These rates estimate what the key owner pays the provider directly.
        endpoint: {
          provider_display_name: listing.displayName,
          variant: null,
          is_free: false,
          pricing: shortRequestPricing
            ? {
                prompt: formatPricePerToken(shortRequestPricing.input),
                completion: formatPricePerToken(shortRequestPricing.output),
              }
            : { prompt: '0', completion: '0' },
          data_policy: null,
        },
      });
    }
    if (models.length === 0) continue;
    models.push(...latestAliasModels(snapshotIndex, aliasEntries, models));
    models.sort((a, b) => a.name.localeCompare(b.name));
    injected.push({ ...listing, byokOnly: true, models });
  }
  return [...providers, ...injected];
}
