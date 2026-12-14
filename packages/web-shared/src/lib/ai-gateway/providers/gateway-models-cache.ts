import {
  OrganizationDataRegionSchema,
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
} from '@kilocode/web-shared/lib/ai-gateway/providers/latest-alias-targets';
import { legacyOpenRouterAliases } from '@kilocode/web-shared/lib/ai-gateway/providers/legacy-openrouter-model-ids';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';

const TTL_MS = 300_000;

// Keep uncertainty with the exact snapshot. A listed model whose endpoint row hasn't arrived
// yet is different from one the gateway doesn't offer. A retained last-good entry is usable.
const missingEndpoints = new WeakMap<GatewayModelMap | ReadonlySet<string>, ReadonlySet<string>>();
const missingAliasPins = new WeakSet<GatewayModelMap>();

export function missingGatewayEndpoints(models: GatewayModelMap, modelId: string): boolean {
  return missingEndpoints.get(models)?.has(modelId) ?? false;
}

/**
 * Unlike sync-providers, the request path never fetches upstream: a listed model whose endpoints
 * are not stored yet keeps its previous entry, or is left out until the refresh job stores them. A
 * list or joined catalog that looks truncated throws, so callers keep the last good map.
 */
function createGatewayModelsFetcher(
  gateway: Provider,
  source: GatewayModelsSource,
  name: string,
  finalize: (
    models: GatewayModelMap,
    missing: Set<string>
  ) => Promise<GatewayModelMap> = async models => models
) {
  let previous: GatewayModelMap = {};
  return createCachedFetch<GatewayModelMap>(
    async () => {
      const stored = await readStoredGatewayModels(gateway, source, readDb);
      if (!stored) {
        console.debug(`[getGatewayModels] no ${name} models found in the database`);
        return {};
      }
      const joined = joinGatewayModelEndpoints(gateway, stored);
      if (joined.withoutStoredEndpoints.length > 0) {
        warnExceptInTest(
          `[getGatewayModels] ${joined.withoutStoredEndpoints.length} ${name} models have no usable stored endpoints: ${formatModelIds(joined.withoutStoredEndpoints)}`
        );
      }
      previous = retainPreviousEntries(joined, previous);
      const missing = new Set(
        joined.withoutStoredEndpoints.filter(id => !Object.hasOwn(previous, id))
      );
      // An alias can also have been dropped because its target is missing endpoints.
      for (const [id, entry] of Object.entries(joined.models)) {
        const target = entry.alias_target?.slug;
        if (target && missing.has(target) && !Object.hasOwn(previous, id)) missing.add(id);
      }
      const models = await finalize(previous, missing);
      if (missing.size > 0) missingEndpoints.set(models, missing);
      return models;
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

/** Latest aliases resolve to their stored targets, falling back to OpenRouter's live targets. */
export const getOpenRouterModelsMetadataFromDatabase = createGatewayModelsFetcher(
  OPENROUTER,
  openRouterGatewayModelsSource,
  'OpenRouter',
  async (models, missing) => {
    const pins = await readCachedWithSource(getLatestAliasTargets);
    if (pins.coldDefault) missingAliasPins.add(models);
    for (const [alias, pin] of pins.value) {
      if (missing.has(pin.target)) missing.add(alias);
    }
    return applyLatestAliasTargets(models, pins.value);
  }
);

export async function resolveOpenRouterModelAlias(
  modelId: string,
  onUnavailable?: () => void
): Promise<string> {
  if (!isLatestAliasId(modelId)) {
    return modelId;
  }

  const models = await getOpenRouterModelsMetadataFromDatabase();
  const target = getOpenRouterAliasTarget(models, modelId);
  if (target && missingAliasPins.has(models)) {
    // Retry after the pins cache's own backoff, not the longer gateway catalog TTL.
    const pins = await readCachedWithSource(getLatestAliasTargets);
    if (pins.coldDefault) onUnavailable?.();
    const pinned = pins.value.get(modelId)?.target;
    if (pinned && Object.hasOwn(models, pinned)) return pinned;
    if (pinned && missingGatewayEndpoints(models, pinned)) onUnavailable?.();
  }
  if (
    onUnavailable &&
    (missingGatewayEndpoints(models, modelId) ||
      (!target && (Object.hasOwn(models, modelId) || Object.keys(models).length === 0)))
  ) {
    onUnavailable();
  }
  return target ?? modelId;
}

/** The ids of Vercel language models, including those with no endpoints. */
export function getVercelLanguageModelIds(models: GatewayModelMap): string[] {
  return Object.values(models)
    .filter(model => model.type === 'language')
    .map(model => model.id);
}

/**
 * The ids of models OpenRouter serves on its chat APIs, including those with no endpoints: models
 * that output text or images. Vercel rejects image models on its chat APIs, so this is
 * OpenRouter-only.
 */
export function getOpenRouterChatModelIds(models: GatewayModelMap): string[] {
  return Object.values(models)
    .filter(model =>
      model.architecture?.output_modalities.some(
        modality => modality === 'text' || modality === 'image'
      )
    )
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
        model.type === 'evaluation' || model.architecture?.output_modalities.includes('decisions')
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

/** Per-endpoint routing and data-handling metadata Vercel reports for a model. */
export function extractVercelEndpointRoutingInfo(
  model: GatewayModelWithEndpoints
): VercelEndpointRoutingInfo[] {
  const endpoints: VercelEndpointRoutingInfo[] = [];
  for (const endpoint of model.endpoints) {
    if (endpoint.provider_name === undefined) continue;
    const regions = new Set<OrganizationDataRegion>();
    for (const { geo_region } of endpoint.inference_regions ?? []) {
      const region = OrganizationDataRegionSchema.safeParse(geo_region);
      if (region.success) regions.add(region.data);
    }
    endpoints.push({
      providerId: endpoint.provider_name,
      hasNoTraining: endpoint.has_no_training === true,
      hasZdr: endpoint.has_zdr === true,
      regions,
    });
  }
  return endpoints;
}

// Memoized on the metadata snapshot like `vercelInferenceProviderIdsByModel`, so a cold-read
// failure's empty fallback is replaced as soon as the metadata cache recovers.
const vercelLanguageModelEndpointsByModel = new WeakMap<
  GatewayModelMap,
  ReadonlyMap<string, readonly VercelEndpointRoutingInfo[]>
>();

/**
 * Per-endpoint routing and privacy metadata for a Vercel language model, or null when Vercel
 * does not list it.
 */
export async function getCachedVercelLanguageModelEndpointsForModel(
  vercelModelId: string
): Promise<readonly VercelEndpointRoutingInfo[] | null> {
  const models = await getVercelModelsMetadataFromDatabase();
  let endpointsByModel = vercelLanguageModelEndpointsByModel.get(models);
  if (endpointsByModel === undefined) {
    endpointsByModel = new Map(
      Object.values(models)
        .filter(model => model.type === 'language')
        .map(model => [model.id, extractVercelEndpointRoutingInfo(model)])
    );
    vercelLanguageModelEndpointsByModel.set(models, endpointsByModel);
  }
  return endpointsByModel.get(vercelModelId) ?? null;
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
      const missing = missingEndpoints.get(models);
      if (missing) missingEndpoints.set(ids, missing);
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

export async function isValidOpenRouterModelId(
  modelId: string,
  onUnavailable?: () => void
): Promise<boolean> {
  if (legacyOpenRouterAliases.has(modelId)) {
    return true;
  }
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
  if (onUnavailable && missingEndpoints.get(openRouterModelIds)?.has(modelId)) onUnavailable();
  return openRouterModelIds.has(modelId);
}
