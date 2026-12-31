import {
  OrganizationDataRegionSchema,
  type Endpoint,
  type OrganizationDataRegion,
} from '@kilocode/db/schema-types';
import {
  createCachedFetch,
  readCachedWithSource,
  type CachedFetchGetter,
  type CachedFetchResult,
} from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import {
  isOpenRouterChatOutput,
  isOpenRouterSystemOneOutput,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/output-modalities';
import {
  formatModelIds,
  getOpenRouterAliasTarget,
  isLatestAliasId,
  joinGatewayModelEndpoints,
  openRouterGatewayModelsSource,
  readStoredGatewayModels,
  retainPreviousEntries,
  vercelGatewayModelsSource,
  type GatewayModelsSource,
  type GatewayModelMap,
  type GatewayModelWithEndpoints,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import {
  applyLatestAliasTargets,
  getLatestAliasTargets,
  type LatestAliasTargets,
} from '@kilocode/web-shared/lib/ai-gateway/providers/latest-alias-targets';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';

const TTL_MS = 300_000;

/**
 * Unlike sync-providers, the request path never fetches upstream: a listed model whose endpoints
 * are not stored yet keeps its previous entry, or is left out until the refresh job stores them. A
 * list or joined catalog that looks truncated throws, so callers keep the last good map.
 */
function createGatewayModelsFetcher(gateway: Provider, source: GatewayModelsSource, name: string) {
  let previous: GatewayModelMap = {};
  return createCachedFetch<GatewayModelMap>(
    async () => {
      const stored = await readStoredGatewayModels(gateway, source, readDb);
      if (!stored) {
        console.debug(`[getGatewayModels] no ${name} models found in the database`);
        throw new Error(`No stored ${name} gateway models found`);
      }
      const joined = joinGatewayModelEndpoints(gateway, stored);
      if (joined.withoutStoredEndpoints.length > 0) {
        warnExceptInTest(
          `[getGatewayModels] ${joined.withoutStoredEndpoints.length} ${name} models have no usable stored endpoints: ${formatModelIds(joined.withoutStoredEndpoints)}`
        );
      }
      previous = retainPreviousEntries(joined, previous);
      return previous;
    },
    TTL_MS,
    {},
    { name: `gatewayModels[${gateway.type}]` }
  );
}

export const getVercelModelsMetadataFromDatabase = createGatewayModelsFetcher(
  VERCEL_AI_GATEWAY,
  vercelGatewayModelsSource,
  'Vercel'
);

// Pins can recover before the catalog refreshes. Derive the map from both snapshots without
// adding a TTL of its own, just like the model-id projections below.
function withAliasTargets(
  fetchModels: CachedFetchGetter<GatewayModelMap>,
  fetchTargets: CachedFetchGetter<LatestAliasTargets>
): CachedFetchGetter<GatewayModelMap> {
  const byCatalog = new WeakMap<
    GatewayModelMap,
    { targets: LatestAliasTargets; value: GatewayModelMap }
  >();

  async function getWithSource(): Promise<CachedFetchResult<GatewayModelMap>> {
    const [models, targets] = await Promise.all([
      readCachedWithSource(fetchModels),
      readCachedWithSource(fetchTargets),
    ]);
    const cached = byCatalog.get(models.value);
    const coldDefault = models.coldDefault || targets.coldDefault;
    if (cached?.targets === targets.value) return { value: cached.value, coldDefault };

    const value = applyLatestAliasTargets(models.value, targets.value);
    byCatalog.set(models.value, { targets: targets.value, value });
    return { value, coldDefault };
  }

  const get: CachedFetchGetter<GatewayModelMap> = async () => (await getWithSource()).value;
  get.getWithSource = getWithSource;
  return get;
}

export const getOpenRouterModelsMetadataFromDatabase = withAliasTargets(
  createGatewayModelsFetcher(OPENROUTER, openRouterGatewayModelsSource, 'OpenRouter'),
  getLatestAliasTargets
);

export async function resolveOpenRouterModelAlias(modelId: string): Promise<string> {
  if (!isLatestAliasId(modelId)) {
    return modelId;
  }

  const models = await getOpenRouterModelsMetadataFromDatabase();
  return getOpenRouterAliasTarget(models, modelId) ?? modelId;
}

/** The ids of Vercel language models, including those with no endpoints. */
export function getVercelLanguageModelIds(models: GatewayModelMap): string[] {
  return Object.values(models)
    .filter(model => model.type === 'language')
    .map(model => model.id);
}

/**
 * OpenRouter chat candidates, including models with no endpoints. Vercel rejects
 * image models on its chat APIs, so this is OpenRouter-only.
 */
export function getOpenRouterChatModelIds(models: GatewayModelMap): string[] {
  return Object.values(models)
    .filter(model => model.architecture?.output_modalities.some(isOpenRouterChatOutput))
    .map(model => model.id);
}

/**
 * The ids of System One models, including `:free` variants and `~` aliases.
 * Vercel types them as `evaluation`; OpenRouter models output `decisions`.
 */
export function getSystemOneModelIds(models: GatewayModelMap): string[] {
  return Object.values(models)
    .filter(
      model =>
        model.type === 'evaluation' ||
        model.architecture?.output_modalities.some(isOpenRouterSystemOneOutput)
    )
    .map(model => model.id);
}

export function extractVercelInferenceProviderIdsFromModel(
  model: GatewayModelWithEndpoints
): string[] {
  return [
    ...new Set(
      model.endpoints.map(endpoint => endpoint.provider_name).filter(p => p !== undefined)
    ),
  ];
}

/**
 * Inference provider ids per model id, projected once from the cached Vercel metadata map. Nothing
 * is keyed by the queried id, so the retained set is bounded by the catalog rather than by lookups.
 */
function projectVercelInferenceProviderIds(models: GatewayModelMap): ReadonlyMap<string, string[]> {
  return new Map(
    Object.entries(models).map(([modelId, model]) => [
      modelId,
      extractVercelInferenceProviderIdsFromModel(model),
    ])
  );
}

// The cached metadata map is a new object per refresh and is never mutated in place, so a
// projection memoized on it has exactly the metadata snapshot's lifetime.
const vercelInferenceProviderIdsByModel = new WeakMap<
  GatewayModelMap,
  ReadonlyMap<string, string[]>
>();

export async function getCachedVercelInferenceProviderIdsForModel(
  modelId: string
): Promise<string[] | null> {
  const models = await getVercelModelsMetadataFromDatabase();
  let inferenceProviderIdsByModel = vercelInferenceProviderIdsByModel.get(models);
  if (inferenceProviderIdsByModel === undefined) {
    inferenceProviderIdsByModel = projectVercelInferenceProviderIds(models);
    vercelInferenceProviderIdsByModel.set(models, inferenceProviderIdsByModel);
  }
  return inferenceProviderIdsByModel.get(modelId) ?? null;
}

export type VercelEndpointRoutingInfo = {
  providerId: string;
  hasNoTraining: boolean;
  hasZdr: boolean;
  regions: ReadonlySet<OrganizationDataRegion>;
};

type VercelInferenceRegion = NonNullable<Endpoint['inference_regions']>[number];

/**
 * The regions Kilo can pin the endpoint's inference to, with Vercel's entries for each. Kilo pins a
 * whole geography (`scope: 'zone'`). Vercel also serves that pin from an endpoint it lists only as a
 * `specific` provider region inside the geography, such as Bedrock's `eu-central-1` for `eu`.
 */
export function getPinnableInferenceRegions(
  endpoint: Pick<Endpoint, 'inference_regions'>
): Map<OrganizationDataRegion, VercelInferenceRegion[]> {
  const regions = new Map<OrganizationDataRegion, VercelInferenceRegion[]>();
  for (const entry of endpoint.inference_regions ?? []) {
    if (entry.scope !== undefined && entry.scope !== 'zone' && entry.scope !== 'specific') continue;
    const region = OrganizationDataRegionSchema.safeParse(entry.geo_region);
    if (!region.success) continue;
    regions.set(region.data, [...(regions.get(region.data) ?? []), entry]);
  }
  return regions;
}

/** Per-endpoint routing and data-handling metadata Vercel reports for a model. */
export function extractVercelEndpointRoutingInfo(
  model: GatewayModelWithEndpoints
): VercelEndpointRoutingInfo[] {
  const endpoints: VercelEndpointRoutingInfo[] = [];
  for (const endpoint of model.endpoints) {
    if (endpoint.provider_name === undefined) continue;
    endpoints.push({
      providerId: endpoint.provider_name,
      hasNoTraining: endpoint.has_no_training === true,
      hasZdr: endpoint.has_zdr === true,
      regions: new Set(getPinnableInferenceRegions(endpoint).keys()),
    });
  }
  return endpoints;
}

export type VercelModelEndpointsWithSource = {
  endpoints: readonly VercelEndpointRoutingInfo[] | null;
  coldDefault: boolean;
};

type VercelModelType = NonNullable<GatewayModelWithEndpoints['type']>;

// Memoized on the metadata snapshot like `vercelInferenceProviderIdsByModel`, so a cold-read
// failure's empty fallback is replaced as soon as the metadata cache recovers.
const vercelModelEndpointsByType = new WeakMap<
  GatewayModelMap,
  ReadonlyMap<string, ReadonlyMap<string, readonly VercelEndpointRoutingInfo[]>>
>();

function projectVercelModelEndpoints(
  models: GatewayModelMap
): ReadonlyMap<string, ReadonlyMap<string, readonly VercelEndpointRoutingInfo[]>> {
  let byType = vercelModelEndpointsByType.get(models);
  if (byType === undefined) {
    const mutable = new Map<string, Map<string, readonly VercelEndpointRoutingInfo[]>>();
    for (const model of Object.values(models)) {
      if (!model.type) continue;
      let byId = mutable.get(model.type);
      if (byId === undefined) {
        byId = new Map();
        mutable.set(model.type, byId);
      }
      byId.set(model.id, extractVercelEndpointRoutingInfo(model));
    }
    byType = mutable;
    vercelModelEndpointsByType.set(models, byType);
  }
  return byType;
}

/**
 * Per-endpoint routing and privacy metadata for a Vercel model of `modelType`, with whether the
 * metadata read served a cold-start default (an outage) rather than a catalog snapshot.
 */
export async function getCachedVercelModelEndpointsForModelWithSource(
  vercelModelId: string,
  modelType: VercelModelType = 'language'
): Promise<VercelModelEndpointsWithSource> {
  const { value: models, coldDefault } = await readCachedWithSource(
    getVercelModelsMetadataFromDatabase
  );
  return {
    endpoints: projectVercelModelEndpoints(models).get(modelType)?.get(vercelModelId) ?? null,
    coldDefault,
  };
}

/**
 * Per-endpoint routing and privacy metadata for a Vercel language model, or null when Vercel
 * does not list it.
 */
export async function getCachedVercelLanguageModelEndpointsForModel(
  vercelModelId: string
): Promise<readonly VercelEndpointRoutingInfo[] | null> {
  const { endpoints } = await getCachedVercelModelEndpointsForModelWithSource(
    vercelModelId,
    'language'
  );
  return endpoints;
}

// Derived per metadata snapshot like `vercelInferenceProviderIdsByModel` so a cold-start failure's
// empty fallback is never cached in a second TTL window past the underlying 30s failure backoff.
function createModelIdsFetcher(
  fetchModels: CachedFetchGetter<GatewayModelMap>,
  selectModelIds: (models: GatewayModelMap) => string[]
): CachedFetchGetter<ReadonlySet<string>> {
  const idsBySnapshot = new WeakMap<GatewayModelMap, ReadonlySet<string>>();
  async function getWithSource(): Promise<CachedFetchResult<ReadonlySet<string>>> {
    const { value: models, coldDefault } = await readCachedWithSource(fetchModels);
    let ids = idsBySnapshot.get(models);
    if (ids === undefined) {
      ids = new Set(selectModelIds(models));
      idsBySnapshot.set(models, ids);
    }
    return { value: ids, coldDefault };
  }
  const getModelIds: CachedFetchGetter<ReadonlySet<string>> = async () =>
    (await getWithSource()).value;
  getModelIds.getWithSource = getWithSource;
  return getModelIds;
}

export const getVercelLanguageModelIdsFromDatabase = createModelIdsFetcher(
  getVercelModelsMetadataFromDatabase,
  getVercelLanguageModelIds
);

export const getOpenRouterChatModelIdsFromDatabase = createModelIdsFetcher(
  getOpenRouterModelsMetadataFromDatabase,
  getOpenRouterChatModelIds
);

export const getOpenRouterSystemOneModelIdsFromDatabase = createModelIdsFetcher(
  getOpenRouterModelsMetadataFromDatabase,
  getSystemOneModelIds
);

// The cached empty id set is the same instance for a whole TTL window, so warning once per distinct
// empty snapshot reports an outage once per window instead of once per validated model id.
let warnedMissingOpenRouterModelMetadataFor: ReadonlySet<string> | null = null;

export async function isValidOpenRouterModelId(modelId: string): Promise<boolean> {
  const openRouterModelIds = await getOpenRouterChatModelIdsFromDatabase();
  if (openRouterModelIds.size === 0) {
    if (warnedMissingOpenRouterModelMetadataFor !== openRouterModelIds) {
      warnedMissingOpenRouterModelMetadataFor = openRouterModelIds;
      warnExceptInTest(
        '[isValidOpenRouterModelId] no model metadata available, assuming id is valid'
      );
    }
    return true;
  }
  warnedMissingOpenRouterModelMetadataFor = null;
  return openRouterModelIds.has(modelId);
}
