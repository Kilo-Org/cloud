import { modelsByProvider } from '@kilocode/db/schema';
import {
  getOpenRouterAliasTarget,
  type GatewayModelMap,
  type GatewayModelWithEndpoints,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { getPartnerCustomLlmsById } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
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
import {
  getVercelModelIdOverrides,
  mapResolvedModelIdToVercel,
  type VercelModelIdOverrides,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { modelHasNoTraining } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/model-data-policy';
import type { NormalizedOpenRouterResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import { fromStoredModelsByProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/stored-catalog';
import type { StoredModelsByProvider } from '@kilocode/db/schema-types';
import { desc } from 'drizzle-orm';

export type ModelIdToProviderSlugsIndex = ReadonlyMap<string, ReadonlySet<string>>;

export type ModelNonTrainingProviderSlugsIndex = ReadonlyMap<string, ReadonlySet<string>>;

const EMPTY_SLUG_INDEX: ModelIdToProviderSlugsIndex = new Map();
const EMPTY_NON_TRAINING_SLUG_INDEX: ModelNonTrainingProviderSlugsIndex = new Map();
const EMPTY_DATA_COLLECTION_REQUIRED_MODEL_IDS: ReadonlySet<string> = new Set();

type ProviderIndexCacheState = {
  expiresAtMs: number;
  index: ModelIdToProviderSlugsIndex;
  modelNonTrainingProviderSlugs: ModelNonTrainingProviderSlugsIndex;
  dataCollectionRequiredModelIds: ReadonlySet<string>;
};

export type FetchModelsByProviderSnapshot = () => Promise<NormalizedOpenRouterResponse | undefined>;

export type ProviderIndexLoaderOptions = {
  fetchSnapshot: FetchModelsByProviderSnapshot;
  fetchOpenRouterModels: () => Promise<GatewayModelMap>;
  fetchVercelModels: () => Promise<GatewayModelMap>;
  fetchVercelModelIdOverrides?: () => Promise<VercelModelIdOverrides>;
  fetchPartners?: typeof getPartnerCustomLlmsById;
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
 * no prompt training. Models present in the snapshot with no non-training providers
 * have an empty set, distinguishing them from unindexed models.
 *
 * Snapshot retention describes all routes together. An offering without `zdr` may still have a
 * ZDR-capable route, so enforce ZDR at the gateway rather than filtering on the snapshot's `zdr`.
 */
export function buildModelNonTrainingProviderSlugsIndex(
  snapshot: NormalizedOpenRouterResponse
): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const provider of getKiloRouteProviders(snapshot)) {
    const providerSlug = normalizeInferenceProviderId(provider.slug);
    for (const model of provider.models) {
      const modelId = getSnapshotModelVariantId(model);
      let slugs = index.get(modelId);
      if (!slugs) {
        slugs = new Set();
        index.set(modelId, slugs);
      }
      if (modelHasNoTraining(model, provider.dataPolicy.noTraining)) {
        slugs.add(providerSlug);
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
  const nonTrainingIndex = buildModelNonTrainingProviderSlugsIndex(snapshot);
  return new Set(
    [...nonTrainingIndex].filter(([, slugs]) => slugs.size === 0).map(([modelId]) => modelId)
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

        // A failed read retries on the next call so an empty data-collection
        // set does not stick for the TTL; callers fall back to best-effort
        // checks. Reuse the empty collections so callers that memoize on input
        // identity see a stable value while the snapshot stays unreadable.
        if (!snapshot) {
          return {
            expiresAtMs: options.nowMs(),
            index: EMPTY_SLUG_INDEX,
            modelNonTrainingProviderSlugs: EMPTY_NON_TRAINING_SLUG_INDEX,
            dataCollectionRequiredModelIds: EMPTY_DATA_COLLECTION_REQUIRED_MODEL_IDS,
          };
        }
        const modelNonTrainingProviderSlugs = buildModelNonTrainingProviderSlugsIndex(snapshot);
        return {
          expiresAtMs: options.nowMs() + options.ttlMs,
          index: buildModelIdToProviderSlugsIndex(snapshot),
          modelNonTrainingProviderSlugs,
          dataCollectionRequiredModelIds: new Set(
            [...modelNonTrainingProviderSlugs]
              .filter(([, slugs]) => slugs.size === 0)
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

  async function getModelNonTrainingProviderSlugsIndex(): Promise<ModelNonTrainingProviderSlugsIndex> {
    return (await loadState()).modelNonTrainingProviderSlugs;
  }

  async function getProviderSlugsForModels(
    modelIds: readonly string[]
  ): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
    const fetchVercelModelIdOverrides =
      options.fetchVercelModelIdOverrides ?? getVercelModelIdOverrides;
    const fetchPartners = options.fetchPartners ?? getPartnerCustomLlmsById;
    const [index, storedModels, vercelModels, vercelModelIdOverrides, partners] = await Promise.all(
      [
        loadIndex(),
        options.fetchOpenRouterModels(),
        options.fetchVercelModels(),
        fetchVercelModelIdOverrides(),
        fetchPartners(),
      ]
    );
    const providersByModel = new Map<string, ReadonlySet<string>>();
    for (const modelId of modelIds) {
      if (providersByModel.has(modelId)) continue;
      const snapshotProviderSlugs = index.get(normalizeModelId(modelId));
      if (!snapshotProviderSlugs) {
        providersByModel.set(modelId, new Set());
        continue;
      }
      // Alias rows may have no endpoint tags. Narrow the family using the exact pinned variant.
      const aliasTargetId = getOpenRouterAliasTarget(storedModels, modelId);
      const servedModelId = aliasTargetId ?? modelId;
      const vercelModelId = mapResolvedModelIdToVercel(servedModelId, vercelModelIdOverrides);
      // Gateway endpoint metadata never names a partner, which Kilo calls directly.
      const partnerProviderSlug = partners.get(servedModelId.toLowerCase())?.definition.partner
        .inference_provider;
      const openRouterProviderSlugs = narrowProviderSlugsToVariant(
        snapshotProviderSlugs,
        storedModels[servedModelId]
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
              slug === partnerProviderSlug ||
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
    getModelNonTrainingProviderSlugsIndex,
  };
}

/** Convert with `fromStoredModelsByProvider` before reading a data policy. */
export async function fetchLatestModelsByProviderSnapshotFromDb(): Promise<
  StoredModelsByProvider | undefined
> {
  const result = await readDb
    .select({ data: modelsByProvider.data })
    .from(modelsByProvider)
    .orderBy(desc(modelsByProvider.id))
    .limit(1);

  return result[0]?.data;
}

/**
 * The catalog snapshot served by `/api/v1/models-by-provider` and
 * `/api/v1/providers` is cached for ten minutes.
 */
export const MODELS_BY_PROVIDER_SNAPSHOT_TTL_MS = 600_000;

/**
 * Policy and privacy lookups refresh every 30 seconds so provider allow lists
 * and data-policy decisions follow a snapshot publication promptly.
 */
const MODELS_BY_PROVIDER_INDEX_TTL_MS = 30_000;

const defaultLoader = createModelsByProviderIndexLoader({
  fetchSnapshot: async () => {
    const snapshot = await fetchLatestModelsByProviderSnapshotFromDb();
    return snapshot && fromStoredModelsByProvider(snapshot);
  },
  fetchOpenRouterModels: getOpenRouterModelsMetadataFromDatabase,
  fetchVercelModels: getVercelModelsMetadataFromDatabase,
  ttlMs: MODELS_BY_PROVIDER_INDEX_TTL_MS,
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

export async function getModelNonTrainingProviderSlugsIndex(): Promise<ModelNonTrainingProviderSlugsIndex> {
  return defaultLoader.getModelNonTrainingProviderSlugsIndex();
}
