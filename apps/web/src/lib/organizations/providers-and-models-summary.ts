import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { providerDisplayNames } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/provider-display-names';
import type { ProviderSelection } from '@/components/models/util';

export type ProviderForSummaryCard = {
  slug: string;
  displayName?: string;
  models: ReadonlyArray<{
    slug: string;
    endpoint?: unknown | null;
  }>;
};

export type ProvidersAndModelsSnapshot = {
  providers: ReadonlyArray<ProviderForSummaryCard & { displayName: string }>;
} | null;

export type ProviderSummary = {
  slug: string;
  displayName: string;
  modelCount: number;
};

export type ProvidersAndModelsSummary = {
  modelCount: number;
  providersUnavailable: boolean;
  providers: ProviderSummary[];
};

/**
 * Group the member's eligible routes by provider. The snapshot lists all
 * endpoints, including providers that a group policy may exclude for one model
 * but allow for another.
 */
export function computeProviderSelectionsForSummaryCard(params: {
  openRouterProviders: ReadonlyArray<ProviderForSummaryCard>;
  availableModels: ReadonlyArray<Pick<OpenRouterCatalogModel, 'id' | 'inference_provider_ids'>>;
}): ProviderSelection[] {
  const modelsByProvider = new Map<string, Set<string>>();
  for (const model of params.availableModels) {
    for (const id of model.inference_provider_ids ?? []) {
      const slug = normalizeInferenceProviderId(id);
      const models = modelsByProvider.get(slug) ?? new Set<string>();
      models.add(normalizeModelId(model.id));
      modelsByProvider.set(slug, models);
    }
  }

  const selections: ProviderSelection[] = [];
  const selectionsBySlug = new Map<
    string,
    { selection: ProviderSelection; modelSlugs: Set<string> }
  >();

  for (const provider of params.openRouterProviders) {
    const providerSlug = normalizeInferenceProviderId(provider.slug);
    const eligibleModels = modelsByProvider.get(providerSlug);
    if (!eligibleModels) continue;

    const availableModels = provider.models
      .filter(model => model.endpoint && eligibleModels.has(normalizeModelId(model.slug)))
      .map(model => model.slug);

    if (availableModels.length === 0) continue;

    const existing = selectionsBySlug.get(providerSlug);
    if (existing) {
      for (const modelSlug of availableModels) {
        if (!existing.modelSlugs.has(modelSlug)) {
          existing.modelSlugs.add(modelSlug);
          existing.selection.models.push(modelSlug);
        }
      }
    } else {
      const selection: ProviderSelection = {
        slug: providerSlug,
        models: availableModels,
      };
      selectionsBySlug.set(providerSlug, {
        selection,
        modelSlugs: new Set(availableModels),
      });
      selections.push(selection);
    }
  }

  return selections;
}

/**
 * A compact, dashboard-ready summary of the member's available models and the
 * providers that serve them. Only the display fields the card renders are
 * returned, so the browser never downloads or validates the full catalog.
 */
export function computeProvidersAndModelsSummary(params: {
  snapshot: ProvidersAndModelsSnapshot;
  availableModels: ReadonlyArray<Pick<OpenRouterCatalogModel, 'id' | 'inference_provider_ids'>>;
}): ProvidersAndModelsSummary {
  const { snapshot, availableModels } = params;
  const modelCount = availableModels.length;

  if (!snapshot) {
    return { modelCount, providersUnavailable: true, providers: [] };
  }

  const displayNames = new Map(
    providerDisplayNames(snapshot).map(name => [name.slug, name.displayName])
  );
  const selections = computeProviderSelectionsForSummaryCard({
    openRouterProviders: snapshot.providers,
    availableModels,
  });

  const providers = selections
    .map(selection => ({
      slug: selection.slug,
      displayName: displayNames.get(selection.slug) || selection.slug,
      modelCount: selection.models.length,
    }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));

  return { modelCount, providersUnavailable: false, providers };
}
