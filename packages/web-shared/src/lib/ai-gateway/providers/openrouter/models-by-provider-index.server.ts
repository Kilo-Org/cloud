import { modelsByProvider } from '@kilocode/db/schema';
import type {
  GatewayModelMap,
  GatewayModelWithEndpoints,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  getSnapshotModelVariantId,
  normalizeModelId,
} from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  normalizeInferenceProviderId,
  normalizeVercelInferenceProviderIdForRouting,
  openRouterToVercelInferenceProviderId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { mapModelIdToVercel } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import {
  modelRetainsPrompts,
  modelTrains,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/model-data-policy';
import type { NormalizedOpenRouterResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import { desc } from 'drizzle-orm';

export type ModelIdToProviderSlugsIndex = ReadonlyMap<string, ReadonlySet<string>>;

export type ModelPrivacyProviderSlugs = {
  /** Kilo-route provider slugs that serve the model without prompt training. */
  nonTraining: ReadonlySet<string>;
  /** Kilo-route provider slugs that serve the model with ZDR (no training and no prompt retention). */
  zdr: ReadonlySet<string>;
};

export type ModelPrivacyProviderSlugsIndex = ReadonlyMap<string, ModelPrivacyProviderSlugs>;

type ProviderIndexCacheState = {
  expiresAtMs: number;
  index: ModelIdToProviderSlugsIndex;
  modelPrivacyProviderSlugs: ModelPrivacyProviderSlugsIndex;
  dataCollectionRequiredModelIds: ReadonlySet<string>;
};

export type FetchModelsByProviderSnapshot = () => Promise<NormalizedOpenRouterResponse | undefined>;

export type ProviderIndexLoaderOptions = {
  fetchSnapshot: FetchModelsByProviderSnapshot;
  fetchOpenRouterModels: () => Promise<GatewayModelMap>;
  fetchVercelModels: () => Promise<GatewayModelMap>;
  ttlMs: number;
  nowMs: () => number;
};

/**
 * Provider slugs that serve one exact model variant, derived from the gateway
 * endpoint metadata stored in the metadata cache. Endpoint tags have the shape
 * `<provider-slug>[/<quantization>]`, so their prefix lives in the same slug
 * namespace as provider allow lists and `provider.only` routing.
 */
export function getEndpointProviderSlugs(model: GatewayModelWithEndpoints): Set<string> {
  return new Set(
    model.endpoints.flatMap(endpoint =>
      endpoint.tag ? [normalizeInferenceProviderId(endpoint.tag)] : []
    )
  );
}

/**
 * The providers-by-model snapshot collapses variants such as `x/y` and
 * `x/y:free` onto one entry, so each variant inherits providers that only serve
 * its sibling. When endpoint metadata exists for the exact variant, keep only
 * the snapshot providers that actually serve it. Ids without such metadata, and
 * variants whose endpoints cannot be matched to any snapshot provider, keep the
 * collapsed provider set so behaviour degrades to the current one instead of
 * hiding a model that may work.
 */
export function narrowProviderSlugsToVariant(
  snapshotProviderSlugs: ReadonlySet<string>,
  variantModel: GatewayModelWithEndpoints | undefined
): ReadonlySet<string> {
  if (!variantModel) return snapshotProviderSlugs;
  const variantProviderSlugs = getEndpointProviderSlugs(variantModel);
  if (variantProviderSlugs.size === 0) return snapshotProviderSlugs;
  const narrowed = new Set(
    [...snapshotProviderSlugs].filter(slug => variantProviderSlugs.has(slug))
  );
  return narrowed.size > 0 ? narrowed : snapshotProviderSlugs;
}

/**
 * The snapshot providers Kilo's own routes can use. BYOK-only providers serve only an
 * organization's own catalog-mode keys, which are decided per key provider instead (see
 * `isModelAllowedForProviderKey`).
 */
export function getKiloRouteProviders(
  snapshot: NormalizedOpenRouterResponse
): NormalizedOpenRouterResponse['providers'] {
  return snapshot.providers.filter(provider => !provider.byokOnly);
}

export function buildModelIdToProviderSlugsIndex(
  snapshot: NormalizedOpenRouterResponse
): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();

  for (const provider of getKiloRouteProviders(snapshot)) {
    // Snapshot slugs are stored verbatim, so index the canonical slug that
    // provider allow lists and routing ids are compared against.
    const providerSlug = normalizeInferenceProviderId(provider.slug);
    for (const model of provider.models) {
      const normalizedModelId = normalizeModelId(model.slug);
      const existing = index.get(normalizedModelId);

      if (existing) {
        existing.add(providerSlug);
        continue;
      }

      index.set(normalizedModelId, new Set([providerSlug]));
    }
  }

  return index;
}

/**
 * Per exact gateway model variant id, the Kilo-route provider slugs that guarantee
 * no prompt training and zero data retention. Models present in the snapshot with no
 * compliant providers have an empty set, distinguishing them from unindexed models.
 */
export function buildModelPrivacyProviderSlugsIndex(
  snapshot: NormalizedOpenRouterResponse
): Map<string, ModelPrivacyProviderSlugs> {
  const index = new Map<string, { nonTraining: Set<string>; zdr: Set<string> }>();
  for (const provider of getKiloRouteProviders(snapshot)) {
    const providerSlug = normalizeInferenceProviderId(provider.slug);
    for (const model of provider.models) {
      const modelId = getSnapshotModelVariantId(model);
      let entry = index.get(modelId);
      if (!entry) {
        entry = { nonTraining: new Set(), zdr: new Set() };
        index.set(modelId, entry);
      }
      const trains = modelTrains(model, provider.dataPolicy.training);
      const retains = modelRetainsPrompts(model, provider.dataPolicy.retainsPrompts);
      if (!trains) {
        entry.nonTraining.add(providerSlug);
        if (!retains) entry.zdr.add(providerSlug);
      }
    }
  }
  return index;
}

/**
 * Exact gateway model ids that every snapshot provider may train on. A request
 * that denies data collection has no endpoint to route these to.
 */
export function buildDataCollectionRequiredModelIds(
  snapshot: NormalizedOpenRouterResponse
): Set<string> {
  const privacyIndex = buildModelPrivacyProviderSlugsIndex(snapshot);
  return new Set(
    [...privacyIndex]
      .filter(([, slugs]) => slugs.nonTraining.size === 0)
      .map(([modelId]) => modelId)
  );
}

export function createModelsByProviderIndexLoader(options: ProviderIndexLoaderOptions) {
  let cache: ProviderIndexCacheState | undefined;
  let inFlight: Promise<ProviderIndexCacheState> | undefined;

  async function loadState(): Promise<ProviderIndexCacheState> {
    const now = options.nowMs();
    if (cache && cache.expiresAtMs > now) {
      return cache;
    }

    if (inFlight) {
      return await inFlight;
    }

    inFlight = (async (): Promise<ProviderIndexCacheState> => {
      try {
        const snapshot = await options.fetchSnapshot().catch(() => undefined);

        const modelPrivacyProviderSlugs = snapshot
          ? buildModelPrivacyProviderSlugsIndex(snapshot)
          : new Map<string, ModelPrivacyProviderSlugs>();
        return {
          // A failed read retries on the next call so an empty data-collection
          // set does not stick for the TTL; callers fall back to best-effort checks.
          expiresAtMs: snapshot ? options.nowMs() + options.ttlMs : options.nowMs(),
          index: snapshot ? buildModelIdToProviderSlugsIndex(snapshot) : new Map(),
          modelPrivacyProviderSlugs,
          dataCollectionRequiredModelIds: new Set(
            [...modelPrivacyProviderSlugs]
              .filter(([, slugs]) => slugs.nonTraining.size === 0)
              .map(([modelId]) => modelId)
          ),
        };
      } finally {
        inFlight = undefined;
      }
    })();

    cache = await inFlight;
    return cache;
  }

  async function loadIndex(): Promise<ModelIdToProviderSlugsIndex> {
    return (await loadState()).index;
  }

  async function getDataCollectionRequiredModelIds(): Promise<ReadonlySet<string>> {
    return (await loadState()).dataCollectionRequiredModelIds;
  }

  async function getModelPrivacyProviderSlugsIndex(): Promise<ModelPrivacyProviderSlugsIndex> {
    return (await loadState()).modelPrivacyProviderSlugs;
  }

  async function getProviderSlugsForModels(
    modelIds: readonly string[]
  ): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
    const modelIdsToResolve = [...new Set(modelIds)];
    const [index, storedModels, vercelModels, vercelIdEntries] = await Promise.all([
      loadIndex(),
      options.fetchOpenRouterModels(),
      options.fetchVercelModels(),
      Promise.all(
        modelIdsToResolve.map(async (modelId): Promise<readonly [string, string]> => {
          return [modelId, await mapModelIdToVercel(modelId)];
        })
      ),
    ]);
    // Every id resolves in the batch above, so the loop body below is synchronous.
    const vercelIdByModel: ReadonlyMap<string, string> = new Map(vercelIdEntries);
    const providersByModel = new Map<string, ReadonlySet<string>>();
    for (const [modelId, vercelModelId] of vercelIdByModel) {
      const snapshotProviderSlugs = index.get(normalizeModelId(modelId));
      if (!snapshotProviderSlugs) {
        providersByModel.set(modelId, new Set());
        continue;
      }
      const openRouterProviderSlugs = narrowProviderSlugsToVariant(
        snapshotProviderSlugs,
        storedModels[modelId]
      );
      const vercelModel = vercelModels[vercelModelId];
      const vercelProviders = new Set(
        vercelModel?.endpoints.map(endpoint =>
          normalizeVercelInferenceProviderIdForRouting(endpoint.provider_name ?? endpoint.tag)
        )
      );
      providersByModel.set(
        modelId,
        new Set(
          [...snapshotProviderSlugs].filter(
            slug =>
              openRouterProviderSlugs.has(slug) ||
              vercelProviders.has(openRouterToVercelInferenceProviderId(slug))
          )
        )
      );
    }
    return providersByModel;
  }

  /**
   * Providers that can serve `modelId`. Accepts variant-suffixed ids such as
   * `x/y:free`; see `narrowProviderSlugsToVariant`.
   */
  async function getProviderSlugsForModel(modelId: string): Promise<ReadonlySet<string>> {
    return (await getProviderSlugsForModels([modelId])).get(modelId) ?? new Set();
  }

  return {
    getIndex: loadIndex,
    getProviderSlugsForModel,
    getProviderSlugsForModels,
    getDataCollectionRequiredModelIds,
    getModelPrivacyProviderSlugsIndex,
  };
}

