import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';

export type ProviderForSummaryCard = {
  slug: string;
  models: Array<{
    slug: string;
    endpoint?: unknown | null;
  }>;
};

export type SummarySnapshotProvider = ProviderForSummaryCard & {
  displayName: string;
};

export type SummarySnapshot = {
  providers: ReadonlyArray<SummarySnapshotProvider>;
};

export type SummaryAvailableModel = Pick<OpenRouterCatalogModel, 'id' | 'inference_provider_ids'>;

export type ProviderModelCount = {
  slug: string;
  displayName: string;
  modelCount: number;
};

export type ProvidersAndModelsSummary = {
  modelCount: number;
  providers: ProviderModelCount[];
  providersAvailable: boolean;
};

function normalizeProviderSlug(providerId: string): string {
  const trimmed = providerId.trim();
  const slashIndex = trimmed.indexOf('/');
  return (slashIndex >= 0 ? trimmed.slice(0, slashIndex) : trimmed).toLowerCase();
}

function normalizeModelSlug(modelId: string): string {
  const colonIndex = modelId.indexOf(':');
  return colonIndex >= 0 ? modelId.substring(0, colonIndex) : modelId;
}

/**
 * Group the member's eligible routes by provider. The snapshot lists all
 * endpoints, including providers that a group policy may exclude for one model
 * but allow for another.
 */
export function computeProviderSelectionsForSummaryCard(params: {
  openRouterProviders: ReadonlyArray<ProviderForSummaryCard>;
  availableModels: ReadonlyArray<SummaryAvailableModel>;
}): Array<{ slug: string; models: string[] }> {
  const modelsByProvider = new Map<string, Set<string>>();
  for (const model of params.availableModels) {
    for (const id of model.inference_provider_ids ?? []) {
      const slug = normalizeProviderSlug(id);
      const models = modelsByProvider.get(slug) ?? new Set<string>();
      models.add(normalizeModelSlug(model.id));
      modelsByProvider.set(slug, models);
    }
  }

  const selections: Array<{ slug: string; models: string[] }> = [];

  for (const provider of params.openRouterProviders) {
    const providerSlug = normalizeProviderSlug(provider.slug);
    const eligibleModels = modelsByProvider.get(providerSlug);
    if (!eligibleModels) continue;

    const availableModels = provider.models
      .filter(model => model.endpoint && eligibleModels.has(normalizeModelSlug(model.slug)))
      .map(model => model.slug);

    if (availableModels.length > 0) {
      selections.push({
        slug: providerSlug,
        models: availableModels,
      });
    }
  }

  return selections;
}

/**
 * Compute the compact dashboard summary from the cached provider snapshot and
 * the member's available models. An absent snapshot still reports the model
 * count while marking providers unavailable.
 */
export function summarizeProvidersAndModels(params: {
  snapshot: SummarySnapshot | null;
  availableModels: ReadonlyArray<SummaryAvailableModel>;
}): ProvidersAndModelsSummary {
  const { snapshot, availableModels } = params;
  if (!snapshot) {
    return {
      modelCount: availableModels.length,
      providers: [],
      providersAvailable: false,
    };
  }

  // Normalization is inlined in both loops below so the per-request summary
  // avoids a function call and intermediate array for every model it visits.
  const modelsByProvider = new Map<string, Set<string>>();
  for (let i = 0; i < availableModels.length; i++) {
    const model = availableModels[i];
    const providerIds = model.inference_provider_ids;
    if (!providerIds) continue;

    const rawModelId = model.id;
    const colonIndex = rawModelId.indexOf(':');
    const normalizedModelId = colonIndex >= 0 ? rawModelId.substring(0, colonIndex) : rawModelId;

    for (let j = 0; j < providerIds.length; j++) {
      const rawProviderId = providerIds[j];
      const trimmed = rawProviderId.trim();
      const slashIndex = trimmed.indexOf('/');
      const providerSlug = (slashIndex >= 0 ? trimmed.slice(0, slashIndex) : trimmed).toLowerCase();

      let eligibleModels = modelsByProvider.get(providerSlug);
      if (!eligibleModels) {
        eligibleModels = new Set<string>();
        modelsByProvider.set(providerSlug, eligibleModels);
      }
      eligibleModels.add(normalizedModelId);
    }
  }

  const displayNames = new Map<string, string>();
  const providers: ProviderModelCount[] = [];

  for (let i = 0; i < snapshot.providers.length; i++) {
    const provider = snapshot.providers[i];
    const rawSlug = provider.slug;
    const trimmed = rawSlug.trim();
    const slashIndex = trimmed.indexOf('/');
    const providerSlug = (slashIndex >= 0 ? trimmed.slice(0, slashIndex) : trimmed).toLowerCase();

    if (!displayNames.has(providerSlug)) {
      displayNames.set(providerSlug, provider.displayName);
    }

    const eligibleModels = modelsByProvider.get(providerSlug);
    if (!eligibleModels) continue;

    let modelCount = 0;
    const models = provider.models;
    for (let m = 0; m < models.length; m++) {
      const model = models[m];
      if (!model.endpoint) continue;

      const rawModelSlug = model.slug;
      if (eligibleModels.has(rawModelSlug)) {
        modelCount += 1;
        continue;
      }
      const colonIndex = rawModelSlug.indexOf(':');
      if (colonIndex >= 0 && eligibleModels.has(rawModelSlug.substring(0, colonIndex))) {
        modelCount += 1;
      }
    }

    if (modelCount > 0) {
      providers.push({
        slug: providerSlug,
        displayName: displayNames.get(providerSlug) ?? providerSlug,
        modelCount,
      });
    }
  }

  return {
    modelCount: availableModels.length,
    providers,
    providersAvailable: true,
  };
}
