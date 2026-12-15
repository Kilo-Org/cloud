import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import {
  normalizeInferenceProviderId,
  normalizeInferenceProviderIds,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';

export type OpenRouterModelSlugSnapshot = {
  slug: string;
};

export type OpenRouterProviderModelsSnapshot = Array<{
  slug: string;
  models: Array<{
    slug: string;
    endpoint?: unknown;
  }>;
}>;

export function sortUniqueStrings(values: ReadonlyArray<string>): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

export function uniqueStrings(values: ReadonlyArray<string>): string[] {
  return [...new Set(values)];
}

export function stringListsEqual(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function canonicalizeProviderAllowList(raw: ReadonlyArray<string> | undefined): string[] {
  if (!raw) return [];
  return sortUniqueStrings(normalizeInferenceProviderIds(raw));
}

export function deriveProviderAllowListFromLegacyDenyList(
  providerDenyList: ReadonlyArray<string> | undefined,
  allProviderSlugsWithEndpoints: ReadonlyArray<string>
): string[] {
  const denied = new Set(
    (providerDenyList ?? []).map(entry => normalizeInferenceProviderId(entry))
  );
  return sortUniqueStrings(allProviderSlugsWithEndpoints.filter(slug => !denied.has(slug)));
}

export function buildModelProvidersIndex(
  openRouterProviders: OpenRouterProviderModelsSnapshot
): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const provider of openRouterProviders) {
    for (const model of provider.models) {
      if (!model.endpoint) continue;
      const normalizedModelId = normalizeModelId(model.slug);
      const providerSlug = normalizeInferenceProviderId(provider.slug);
      const existing = index.get(normalizedModelId);
      if (existing) {
        existing.add(providerSlug);
      } else {
        index.set(normalizedModelId, new Set([providerSlug]));
      }
    }
  }
  return index;
}

export function computeAllProviderSlugsWithEndpoints(
  openRouterProviders: OpenRouterProviderModelsSnapshot
): string[] {
  return sortUniqueStrings(
    openRouterProviders
      .filter(provider => provider.models.some(model => model.endpoint))
      .map(provider => normalizeInferenceProviderId(provider.slug))
  );
}

export function computeEnabledProviderSlugs(
  draftProviderAllowList: ReadonlyArray<string>,
  allProviderSlugsWithEndpoints: ReadonlyArray<string>
): Set<string> {
  const known = new Set(
    allProviderSlugsWithEndpoints.map(slug => normalizeInferenceProviderId(slug))
  );
  return new Set(
    draftProviderAllowList
      .map(slug => normalizeInferenceProviderId(slug))
      .filter(slug => known.has(slug))
  );
}

export function computeAllModelIds(
  openRouterModels: ReadonlyArray<OpenRouterModelSlugSnapshot>
): string[] {
  const ids: string[] = [];
  for (const model of openRouterModels) {
    const normalizedModelId = normalizeModelId(model.slug);
    ids.push(normalizedModelId);
  }
  return sortUniqueStrings(ids);
}

export function toggleProviderEnabled(params: {
  providerSlug: string;
  nextEnabled: boolean;
  draftProviderAllowList: ReadonlyArray<string>;
}): string[] {
  const { providerSlug, nextEnabled, draftProviderAllowList } = params;
  const canonicalSlug = normalizeInferenceProviderId(providerSlug);
  const allowed = new Set(draftProviderAllowList.map(entry => normalizeInferenceProviderId(entry)));
  if (nextEnabled) {
    allowed.add(canonicalSlug);
    return sortUniqueStrings([...allowed]);
  }
  allowed.delete(canonicalSlug);
  return sortUniqueStrings([...allowed]);
}
