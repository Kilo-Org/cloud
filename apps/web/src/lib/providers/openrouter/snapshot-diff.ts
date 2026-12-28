import type { NormalizedOpenRouterResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { getKiloRouteProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';

export type SnapshotDiff = {
  /** Models added, removed, or offered by a different set of providers. */
  readonly changedModelIds: ReadonlySet<string>;
  /** The first snapshot serves as its own baseline, so both indexes are shared then. */
  readonly oldModelProvidersIndex: ReadonlyMap<string, ReadonlySet<string>>;
  readonly newModelProvidersIndex: ReadonlyMap<string, ReadonlySet<string>>;
};

/**
 * Only providers Kilo routes to count: a BYOK-only provider serves just the organization's own
 * catalog-mode keys, so its models are not a change in what the organization can use through Kilo.
 */
function buildModelProvidersIndex(
  snapshot: NormalizedOpenRouterResponse
): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const provider of getKiloRouteProviders(snapshot)) {
    for (const model of provider.models) {
      const normalizedModelId = normalizeModelId(model.slug);
      const existing = index.get(normalizedModelId);
      if (existing) {
        existing.add(provider.slug);
      } else {
        index.set(normalizedModelId, new Set([provider.slug]));
      }
    }
  }
  return index;
}

/** Compare provider sets once per sync. A first snapshot establishes the baseline silently. */
export function computeSnapshotDiff(
  oldSnapshot: NormalizedOpenRouterResponse | null,
  newSnapshot: NormalizedOpenRouterResponse
): SnapshotDiff {
  const newModelProvidersIndex = buildModelProvidersIndex(newSnapshot);
  const oldModelProvidersIndex = oldSnapshot
    ? buildModelProvidersIndex(oldSnapshot)
    : newModelProvidersIndex;
  const changedModelIds = new Set<string>();
  for (const [id, providers] of newModelProvidersIndex) {
    const previous = oldModelProvidersIndex.get(id);
    if (!previous || previous.size !== providers.size || !previous.isSubsetOf(providers)) {
      changedModelIds.add(id);
    }
  }
  for (const id of oldModelProvidersIndex.keys()) {
    if (!newModelProvidersIndex.has(id)) changedModelIds.add(id);
  }
  return { changedModelIds, oldModelProvidersIndex, newModelProvidersIndex };
}
