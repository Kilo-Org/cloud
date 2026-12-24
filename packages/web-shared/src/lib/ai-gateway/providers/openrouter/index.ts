import type { Endpoint, PreferredProviderOrderConfig } from '@kilocode/db/schema-types';
import { isPdfSupportingModel } from '@kilocode/web-shared/lib/ai-gateway/models';
import { getPreferredModels } from '@kilocode/web-shared/lib/ai-gateway/preferred-models';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { getCustomPricingConfig } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing-config';
import {
  getLocalFakeTranscriptionModelsUrl,
  isLocalFakeLlmEnabled,
  LOCAL_FAKE_LLM_API_KEY,
} from '@kilocode/web-shared/lib/ai-gateway/local-fake-llm';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { resolveProviderApiKey } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/gateway-provider';
import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import {
  OpenRouterModelsResponseSchema,
  type OpenRouterModelsResponse,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { captureException, captureMessage } from '@sentry/nextjs';
import { getUnavailableModelIds } from '@kilocode/web-shared/lib/ai-gateway/unavailable-models';
import { getGatewayOpenCodeSettings } from '@kilocode/web-shared/lib/ai-gateway/providers/model-settings';
import { withLegacyVariants } from '@kilocode/web-shared/lib/ai-gateway/providers/legacy-variants';
import { AUTO_MODELS, type AutoModel } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { ATTRIBUTION_HEADERS } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/attribution-headers';
import { getOpenRouterModelsMetadataFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type {
  GatewayModelMap,
  GatewayModelWithEndpoints,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import {
  describeLatestAliasTarget,
  getLatestAliasTargets,
} from '@kilocode/web-shared/lib/ai-gateway/providers/latest-alias-targets';
import {
  getDataCollectionRequiredModelIds,
  getProviderSlugsForModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { resolvePreferredProviderOrder } from '@kilocode/web-shared/lib/ai-gateway/providers/preferred-provider-order';
import { getPreferredProviderOrderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/preferred-provider-order-config';
import { getRuntimeGatewayRoutingConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-config';
import { getByokOnlyProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  getTerminalBenchSummaries,
  terminalBenchFor,
} from '@kilocode/web-shared/lib/model-stats/terminal-bench';
import {
  getEnkryptBenchmarks,
  publishEnkryptModels,
} from '@kilocode/web-shared/lib/model-stats/enkrypt';
import type { ModelStatsLoadClient } from '@kilocode/web-shared/lib/model-stats/model-stats-cache';
import {
  isFreeNemotronModel,
  NVIDIA_TRIAL_TOS,
} from '@kilocode/web-shared/lib/ai-gateway/providers/nvidia';
import {
  getCustomLlmsById,
  isPublicCustomLlm,
  type CustomLlm,
  type PublicCustomLlmDefinition,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { convertCustomLlmToCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/listAvailableCustomLlms';
import { isCustomLlmDeniedInCountry } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/country-deny-list';
import {
  nameMarkerFor,
  retirementDate,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/retirement';
import {
  getMappedVercelModel,
  getProviderDisplayPricing,
  getVercelModelForPricing,
  isVercelEndpointOfProvider,
  getVercelPricingMetadata,
  type VercelPricingMetadata,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-endpoint-pricing';
import {
  assertMinimumCount,
  createCachedMetadataReader,
  type MetadataSource,
} from '@kilocode/web-shared/lib/ai-gateway/metadata-cache';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getVercelOnlyCatalogModels } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/vercel-only-models';
import { isVercelRouterModel } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/find-vercel-only-models';
import {
  getEndpointPricing,
  type PricingMode,
  vercelCatalogPricing,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/display-pricing';

const OPENROUTER_MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const OPENROUTER_MODELS_FETCH_TIMEOUT_MS = 15_000;

type OpenRouterCatalogueSubject = 'models' | 'transcription models';

/**
 * The fewest entries each catalogue can hold and still be the whole OpenRouter catalogue.
 * A shorter response is a truncated or substituted payload, not a smaller catalogue.
 */
export const OPENROUTER_CATALOGUE_MINIMUM_COUNTS: Record<OpenRouterCatalogueSubject, number> = {
  models: 100,
  'transcription models': 1,
};

// Re-export from shared module for backwards compatibility
export { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
export {
  getModelDisplayPricing,
  undoPricingDiscount,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/display-pricing';
export type { EndpointPricing } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/display-pricing';

export function buildAutoModelCatalogEntry(m: AutoModel): OpenRouterCatalogModel {
  const input_modalities = ['text'];
  if (m.supports_images) {
    input_modalities.push('image');
  }
  if (m.supports_pdf) {
    input_modalities.push('pdf');
  }
  return {
    id: m.id,
    name: m.name,
    created: 0,
    description: m.description,
    architecture: {
      input_modalities: input_modalities,
      output_modalities: ['text'],
      tokenizer: 'Other',
    },
    top_provider: {
      is_moderated: false,
      context_length: m.context_length,
      max_completion_tokens: m.max_completion_tokens,
    },
    pricing: {
      prompt: m.pricing.prompt,
      completion: m.pricing.completion,
      input_cache_read: m.pricing.input_cache_read,
      input_cache_write: m.pricing.input_cache_write,
      request: '0',
      image: '0',
      web_search: '0',
      internal_reasoning: '0',
    },
    context_length: m.context_length,
    supported_parameters: ['max_tokens', 'temperature', 'tools', 'reasoning', 'include_reasoning'],
    opencode: m.opencode_settings && withLegacyVariants(m.opencode_settings),
  };
}

function buildAutoModels(): OpenRouterCatalogModel[] {
  return AUTO_MODELS.map(buildAutoModelCatalogEntry);
}

/**
 * The name every consumer renders, without any locale-specific copy: the retirement note travels
 * as `retires_on` so each client words it in its own language. The English note the web and the
 * extension show is `modelNameWithRetirement` in `./retirement`.
 *
 * An entry listed in the custom pricing config's `expensive_models` carries `($$$$)` instead of
 * `(new)`, since the price warning matters most.
 */
export function formatName(model: OpenRouterCatalogModel, isExpensive: boolean) {
  const name =
    model.id.startsWith('openrouter/') && !model.name.includes('OpenRouter')
      ? 'OpenRouter ' + model.name
      : model.name;
  if (isExpensive) return name + ' ($$$$)';
  const marker = nameMarkerFor(model);
  return marker === 'new' ? name + ' (new)' : name;
}

function openRouterEndpoint(endpoints: Endpoint[], provider: string) {
  const providerId = normalizeInferenceProviderId(provider);
  return (
    endpoints.find(e => e.tag === provider) ??
    endpoints.find(e => normalizeInferenceProviderId(e.tag) === providerId)
  );
}

/** Display the first preferred route on the default gateway, or that gateway's catalog price. */
export async function pickerModelPricing(
  model: OpenRouterCatalogModel,
  endpointsMetadata: GatewayModelMap,
  preferredProviderOrderConfig: PreferredProviderOrderConfig,
  vercel: VercelPricingMetadata,
  mode: PricingMode
): Promise<OpenRouterCatalogModel['pricing']> {
  const { pricing } = await pickerModelDetails(
    model,
    endpointsMetadata,
    preferredProviderOrderConfig,
    vercel,
    mode
  );
  return pricing;
}

type PickerModelDetails = {
  pricing: OpenRouterCatalogModel['pricing'];
  limits?: Pick<Endpoint, 'context_length' | 'max_completion_tokens'>;
};

async function pickerModelDetails(
  model: OpenRouterCatalogModel,
  endpointsMetadata: GatewayModelMap,
  preferredProviderOrderConfig: PreferredProviderOrderConfig,
  vercel: VercelPricingMetadata,
  mode: PricingMode
): Promise<PickerModelDetails> {
  const preferred = resolvePreferredProviderOrder(preferredProviderOrderConfig, model.id);
  const openRouterModel = endpointsMetadata[model.id];
  const endpoints = openRouterModel?.endpoints ?? [];
  const routerModel = openRouterModel ? undefined : getMappedVercelModel(vercel, model.id);
  // A router's endpoints belong to the models it can pick, so none has its price or limits.
  if (routerModel && isVercelRouterModel(routerModel)) return { pricing: model.pricing };
  if (mode === 'shortContext') {
    // Vercel may only quote token rates. Keep the catalog's prices for omitted fields.
    const catalogPricing = getEndpointPricing(model.pricing, mode) ?? model.pricing;
    const vercelModel = getMappedVercelModel(vercel, model.id);
    const [routing, ignored, free] = await Promise.all([
      getRuntimeGatewayRoutingConfig(),
      getByokOnlyProviders(model.id, false),
      isFreeModel(model.id),
    ]);
    const eligibleVercel =
      vercelModel?.type === 'language' &&
      (!openRouterModel || !routing.vercelOptOutModels.has(model.id)) &&
      (!ignored.length ||
        vercelModel.endpoints.some(e => !ignored.some(id => isVercelEndpointOfProvider(e, id))))
        ? vercelModel
        : undefined;
    // Free IDs can route to a paid Vercel model without inheriting its prices.
    const limits = pickerModelLimits(
      endpoints,
      eligibleVercel,
      ignored,
      model.supported_parameters?.includes('tools') ?? false
    );
    const defaultVercel = free ? undefined : eligibleVercel;
    for (const provider of preferred) {
      if (ignored.includes(normalizeInferenceProviderId(provider))) continue;
      const vercelEndpoint = defaultVercel?.endpoints.find(e =>
        isVercelEndpointOfProvider(e, provider)
      );
      const endpoint = openRouterEndpoint(endpoints, provider);
      const servingEndpoint = defaultVercel ? vercelEndpoint : endpoint;
      if (!servingEndpoint) continue;
      // Missing prices don't cause routing to skip an available provider.
      if (!servingEndpoint.pricing) break;
      const pricing =
        getProviderDisplayPricing(endpoint?.tag, endpoint?.pricing, defaultVercel, mode) ??
        getEndpointPricing(servingEndpoint.pricing, mode) ??
        servingEndpoint.pricing;
      return { pricing: defaultVercel ? { ...catalogPricing, ...pricing } : pricing, limits };
    }
    if (defaultVercel?.pricing) {
      return {
        pricing: { ...catalogPricing, ...vercelCatalogPricing(defaultVercel.pricing) },
        limits,
      };
    }
    return { pricing: catalogPricing, limits };
  }

  // Bounded requests use OpenRouter and need the original route's long-context rates, not
  // the default gateway's advertised price. Keep their admission and max_price policy separate.
  const vercelModel = await getVercelModelForPricing(vercel, model.id);
  const preferredProvider = preferred.at(0);
  if (!openRouterModel && vercelModel) {
    // A model only Vercel serves is priced like its preferred provider's Vercel endpoint.
    const vercelEndpoint =
      (preferredProvider &&
        vercelModel.endpoints.find(e => isVercelEndpointOfProvider(e, preferredProvider))) ||
      vercelModel.endpoints[0];
    const vercelPricing = getEndpointPricing(vercelEndpoint?.pricing, mode);
    if (vercelPricing) return { pricing: vercelPricing };
  }
  const endpoint = !preferredProvider
    ? endpoints[0]
    : openRouterEndpoint(endpoints, preferredProvider);
  const pricing =
    getProviderDisplayPricing(endpoint?.tag, endpoint?.pricing, vercelModel, mode) ??
    getEndpointPricing(model.pricing, mode) ??
    model.pricing;
  return { pricing };
}

function endpointMaxima(
  endpoints: readonly Endpoint[],
  gateway: 'openrouter' | 'vercel',
  requiresTools: boolean,
  isIgnored: (endpoint: Endpoint) => boolean
) {
  let context = 0;
  let output = 0;
  for (const endpoint of endpoints) {
    // Vercel still routes status 1 endpoints with a scheduled deprecation.
    if (
      endpoint.status !== undefined &&
      endpoint.status !== 0 &&
      !(gateway === 'vercel' && endpoint.status === 1)
    )
      continue;
    if (
      gateway === 'openrouter' &&
      (endpoint.tag?.endsWith('/flex') || endpoint.tag?.endsWith('/priority'))
    )
      continue;
    if ((requiresTools && endpoint.supports_tools === false) || isIgnored(endpoint)) continue;
    context = Math.max(context, endpoint.context_length ?? 0);
    output = Math.max(output, endpoint.max_completion_tokens ?? 0);
  }
  return { context, output };
}

// A single small endpoint shouldn't cap its gateway, and one gateway alone shouldn't
// raise the budget above what the other can serve. Zero means no usable observation.
function sharedLimit(openRouter: number, vercel = 0) {
  if (openRouter > 0 && vercel > 0) return Math.min(openRouter, vercel);
  return Math.max(openRouter, vercel);
}

function pickerModelLimits(
  endpoints: readonly Endpoint[],
  vercel: GatewayModelWithEndpoints | undefined,
  ignored: readonly string[],
  requiresTools: boolean
) {
  const openRouterMax = endpointMaxima(endpoints, 'openrouter', requiresTools, endpoint =>
    ignored.includes(normalizeInferenceProviderId(endpoint.tag ?? endpoint.provider_name ?? ''))
  );
  const vercelMax = endpointMaxima(vercel?.endpoints ?? [], 'vercel', requiresTools, endpoint =>
    ignored.some(id => isVercelEndpointOfProvider(endpoint, id))
  );
  const context = sharedLimit(openRouterMax.context, vercelMax.context || vercel?.context_window);
  const output = sharedLimit(openRouterMax.output, vercelMax.output || vercel?.max_tokens);
  return {
    ...(context > 0 && { context_length: context }),
    ...(output > 0 && { max_completion_tokens: output }),
  };
}

/**
 * The catalog entry the picker adds for an id that the OpenRouter response
 * does not carry: one of Kilo's own Auto models.
 */
export function pickerExtraModel(modelId: string): OpenRouterCatalogModel | undefined {
  return buildAutoModels().find(model => model.id === modelId);
}

async function loadModelListInputs() {
  const [
    endpointsMetadata,
    dataCollectionRequiredModelIds,
    preferredModels,
    unavailableModelIds,
    preferredProviderOrderConfig,
    customLlmsById,
    vercelPricingMetadata,
    latestAliasTargets,
  ] = await Promise.all([
    getOpenRouterModelsMetadataFromDatabase(),
    getDataCollectionRequiredModelIds(),
    getPreferredModels(),
    getUnavailableModelIds(),
    getPreferredProviderOrderConfig(),
    getCustomLlmsById(),
    getVercelPricingMetadata(),
    getLatestAliasTargets(),
  ]);
  return {
    endpointsMetadata,
    dataCollectionRequiredModelIds,
    preferredModels,
    unavailableModelIds,
    preferredProviderOrderConfig,
    customLlmsById,
    vercelPricingMetadata,
    latestAliasTargets,
  };
}

type ModelListInputs = Awaited<ReturnType<typeof loadModelListInputs>>;

async function listCatalogModels(
  models: OpenRouterCatalogModel[],
  inputs: ModelListInputs,
  countryCode: string | null,
  fromDb?: ModelStatsLoadClient
) {
  const {
    endpointsMetadata,
    unavailableModelIds,
    preferredProviderOrderConfig,
    customLlmsById,
    vercelPricingMetadata,
    latestAliasTargets,
  } = inputs;
  const autoModels = buildAutoModels();
  const modelNamesById = new Map(models.map(model => [model.id, model.name]));
  const publicCustomLlms = [...customLlmsById.values()].filter(
    (customLlm): customLlm is CustomLlm & { definition: PublicCustomLlmDefinition } =>
      isPublicCustomLlm(customLlm.definition) &&
      !unavailableModelIds.has(customLlm.public_id.toLowerCase()) &&
      !isCustomLlmDeniedInCountry(customLlm.definition, countryCode)
  );
  const publicCustomLlmProviders = new Map(
    publicCustomLlms.map(({ public_id, definition }) => [
      public_id,
      definition.public.inference_providers,
    ])
  );
  const publicCustomLlmModels = await Promise.all(
    publicCustomLlms.map(({ public_id, definition }) =>
      convertCustomLlmToCatalogModel(public_id, definition)
    )
  );
  const isListableGatewayModelId = (modelId: string) =>
    // OpenRouter may add a model after a custom LLM claimed its id, and
    // routing serves the custom LLM.
    !customLlmsById.has(modelId.toLowerCase()) && !unavailableModelIds.has(modelId);
  const hasEndpointsMetadata = Object.keys(endpointsMetadata).length > 0;
  const listedModels = models.filter(
    model =>
      (!hasEndpointsMetadata || endpointsMetadata[model.id] !== undefined) &&
      isListableGatewayModelId(model.id) &&
      !model.id.endsWith(':batch')
  );
  const [vercelOnlyCatalogModels, summaries] = await Promise.all([
    getVercelOnlyCatalogModels({
      openRouterModels: models,
      listedOpenRouterModels: listedModels,
      openRouterMetadata: endpointsMetadata,
    }),
    getTerminalBenchSummaries({ fromDb }),
  ]);
  const listedGatewayModels = listedModels.map((model): OpenRouterCatalogModel => {
    const terminalBench = terminalBenchFor(summaries, model.id);
    const aliasTarget = model.id.startsWith('~')
      ? endpointsMetadata[model.id]?.alias_target?.slug
      : undefined;
    return {
      ...model,
      ...(aliasTarget && {
        description: `${model.description}\n\n${describeLatestAliasTarget({
          target: aliasTarget,
          stored: latestAliasTargets.get(model.id),
          namesById: modelNamesById,
          nowMs: Date.now(),
        })}`,
      }),
      ...(terminalBench && { terminalBench }),
      alias_target: aliasTarget,
    };
  });
  const gatewayModels = listedGatewayModels.concat(
    vercelOnlyCatalogModels.filter(model => isListableGatewayModelId(model.id))
  );
  const detailsById = new Map(
    await Promise.all(
      gatewayModels.map(async model => {
        const details = await pickerModelDetails(
          model,
          endpointsMetadata,
          preferredProviderOrderConfig,
          vercelPricingMetadata,
          'shortContext'
        );
        return [model.id, details] as const;
      })
    )
  );
  // Aliases use their listed target's default route, keeping their own metadata otherwise.
  const catalogModels = gatewayModels
    .map((model): OpenRouterCatalogModel => {
      const target = model.alias_target ? detailsById.get(model.alias_target) : undefined;
      const details = target ?? detailsById.get(model.id);
      const limits = details?.limits;
      const context = limits?.context_length ?? model.context_length;
      const topProvider = { ...model.top_provider, ...limits };
      // The two limits can come from different gateways or model-level fallbacks.
      if (context > 0 && topProvider.max_completion_tokens != null) {
        topProvider.max_completion_tokens = Math.min(topProvider.max_completion_tokens, context);
      }
      return {
        ...model,
        pricing: details?.pricing ?? model.pricing,
        context_length: context,
        top_provider: topProvider,
      };
    })
    .concat(autoModels)
    // Public custom LLMs are complete as defined; id-based pricing, PDF, and
    // protocol guesses below would describe a model routing does not serve.
    .concat(publicCustomLlmModels);
  return { catalogModels, publicCustomLlmProviders };
}

type CatalogListing = Awaited<ReturnType<typeof listCatalogModels>>;

async function enrichCatalogModels(
  catalogModels: OpenRouterCatalogModel[],
  inputs: ModelListInputs,
  publicCustomLlmProviders: CatalogListing['publicCustomLlmProviders']
) {
  const { dataCollectionRequiredModelIds, preferredModels } = inputs;
  const providerLookupId = (model: OpenRouterCatalogModel) => model.alias_target ?? model.id;
  const [indexedProviders, { expensive_models }] = await Promise.all([
    getProviderSlugsForModels(catalogModels.map(providerLookupId)),
    getCustomPricingConfig(),
  ]);
  const expensiveModelIds = new Set(expensive_models);
  return Promise.all(
    catalogModels.map(async (model: OpenRouterCatalogModel) => {
      const preferredIndex = preferredModels.indexOf(model.id);
      const providerIds =
        publicCustomLlmProviders.get(model.id) ??
        indexedProviders.get(providerLookupId(model)) ??
        [];
      const inferenceProviderIds = [
        ...new Set([...providerIds].map(id => normalizeInferenceProviderId(id))),
      ];
      const isPublicCustomLlmModel = publicCustomLlmProviders.has(model.id);
      const servedModelId = providerLookupId(model);
      const servedFree = await isFreeModel(servedModelId);
      // A free target cannot grant free access, but a known paid target prevents admission.
      const listedFree = model.alias_target
        ? servedFree && (await isFreeModel(model.id))
        : (model.isFree ?? servedFree);
      const addPdf =
        !isPublicCustomLlmModel &&
        isPdfSupportingModel(model.id) &&
        !model.architecture.input_modalities.includes('pdf');
      const description =
        !isPublicCustomLlmModel && isFreeNemotronModel(model.id)
          ? model.description + '\n\n**Terms of service** ' + NVIDIA_TRIAL_TOS
          : model.description;
      return {
        ...model,
        inference_provider_ids: inferenceProviderIds,
        name: formatName(
          model,
          // Suppress the price warning if either the listed model or its target is free.
          !listedFree && !servedFree && expensiveModelIds.has(servedModelId.toLowerCase())
        ),
        retires_on: retirementDate(model),
        description,
        preferredIndex: preferredIndex >= 0 ? preferredIndex : undefined,
        isFree: listedFree,
        mayTrainOnYourPrompts:
          model.mayTrainOnYourPrompts ??
          (servedFree || dataCollectionRequiredModelIds.has(servedModelId)),
        // A custom LLM's protocol comes only from its definition, as in routing.
        opencode: isPublicCustomLlmModel
          ? model.opencode
          : (model.opencode ?? (await getGatewayOpenCodeSettings(model.id))),
        architecture: addPdf
          ? {
              ...model.architecture,
              input_modalities: model.architecture.input_modalities.concat(['pdf']),
            }
          : model.architecture,
      };
    })
  );
}

function sortByPreferredOrder(models: OpenRouterCatalogModel[]) {
  return models.sort((a, b) => {
    if (a.preferredIndex !== undefined && b.preferredIndex === undefined) return -1;
    if (a.preferredIndex === undefined && b.preferredIndex !== undefined) return 1;

    if (a.preferredIndex !== undefined && b.preferredIndex !== undefined) {
      return a.preferredIndex - b.preferredIndex;
    }

    // If neither has preferredIndex, maintain original order
    return 0;
  });
}

async function enhancedModelList(
  models: OpenRouterCatalogModel[],
  countryCode: string | null,
  fromDb: ModelStatsLoadClient | undefined,
  inputs: ModelListInputs
) {
  const { catalogModels, publicCustomLlmProviders } = await listCatalogModels(
    models,
    inputs,
    countryCode,
    fromDb
  );
  const enhancedModels = await enrichCatalogModels(catalogModels, inputs, publicCustomLlmProviders);
  return sortByPreferredOrder(enhancedModels);
}

const ENHANCED_CATALOG_TIME_BUCKET_MS = 60_000;
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;

function objectIdOf(object: object): number {
  let id = objectIds.get(object);
  if (id === undefined) {
    id = nextObjectId++;
    objectIds.set(object, id);
  }
  return id;
}

function identityOf(value: unknown): number | string {
  if (value === null) return 'null';
  if (typeof value === 'object' || typeof value === 'function') return objectIdOf(value);
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return 'undefined';
}

function countryDenyListBucket(
  countryCode: string | null,
  customLlmsById: ModelListInputs['customLlmsById']
): string {
  if (countryCode === null) return '*';
  const denied: string[] = [];
  for (const [id, customLlm] of customLlmsById) {
    if (isCustomLlmDeniedInCountry(customLlm.definition, countryCode)) denied.push(id);
  }
  return denied.sort().join('\u0000');
}

let enhancedCatalogTimeBucket = -1;
const enhancedCatalogCache = new Map<string, Promise<OpenRouterCatalogModel[]>>();

function resetEnhancedCatalogCache() {
  enhancedCatalogCache.clear();
  enhancedCatalogTimeBucket = -1;
}

function removeUpstreamEnkrypt(response: unknown): unknown {
  if (
    !response ||
    typeof response !== 'object' ||
    !('data' in response) ||
    !Array.isArray(response.data)
  ) {
    return response;
  }
  return {
    ...response,
    data: response.data.map((model: unknown) => {
      if (!model || typeof model !== 'object' || !('enkrypt' in model)) return model;
      const sanitized: Record<string, unknown> = { ...model };
      delete sanitized.enkrypt;
      return sanitized;
    }),
  };
}

function reportOpenRouterCatalogueResponseFailure(
  subject: OpenRouterCatalogueSubject,
  endpoint: string,
  status: number,
  reason: 'request returned an unsuccessful status' | 'response body could not be read as JSON'
): Error {
  const error = new Error(`OpenRouter ${subject} ${reason} (HTTP ${status})`);
  captureException(error, {
    tags: { endpoint, source: 'openrouter_api' },
    extra: { status },
  });
  return error;
}

/**
 * Reads one OpenRouter catalogue: fetch, sanitize, validate and report.
 * Callers own the URL, the headers and the cache policy; the metadata cache readers use this
 * as their live fallback, and the local fake LLM transcription catalogue always fetches live.
 */
async function fetchOpenRouterModels(
  url: string,
  init: Parameters<typeof fetch>[1],
  { subject, endpoint }: { subject: OpenRouterCatalogueSubject; endpoint: string }
): Promise<OpenRouterModelsResponse> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    throw new Error(`OpenRouter ${subject} request failed`);
  }

  if (!response.ok) {
    throw reportOpenRouterCatalogueResponseFailure(
      subject,
      endpoint,
      response.status,
      'request returned an unsuccessful status'
    );
  }

  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw reportOpenRouterCatalogueResponseFailure(
      subject,
      endpoint,
      response.status,
      'response body could not be read as JSON'
    );
  }

  try {
    return parseOpenRouterCatalogue(raw, url, subject);
  } catch (error) {
    errorExceptInTest(`OpenRouter ${subject} response not in expected format:`, error);

    captureMessage(`openrouter ${subject} not in expected format!`, {
      level: 'error',
      extra: { data: removeUpstreamEnkrypt(raw), error },
    });
    throw error;
  }
}

function openRouterCatalogueHeaders(authorization: string) {
  return { Authorization: authorization, ...ATTRIBUTION_HEADERS };
}

/**
 * The transport policy of one live OpenRouter catalogue request: a GET, no cache, and the
 * catalogue timeout. Only the credential differs between the readers.
 */
function openRouterCatalogueFetchInit(headers: Record<string, string>): RequestInit {
  return {
    method: 'GET',
    headers,
    cache: 'no-store',
    signal: AbortSignal.timeout(OPENROUTER_MODELS_FETCH_TIMEOUT_MS),
  };
}

async function openRouterModelsHeaders() {
  return openRouterCatalogueHeaders(await resolveProviderApiKey(OPENROUTER.apiKey, 'bearer'));
}

function parseOpenRouterModels(
  sanitized: unknown,
  url: string,
  minimumCount: number
): OpenRouterModelsResponse {
  const parsed = OpenRouterModelsResponseSchema.parse(sanitized);
  assertMinimumCount(url, parsed.data.length, minimumCount);
  return parsed;
}

/**
 * The one rule that accepts an OpenRouter catalogue payload: strip the upstream-only
 * `enkrypt` field, then apply the schema and the per-subject minimum count. Both the live
 * fetch and the stored-row parser go through it.
 */
function parseOpenRouterCatalogue(
  raw: unknown,
  url: string,
  subject: OpenRouterCatalogueSubject
): OpenRouterModelsResponse {
  return parseOpenRouterModels(
    removeUpstreamEnkrypt(raw),
    url,
    OPENROUTER_CATALOGUE_MINIMUM_COUNTS[subject]
  );
}

function openRouterModelsSource(
  url: string,
  subject: OpenRouterCatalogueSubject
): MetadataSource<OpenRouterModelsResponse> {
  return {
    url,
    headers: openRouterModelsHeaders,
    parse: raw => parseOpenRouterCatalogue(raw, url, subject),
  };
}

function createOpenRouterModelsReader(
  source: MetadataSource<OpenRouterModelsResponse>,
  { subject, endpoint }: { subject: OpenRouterCatalogueSubject; endpoint: string }
) {
  return createCachedMetadataReader(source, {
    fromDb: readDb,
    ttlMs: OPENROUTER_MODELS_CACHE_TTL_MS,
    fetchFallback: async () =>
      fetchOpenRouterModels(
        source.url,
        openRouterCatalogueFetchInit(await openRouterModelsHeaders()),
        { subject, endpoint }
      ),
  });
}

export const openRouterModelsMetadataSource = openRouterModelsSource(
  `${OPENROUTER.apiUrl}/models`,
  'models'
);

export const openRouterTranscriptionModelsMetadataSource = openRouterModelsSource(
  `${OPENROUTER.apiUrl}/models?output_modalities=transcription`,
  'transcription models'
);

/** The transcription catalogue's reporting identity: it picks the minimum count and tags reports. */
const TRANSCRIPTION_CATALOGUE = {
  subject: 'transcription models',
  endpoint: 'openrouter/transcription-models',
} as const satisfies { subject: OpenRouterCatalogueSubject; endpoint: string };

const openRouterModelsReader = createOpenRouterModelsReader(openRouterModelsMetadataSource, {
  subject: 'models',
  endpoint: 'openrouter/models',
});

const openRouterTranscriptionModelsReader = createOpenRouterModelsReader(
  openRouterTranscriptionModelsMetadataSource,
  TRANSCRIPTION_CATALOGUE
);

export function resetOpenRouterModelsCaches() {
  openRouterModelsReader.reset();
  openRouterTranscriptionModelsReader.reset();
  resetEnhancedCatalogCache();
}

/**
 * Raw, unfiltered OpenRouter models, read from the metadata cache table (live fetch only when
 * the row is missing or unusable) and kept in memory for 5 minutes.
 * Use this for syncing model stats where you need complete data including :free variants
 */
export async function getRawOpenRouterModels(): Promise<OpenRouterModelsResponse> {
  return openRouterModelsReader.get();
}

/**
 * Fetch enhanced models from OpenRouter API with filtering and UI enhancements
 * Use this for user-facing model selection where you want filtered, sorted models
 */
export async function getEnhancedOpenRouterModels({
  countryCode,
  fromDb,
  includeEnkrypt = true,
}: {
  /** The requester's Vercel IP country; custom LLMs denied there are left out.
   * Null lists every custom LLM, for callers that do not serve a request. */
  countryCode: string | null;
  /** Read client for the model-stats snapshot. Gateway callers run in `sfo1` and
   * pass `readDb`; omitting it loads through the primary, which the web app needs
   * because it invalidates the snapshot right after a write. */
  fromDb?: ModelStatsLoadClient;
  /** Serialize Enkrypt benchmarks now; callers that fold in Enkrypt at their own
   * final serialization boundary pass `false` to avoid doing it twice. */
  includeEnkrypt?: boolean;
}): Promise<OpenRouterModelsResponse> {
  const [rawResponse, inputs] = await Promise.all([
    getRawOpenRouterModels(),
    loadModelListInputs(),
  ]);
  const timeBucket = Math.floor(Date.now() / ENHANCED_CATALOG_TIME_BUCKET_MS);
  if (timeBucket !== enhancedCatalogTimeBucket) {
    enhancedCatalogCache.clear();
    enhancedCatalogTimeBucket = timeBucket;
  }
  const key = [
    identityOf(rawResponse),
    identityOf(rawResponse.data),
    identityOf(inputs.endpointsMetadata),
    identityOf(inputs.dataCollectionRequiredModelIds),
    identityOf(inputs.preferredModels),
    identityOf(inputs.unavailableModelIds),
    identityOf(inputs.preferredProviderOrderConfig),
    identityOf(inputs.customLlmsById),
    identityOf(inputs.vercelPricingMetadata.models),
    identityOf(inputs.vercelPricingMetadata.overrides),
    identityOf(inputs.latestAliasTargets),
    identityOf(fromDb),
    countryDenyListBucket(countryCode, inputs.customLlmsById),
    isLocalFakeLlmEnabled() ? 'local-fake' : 'no-local-fake',
    timeBucket,
  ].join('|');

  let modelsPromise = enhancedCatalogCache.get(key);
  if (!modelsPromise) {
    const promise = enhancedModelList(rawResponse.data, countryCode, fromDb, inputs);
    modelsPromise = promise;
    enhancedCatalogCache.set(key, promise);
    void promise.catch(() => {
      if (enhancedCatalogCache.get(key) === promise) enhancedCatalogCache.delete(key);
    });
  }
  const models = await modelsPromise;
  if (!includeEnkrypt) return reusableModelsResponse(models);
  const snapshot = await getEnkryptBenchmarks({ fromDb });
  return { data: publishEnkryptModels(models, snapshot) };
}

const modelsResponseByCatalog = new WeakMap<
  OpenRouterModelsResponse['data'],
  OpenRouterModelsResponse
>();

/** Keeps the `{ data }` wrapper stable for the cached model array. */
function reusableModelsResponse(data: OpenRouterModelsResponse['data']): OpenRouterModelsResponse {
  let response = modelsResponseByCatalog.get(data);
  if (response === undefined) {
    response = { data };
    modelsResponseByCatalog.set(data, response);
  }
  return response;
}

/**
 * OpenRouter speech-to-text models, read like `getRawOpenRouterModels`. The local fake LLM
 * catalogue is always fetched live.
 */
export async function getOpenRouterTranscriptionModels(): Promise<OpenRouterModelsResponse> {
  const localFakeModelsUrl = getLocalFakeTranscriptionModelsUrl();
  if (!localFakeModelsUrl) {
    return openRouterTranscriptionModelsReader.get();
  }
  return fetchOpenRouterModels(
    localFakeModelsUrl,
    openRouterCatalogueFetchInit(
      openRouterCatalogueHeaders(providerApiKeyHeaderValue(LOCAL_FAKE_LLM_API_KEY, 'bearer'))
    ),
    TRANSCRIPTION_CATALOGUE
  );
}
