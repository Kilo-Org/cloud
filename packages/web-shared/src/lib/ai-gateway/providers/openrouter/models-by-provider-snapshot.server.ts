import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import {
  fetchLatestModelsByProviderSnapshotFromDb,
  MODELS_BY_PROVIDER_SNAPSHOT_TTL_MS,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import type { StoredModelsByProvider } from '@kilocode/db/schema-types';

/** Re-exported for callers that only need the shared snapshot TTL. */
export { MODELS_BY_PROVIDER_SNAPSHOT_TTL_MS };

/**
 * The latest catalog snapshot, or `null` when the table has no row. Shared by
 * both catalog handlers; each one derives its own response body from it.
 *
 * The cached value is the raw snapshot only. A per-caller subset, such as the
 * organization-filtered catalog, must never be written here.
 */
export const getModelsByProviderSnapshot = createCachedFetch<StoredModelsByProvider | null>(
  async () => {
    const snapshot = await fetchLatestModelsByProviderSnapshotFromDb();
    if (!snapshot) {
      // Throwing is how an absent row stays out of the TTL: `createCachedFetch`
      // reports the refresh, serves the default, and retries after its failure
      // backoff, so a catalog written moments later becomes visible within that
      // window instead of being pinned as `null` for the whole TTL.
      throw new Error('No models_by_provider snapshot row');
    }
    // The routing rules are not part of the public or organization-filtered catalog.
    const {
      openRouterDenyDataCollection: _restrictions,
      openRouterProvisionalProviders: _provisional,
      ...catalog
    } = snapshot;
    return catalog;
  },
  MODELS_BY_PROVIDER_SNAPSHOT_TTL_MS,
  null,
  { name: 'modelsByProviderSnapshot' }
);