export async function fetchLatestModelsByProviderSnapshotFromDb(): Promise<
  NormalizedOpenRouterResponse | undefined
> {
  const result = await readDb
    .select({ data: modelsByProvider.data })
    .from(modelsByProvider)
    .orderBy(desc(modelsByProvider.id))
    .limit(1);

  return result[0]?.data;
}

const DEFAULT_TTL_MS = 30_000;

const defaultLoader = createModelsByProviderIndexLoader({
  fetchSnapshot: fetchLatestModelsByProviderSnapshotFromDb,
  fetchOpenRouterModels: getOpenRouterModelsMetadataFromDatabase,
  fetchVercelModels: getVercelModelsMetadataFromDatabase,
  ttlMs: DEFAULT_TTL_MS,
  nowMs: () => Date.now(),
});

export async function getProviderSlugsForModel(modelId: string): Promise<ReadonlySet<string>> {
  return defaultLoader.getProviderSlugsForModel(modelId);
}

export async function getProviderSlugsForModels(
  modelIds: readonly string[]
): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  return defaultLoader.getProviderSlugsForModels(modelIds);
}

export async function getModelIdToProviderSlugsIndex(): Promise<ModelIdToProviderSlugsIndex> {
  return defaultLoader.getIndex();
}

export async function getDataCollectionRequiredModelIds(): Promise<ReadonlySet<string>> {
  return defaultLoader.getDataCollectionRequiredModelIds();
}

export async function getModelPrivacyProviderSlugsIndex(): Promise<ModelPrivacyProviderSlugsIndex> {
  return defaultLoader.getModelPrivacyProviderSlugsIndex();
}
