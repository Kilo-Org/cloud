import {
  mapResolvedModelIdToVercel,
  type VercelModelIdOverrides,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import {
  normalizeInferenceProviderId,
  normalizeVercelInferenceProviderIdForRouting,
  openRouterToVercelInferenceProviderId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import type {
  OpenRouterModel,
  OpenRouterProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import {
  OrganizationDataRegionSchema,
  type Endpoint,
  type RegionalPricing,
} from '@kilocode/db/schema-types';
import { getPinnableInferenceRegions } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type { GatewayModelMap } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { findVercelOnlyModels } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/find-vercel-only-models';
import {
  getModelDisplayPricing,
  getUndiscountedDisplayRates,
  maxEndpointPricing,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/display-pricing';
import { normalizePublicInferenceProvider } from '@/lib/public-inference-provider';
import { vercelProviderIcon } from '@/lib/providers/vercel-provider-logos';
import { getSnapshotModelVariantId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { modelHasNoTraining } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/model-data-policy';

export type ProviderModelData = Array<{
  provider: OpenRouterProvider;
  models: OpenRouterModel[];
}>;

function getUniqueModels(providerModelData: ProviderModelData) {
  const models = new Map<string, OpenRouterModel>();
  for (const { models: providerModels } of providerModelData) {
    for (const model of providerModels) {
      models.set(model.slug, model);
    }
  }
  return models.values();
}

function getVercelEndpointProviderId(endpoint: Endpoint) {
  return normalizeVercelInferenceProviderIdForRouting(endpoint.provider_name ?? endpoint.tag);
}

function toVercelEndpointModel(
  model: OpenRouterModel,
  endpoint: Endpoint,
  providerDisplayName: string,
  dataPolicy?: EndpointDataPolicy,
  isFree = !endpoint.pricing?.prompt
): OpenRouterModel {
  const freeSuffixIndex = model.name.indexOf(' (free)');
  return {
    ...model,
    name: freeSuffixIndex >= 0 ? model.name.substring(0, freeSuffixIndex) : model.name,
    context_length: endpoint.context_length ?? model.context_length,
    endpoint: {
      provider_display_name: providerDisplayName,
      is_free: isFree,
      pricing: endpoint.pricing ?? { prompt: '0', completion: '0' },
      ...(dataPolicy && { data_policy: dataPolicy }),
    },
  };
}

type VercelOnlyProviderMetadata = {
  termsOfServiceURL: string;
  privacyPolicyURL: string;
};

/** Vercel's API does not provide terms and privacy links. */
const vercelOnlyProviderMetadata = new Map<string, VercelOnlyProviderMetadata>(
  Object.entries({
    boundless: {
      termsOfServiceURL: 'https://boundless.network/terms-of-service',
      privacyPolicyURL: 'https://boundless.network/privacy-policy',
    },
    runinfra: {
      termsOfServiceURL: 'https://runinfra.ai/terms-of-service',
      privacyPolicyURL: 'https://runinfra.ai/privacy-policy',
    },
    runware: {
      termsOfServiceURL: 'https://runware.ai/terms',
      privacyPolicyURL: 'https://runware.ai/privacy',
    },
  })
);

function createVercelOnlyProvider(providerId: string, logoUrl?: string): OpenRouterProvider {
  const metadata = vercelOnlyProviderMetadata.get(providerId);
  const displayName = normalizePublicInferenceProvider(providerId).name;
  return {
    name: displayName,
    displayName,
    slug: providerId,
    dataPolicy: {
      // `addToVercelOnlyProvider` withdraws a guarantee that an endpoint lacks.
      noTraining: true,
      zdr: true,
      canPublish: false,
      ...(metadata && {
        termsOfServiceURL: metadata.termsOfServiceURL,
        privacyPolicyURL: metadata.privacyPolicyURL,
      }),
    },
    icon: vercelProviderIcon(providerId, logoUrl),
  };
}

type ProviderData = ProviderModelData[number];

type ProviderSlugIndex = Map<string, OpenRouterModel[]>;

function addToProviderSlugIndex(index: ProviderSlugIndex, model: OpenRouterModel) {
  const models = index.get(model.slug);
  if (models) {
    models.push(model);
  } else {
    index.set(model.slug, [model]);
  }
}

function buildProviderSlugIndex(providerData: ProviderData): ProviderSlugIndex {
  const index: ProviderSlugIndex = new Map();
  for (const model of providerData.models) {
    addToProviderSlugIndex(index, model);
  }
  return index;
}

type IndexedProviderData = {
  providerData: ProviderData;
  modelIndex: ProviderSlugIndex;
};

type VercelOffering = {
  model: OpenRouterModel;
  endpoints: readonly Endpoint[];
} & ({ isVercelOnly: false } | { isVercelOnly: true; isFree: boolean });

type EndpointDataPolicy = { noTraining: boolean; zdr: boolean };

/** Vercel reports per-endpoint guarantees; a missing one is not a guarantee. */
function getVercelEndpointDataPolicy(endpoint: Endpoint): EndpointDataPolicy {
  return {
    noTraining: endpoint.has_no_training === true,
    zdr: endpoint.has_zdr === true,
  };
}

/** Lists `model` under the provider, or merges in the worst data policy if it is listed there. */
function addVercelEndpointModel(
  providerData: ProviderData,
  modelIndex: ProviderSlugIndex,
  offering: VercelOffering,
  endpoint: Endpoint,
  dataPolicy: EndpointDataPolicy
) {
  const existing = modelIndex.get(offering.model.slug)?.[0];
  if (existing) {
    if (existing.endpoint) {
      existing.endpoint.data_policy = {
        noTraining: existing.endpoint.data_policy?.noTraining !== false && dataPolicy.noTraining,
        zdr: existing.endpoint.data_policy?.zdr !== false && dataPolicy.zdr,
      };
    }
    return;
  }

  const model = toVercelEndpointModel(
    offering.model,
    endpoint,
    providerData.provider.displayName,
    dataPolicy,
    offering.isVercelOnly ? offering.isFree : undefined
  );
  providerData.models.push(model);
  addToProviderSlugIndex(modelIndex, model);
}

function maxPrice(prices: readonly (string | undefined)[]): string {
  return prices.reduce<string>(
    (max, price) => (price !== undefined && Number(price) > Number(max) ? price : max),
    '0'
  );
}

/**
 * The highest price for the region, so the listing never shows less than Vercel can charge. The
 * surcharge compares it with the provider's highest global price, which the listing shows.
 */
function mergeRegionalPricing(
  prices: readonly { prompt: string; completion?: string }[],
  providerEndpoints: readonly Endpoint[]
): RegionalPricing {
  const prompt = maxPrice(prices.map(price => price.prompt));
  const completion = maxPrice(prices.map(price => price.completion));
  const surcharge = (regional: string, global: string) =>
    Number(global) > 0 ? Math.round((Number(regional) / Number(global) - 1) * 100) : 0;
  return {
    prompt,
    completion,
    surcharge_percent: Math.max(
      surcharge(prompt, maxPrice(providerEndpoints.map(({ pricing }) => pricing?.prompt))),
      surcharge(completion, maxPrice(providerEndpoints.map(({ pricing }) => pricing?.completion)))
    ),
  };
}

/**
 * Records the regions Vercel can pin the provider's listing of `slug` to, and their prices. Vercel
 * may serve a model through several endpoints of one provider (e.g. Vertex), so their regions are
 * combined. Free and other variants get no regional price, since Vercel serves the standard variant.
 */
function addVercelInferenceRegions(
  modelIndex: ProviderSlugIndex,
  { model: { slug }, endpoints }: VercelOffering,
  endpoint: Endpoint
) {
  const pinnable = getPinnableInferenceRegions(endpoint);
  const listed = modelIndex.get(slug)?.[0]?.endpoint;
  if (!listed || pinnable.size === 0) return;
  const regions = new Set([...(listed.vercel_inference_regions ?? []), ...pinnable.keys()]);
  listed.vercel_inference_regions = OrganizationDataRegionSchema.options.filter(region =>
    regions.has(region)
  );

  if (listed.is_free || (listed.variant && listed.variant !== 'standard')) return;
  const prices = { ...listed.vercel_regional_pricing };
  const providerId = getVercelEndpointProviderId(endpoint);
  const providerEndpoints = endpoints.filter(
    other => getVercelEndpointProviderId(other) === providerId
  );
  for (const [region, entries] of pinnable) {
    const reported = entries.flatMap(({ pricing }) => pricing ?? []);
    if (reported.length === 0) continue;
    prices[region] = mergeRegionalPricing(
      [...reported, ...(prices[region] ? [prices[region]] : [])],
      providerEndpoints
    );
  }
  if (Object.keys(prices).length > 0) listed.vercel_regional_pricing = prices;
}

/**
 * Where OpenRouter and Vercel price a provider's model differently, the listing shows the higher
 * price. Free and other variants keep their own price, since Vercel serves the standard variant.
 */
function raiseToVercelPricing(model: OpenRouterModel, endpoint: Endpoint) {
  const listed = model.endpoint;
  const vercelPricing = getModelDisplayPricing(endpoint.pricing);
  if (!listed || listed.is_free || !vercelPricing) return;
  if (listed.variant && listed.variant !== 'standard') return;
  const pricing = maxEndpointPricing(
    getModelDisplayPricing(listed.pricing) ?? listed.pricing,
    vercelPricing
  );
  const displayRates = getUndiscountedDisplayRates(listed.pricing);
  listed.pricing = {
    prompt: pricing.prompt,
    completion: pricing.completion,
    ...(displayRates && { display_pricing: displayRates }),
  };
}

/**
 * Merges Vercel's endpoint data policy into an existing OpenRouter standard-variant listing so
 * the snapshot reports the worst guarantee across both gateways. Non-standard variants (such as
 * `:free`) keep their own policy, since Vercel serves the standard variant. The provider's
 * OpenRouter default only applies when the listing does not report whether it trains.
 */
function mergeVercelEndpointDataPolicy(
  model: OpenRouterModel,
  providerNoTraining: boolean,
  dataPolicy: EndpointDataPolicy
) {
  const listed = model.endpoint;
  if (!listed) return;
  if (listed.variant && listed.variant !== 'standard') return;
  listed.data_policy = {
    ...listed.data_policy,
    noTraining: modelHasNoTraining(model, providerNoTraining) && dataPolicy.noTraining,
    zdr: listed.data_policy?.zdr !== false && dataPolicy.zdr,
  };
}

/**
 * Lists `model` under a provider OpenRouter knows. When OpenRouter already lists it there, the
 * listing keeps OpenRouter's entry with the higher of both gateways' prices and the worst data
 * policy across both gateways. The policy of Vercel-only offerings comes from the endpoints of that
 * offering, not the provider's OpenRouter default. A model Kilo serves for free is assumed to train
 * on and retain prompts.
 */
function addToOpenRouterProvider(
  providerData: ProviderData,
  modelIndex: ProviderSlugIndex,
  offering: VercelOffering,
  endpoint: Endpoint
) {
  const endpointPolicy = getVercelEndpointDataPolicy(endpoint);
  const isFree = offering.isVercelOnly && offering.isFree;

  if (!offering.isVercelOnly) {
    const listed = modelIndex.get(offering.model.slug);
    if (listed && listed.length > 0) {
      for (const model of listed) {
        raiseToVercelPricing(model, endpoint);
        mergeVercelEndpointDataPolicy(
          model,
          providerData.provider.dataPolicy.noTraining,
          endpointPolicy
        );
      }
      return;
    }
  }

  addVercelEndpointModel(providerData, modelIndex, offering, endpoint, {
    noTraining: !isFree && endpointPolicy.noTraining,
    zdr: !isFree && endpointPolicy.zdr,
  });
}

/**
 * Lists `model` under a provider only Vercel lists, with the Vercel endpoint's guarantees. The
 * provider takes the worst policy of its endpoints, and a model Kilo serves for free is assumed to
 * train on and retain prompts.
 */
function addToVercelOnlyProvider(
  providerData: ProviderData,
  modelIndex: ProviderSlugIndex,
  offering: VercelOffering,
  endpoint: Endpoint
) {
  const endpointPolicy = getVercelEndpointDataPolicy(endpoint);
  const { dataPolicy } = providerData.provider;
  dataPolicy.noTraining &&= endpointPolicy.noTraining;
  dataPolicy.zdr &&= endpointPolicy.zdr;
  const isFree = offering.isVercelOnly && offering.isFree;
  addVercelEndpointModel(providerData, modelIndex, offering, endpoint, {
    noTraining: !isFree && endpointPolicy.noTraining,
    zdr: !isFree && endpointPolicy.zdr,
  });
}

/** Snapshot models that Vercel also serves, with the Vercel endpoints that serve them. */
function getSnapshotOfferings(
  providerModelData: ProviderModelData,
  vercelModels: GatewayModelMap,
  vercelModelIdOverrides: VercelModelIdOverrides
): VercelOffering[] {
  return [...getUniqueModels(providerModelData)].flatMap((model): VercelOffering[] => {
    // resolveTranscriptionRoute only uses OpenRouter, even for IDs Vercel also lists.
    if (model.output_modalities.includes('transcription')) return [];
    const vercelModel =
      vercelModels[mapResolvedModelIdToVercel(model.slug, vercelModelIdOverrides)];
    return vercelModel ? [{ model, endpoints: vercelModel.endpoints, isVercelOnly: false }] : [];
  });
}

/**
 * Chat models only Vercel serves, under the OpenRouter-style ids that route to them. Their catalog
 * entries come from `getVercelOnlyCatalogModels`, which finds them the same way.
 */
async function getVercelOnlyOfferings(
  vercelModels: GatewayModelMap,
  openRouterCatalogModels: readonly { id: string; name: string }[],
  openRouterModelIds: Iterable<string>,
  vercelModelIdOverrides: VercelModelIdOverrides,
  updatedAt: string
): Promise<VercelOffering[]> {
  const vercelOnlyModels = findVercelOnlyModels({
    openRouterModelIds,
    openRouterModels: openRouterCatalogModels,
    vercelMetadata: vercelModels,
    overrides: vercelModelIdOverrides,
  });
  return await Promise.all(
    vercelOnlyModels.map(async (vercelOnlyModel): Promise<VercelOffering> => {
      const { id, name, storedModel, contextWindow, modalities, pricing } = vercelOnlyModel;
      return {
        model: {
          slug: id,
          name,
          author: id.includes('/') ? id.slice(0, id.indexOf('/')) : 'Other',
          description: storedModel.description ?? '',
          context_length: contextWindow,
          input_modalities: modalities.input,
          output_modalities: modalities.output,
          group: 'Other',
          updated_at: updatedAt,
          endpoint: null,
        },
        endpoints: storedModel.endpoints.map(endpoint => ({
          ...endpoint,
          pricing: endpoint.pricing ?? {
            prompt: pricing.input,
            completion: pricing.output,
          },
        })),
        isVercelOnly: true,
        isFree: await isFreeModel(id),
      };
    })
  );
}

/**
 * Adds what Vercel AI Gateway serves to the OpenRouter snapshot, so the provider list covers every
 * route Kilo may take. Each Vercel endpoint of a snapshot model, and of a chat model only Vercel
 * serves, is listed under the OpenRouter provider it maps to. Endpoints of providers OpenRouter
 * does not list get a provider built from Vercel's data, added after the OpenRouter providers.
 */
export async function injectVercelModels({
  vercelModels,
  vercelProviderLogos,
  openRouterCatalogModels,
  openRouterModelIds,
  providerModelData,
  vercelModelIdOverrides,
  updatedAt,
}: {
  vercelModels: GatewayModelMap;
  vercelProviderLogos?: ReadonlyMap<string, string>;
  openRouterCatalogModels: readonly { id: string; name: string }[];
  openRouterModelIds: Iterable<string>;
  providerModelData: ProviderModelData;
  vercelModelIdOverrides: VercelModelIdOverrides;
  updatedAt: string;
}): Promise<void> {
  const openRouterProvidersByVercelId = new Map<string, IndexedProviderData[]>();
  for (const providerData of providerModelData) {
    const indexedProvider: IndexedProviderData = {
      providerData,
      modelIndex: buildProviderSlugIndex(providerData),
    };
    const vercelProviderId = openRouterToVercelInferenceProviderId(providerData.provider.slug);
    // Match original listings before adding Vercel-only ones. Variants such as :free can have
    // their own Vercel ID and providers, independent of the standard model's endpoints.
    for (const model of providerData.models) {
      if (!model.endpoint) continue;
      const vercelId = mapResolvedModelIdToVercel(
        getSnapshotModelVariantId(model),
        vercelModelIdOverrides
      );
      const shared =
        !model.output_modalities.includes('transcription') &&
        vercelModels[vercelId]?.endpoints.some(
          endpoint => getVercelEndpointProviderId(endpoint) === vercelProviderId
        );
      if (!shared) model.endpoint.openrouter_required = true;
    }
    openRouterProvidersByVercelId.set(vercelProviderId, [
      ...(openRouterProvidersByVercelId.get(vercelProviderId) ?? []),
      indexedProvider,
    ]);
  }
  const vercelOnlyOfferings = await getVercelOnlyOfferings(
    vercelModels,
    openRouterCatalogModels,
    openRouterModelIds,
    vercelModelIdOverrides,
    updatedAt
  );
  const offerings = [
    ...getSnapshotOfferings(providerModelData, vercelModels, vercelModelIdOverrides),
    ...vercelOnlyOfferings,
  ];

  const vercelOnlyProviders = new Map<string, IndexedProviderData>();
  for (const offering of offerings) {
    for (const endpoint of offering.endpoints) {
      const providerId = getVercelEndpointProviderId(endpoint);
      if (!providerId) continue;

      const openRouterProviders = openRouterProvidersByVercelId.get(providerId);
      if (openRouterProviders) {
        for (const { providerData, modelIndex } of openRouterProviders) {
          addToOpenRouterProvider(providerData, modelIndex, offering, endpoint);
          addVercelInferenceRegions(modelIndex, offering, endpoint);
        }
        continue;
      }

      let indexedProvider = vercelOnlyProviders.get(providerId);
      if (!indexedProvider) {
        if (providerId !== normalizeInferenceProviderId(providerId)) {
          console.warn(
            '[injectVercelModels] Skipping provider id that does not survive normalization: %s',
            providerId
          );
          continue;
        }
        const providerData: ProviderData = {
          provider: createVercelOnlyProvider(providerId, vercelProviderLogos?.get(providerId)),
          models: [],
        };
        indexedProvider = {
          providerData,
          modelIndex: buildProviderSlugIndex(providerData),
        };
        vercelOnlyProviders.set(providerId, indexedProvider);
      }
      addToVercelOnlyProvider(
        indexedProvider.providerData,
        indexedProvider.modelIndex,
        offering,
        endpoint
      );
      addVercelInferenceRegions(indexedProvider.modelIndex, offering, endpoint);
    }
  }

  providerModelData.push(
    ...[...vercelOnlyProviders.values()].map(({ providerData }) => providerData)
  );
  // Prefer Vercel because it accounts for parent-company ownership, making it
  // less susceptible to “Singapore washing”. Fall back to OpenRouter when absent.
  const vercelHeadquarters = new Map<string, string>();
  for (const { endpoints } of Object.values(vercelModels)) {
    for (const endpoint of endpoints) {
      const id = getVercelEndpointProviderId(endpoint);
      if (id && endpoint.headquarters_country)
        vercelHeadquarters.set(id, endpoint.headquarters_country);
    }
  }
  for (const { provider } of providerModelData) {
    const id = openRouterToVercelInferenceProviderId(provider.slug);
    provider.headquarters = vercelHeadquarters.get(id) ?? provider.headquarters;
  }
  if (vercelOnlyOfferings.length > 0 || vercelOnlyProviders.size > 0) {
    console.warn(
      '[injectVercelModels] Added %d Vercel-only models and %d Vercel-only providers: %s',
      vercelOnlyOfferings.length,
      vercelOnlyProviders.size,
      [...vercelOnlyProviders.keys()].join(', ')
    );
  }
}
