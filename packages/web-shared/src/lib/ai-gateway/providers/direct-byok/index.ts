import {
  COMPATIBLE_USER_AGENT,
  type DirectByokAiSdkProvider,
  type DirectByokModel,
  type DirectByokProvider,
  type DirectByokTransformRequestContext,
  type DirectByokUpstream,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import type { OpenRouterProvider } from '@kilocode/db/schema-types';
import { applyPricingTiers } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing.constants';
import {
  AI_SDK_PROVIDER_FOR_CHAT_API,
  type GatewayChatApiKind,
  type Provider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { DIRECT_BYOK_PROVIDERS_META } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/direct-byok-meta';
import { isLikelySubscription } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';
import { directByokProviderList } from './direct-byok-definitions';
import { preloadDirectByokModelLists } from './model-list';
import { formatModelId, modelIdPrefixOf } from './model-id';
import {
  getEnabledByokProviders,
  type ByokOwner,
  type DirectByokCatalogServing,
  type DirectByokCatalogServingKey,
  type EnabledByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { getPrimaryCatalogModels } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/catalog-models';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelLanguageModelIdsFromDatabase,
  resolveOpenRouterModelAlias,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { getVercelModelIdOverrides } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { getCustomPricingConfig } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing-config';
import { isLocalFakeLlmEnabled } from '@kilocode/web-shared/lib/ai-gateway/local-fake-llm';
import { isByokServableCatalogModelId } from '@kilocode/web-shared/lib/ai-gateway/byok/servable-catalog-model';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { getAiSdkProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/model-settings';
import { withLegacyVariants } from '@kilocode/web-shared/lib/ai-gateway/providers/legacy-variants';
import { signBedrockRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/aws-bedrock-signing';
import { isByokPrivateProviderId } from '@kilocode/db/schema-types';
import { createByokPrivateProviderDirectProvider } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/direct-provider';

/**
 * The provider slug that organization provider allow-lists use for a direct BYOK provider: its
 * general provider list counterpart, or its own listing.
 */
export function getDirectByokPolicyProviderId(provider: DirectByokProvider): string {
  return provider.openrouter_inference_provider_id ?? provider.id;
}

/**
 * What the organization policy checks for a request a direct BYOK key serves: the provider its
 * provider allow-list names, or, for the organization's own private provider, which the allow-list cannot
 * name, only its model policy.
 */
export type DirectByokPolicyTarget =
  | {
      kind: 'provider';
      /** See `getDirectByokPolicyProviderId`. */
      providerSlug: string;
    }
  | { kind: 'private-provider' };

export function getDirectByokPolicyTarget(provider: DirectByokProvider): DirectByokPolicyTarget {
  return provider.private_provider
    ? { kind: 'private-provider' }
    : { kind: 'provider', providerSlug: getDirectByokPolicyProviderId(provider) };
}

/**
 * Providers for `/api/v1/providers` and the provider policy screens that the general provider list
 * lacks.
 */
export function getDirectByokProviderListings(): OpenRouterProvider[] {
  return directByokProviderList.flatMap(({ id, provider_listing }) => {
    if (!provider_listing) return [];
    const name = DIRECT_BYOK_PROVIDERS_META[id];
    return [{ name, displayName: name, slug: id, ...provider_listing }];
  });
}

/** The name model lists and error messages show for the provider. */
export function getDirectByokProviderName(provider: DirectByokProvider): string {
  return provider.private_provider
    ? provider.private_provider.name
    : DIRECT_BYOK_PROVIDERS_META[provider.id];
}

/**
 * How error messages name the caller's key for the provider, such as `Synthetic key`, or
 * `Acme private provider` for an organization's private provider.
 */
export function getDirectByokKeyLabel(provider: DirectByokProvider): string {
  const noun = provider.private_provider ? 'private provider' : 'key';
  return `${getDirectByokProviderName(provider)} ${noun}`;
}

export function formatDirectByokModelId(provider: DirectByokProvider, model: DirectByokModel) {
  return formatModelId(provider.id, model.id);
}

/**
 * A direct BYOK model as `/api/v1/models` lists it: the OpenRouter model contract, plus the fields
 * older clients read that the catalog schema does not describe.
 */
export type DirectByokModelListing = OpenRouterCatalogModel & {
  canonical_slug: string;
  hugging_face_id: string;
  architecture: { instruct_type: string | null };
  default_parameters: Record<string, never>;
  /** Every direct BYOK listing states its reasoning settings, even when the model has none. */
  opencode: NonNullable<OpenRouterCatalogModel['opencode']>;
};

/**
 * Where a provider states the chat APIs it serves a model over: per model, the API clients use
 * and the APIs it serves that model over, or the fixed set it serves every model over.
 */
type DirectByokChatApiSource =
  | { kind: 'per-model'; chatApi: GatewayChatApiKind; chatApis: ReadonlyArray<GatewayChatApiKind> }
  | { kind: 'every-model'; chatApis: ReadonlyArray<GatewayChatApiKind> };

function getDirectByokChatApiSource(
  provider: DirectByokProvider,
  model: DirectByokModel
): DirectByokChatApiSource {
  if (!provider.getModelChatApi) {
    return { kind: 'every-model', chatApis: provider.supportedChatApis };
  }
  const chatApi = provider.getModelChatApi(model);
  return { kind: 'per-model', chatApi, chatApis: provider.getModelChatApis?.(model) ?? [chatApi] };
}

function getDirectByokAiSdkProvider(
  provider: DirectByokProvider,
  model: DirectByokModel,
  id: string
): DirectByokAiSdkProvider | undefined {
  const source = getDirectByokChatApiSource(provider, model);
  if (source.kind === 'per-model') return AI_SDK_PROVIDER_FOR_CHAT_API[source.chatApi];
  const choice = provider.getAiSdkProvider?.(id);
  return choice ? choice.aiSdkProvider : getAiSdkProvider(id);
}

/** Subscription list prices are not per-request estimates. Actual upstream quotes still apply. */
export function directByokEstimatePricing(
  providerId: string,
  model: DirectByokModel,
  managedCodingPlan = false
) {
  return isLikelySubscription(providerId, managedCodingPlan) ? undefined : model.pricing;
}

const FALLBACK_PRICING = {
  prompt: '0.0000000',
  completion: '0.0000000',
  request: '0',
  image: '0',
  web_search: '0',
  internal_reasoning: '0',
  input_cache_read: '0.00000000',
};

function convertModel(
  provider: DirectByokProvider,
  model: DirectByokModel
): DirectByokModelListing {
  const id = formatDirectByokModelId(provider, model);
  const name = getDirectByokProviderName(provider) + ': ' + model.name;
  const pricing = directByokEstimatePricing(provider.id, model);
  const hasVision = model.flags?.includes('vision') ?? false;
  const hasReasoning = model.flags?.includes('reasoning') ?? false;
  return {
    id,
    canonical_slug: id,
    hugging_face_id: '',
    name,
    created: 631148400, // our clients do not care about this field, we can fix it later if that changes
    description: model.description ?? '',
    context_length: model.context_length,
    architecture: {
      modality: hasVision ? 'text+image-\u003Etext' : 'text-\u003Etext',
      input_modalities: ['text'].concat(hasVision ? ['image'] : []),
      output_modalities: ['text'],
      tokenizer: 'Other',
      instruct_type: null,
    },
    pricing: pricing ? applyPricingTiers(FALLBACK_PRICING, pricing) : FALLBACK_PRICING,
    top_provider: {
      context_length: model.context_length,
      max_completion_tokens: model.max_completion_tokens,
      is_moderated: false,
    },
    per_request_limits: null,
    supported_parameters: ['max_tokens', 'temperature', 'tools'].concat(
      hasReasoning ? ['reasoning'] : []
    ),
    default_parameters: {},
    hasUserByokAvailable: true,
    isFree: false,
    opencode: withLegacyVariants({
      ai_sdk_provider: getDirectByokAiSdkProvider(provider, model, id),
      reasoning_options: model.reasoning_options,
    }),
  };
}

/**
 * The gateway provider that sends a request for `model` to `upstream`, the upstream `directByok`
 * resolved from the stored credential, under the model's upstream id.
 */
export function createDirectByokGatewayProvider(
  directByok: DirectByokProvider,
  model: DirectByokModel,
  upstream: DirectByokUpstream
): Provider {
  const directByokModel: DirectByokTransformRequestContext['directByokModel'] = {
    id: model.id,
    endpoint: model.endpoint,
  };
  return {
    type: 'direct-byok',
    ...upstream,
    inferenceProviderId: getDirectByokPolicyProviderId(directByok),
    directByokKeyLabel: getDirectByokKeyLabel(directByok),
    async transformRequest(context) {
      context.request.body.model = getDirectByokUpstreamModelId(directByok, model);
      delete context.request.body.provider;
      directByok.transformRequest({
        ...context,
        provider: { ...context.provider, apiKey: upstream.apiKey },
        directByokModel,
      });
    },
  };
}

/** The chat APIs `provider` serves `model` over, known without the stored credential. */
export function getDirectByokModelChatApis(
  provider: DirectByokProvider,
  model: DirectByokModel
): ReadonlyArray<GatewayChatApiKind> {
  return getDirectByokChatApiSource(provider, model).chatApis;
}

/** The id the upstream knows `model` of `provider` by. */
export function getDirectByokUpstreamModelId(
  provider: DirectByokProvider,
  model: DirectByokModel
): string {
  return provider.upstreamModelId?.(model) ?? model.id;
}

export function findDirectByokProvider(providerId: string): DirectByokProvider | undefined {
  return directByokProviderList.find(provider => provider.id === providerId);
}

type DirectByokKey = Pick<EnabledByokProvider, 'providerId' | 'privateProvider'>;

/**
 * The direct BYOK provider that serves the requests of `key`, when it is a direct BYOK key: a
 * provider of `DIRECT_BYOK_PROVIDERS`, or the organization's private provider the key defines.
 */
export function directByokProviderForKey(key: DirectByokKey): DirectByokProvider | undefined {
  if (key.privateProvider && isByokPrivateProviderId(key.providerId)) {
    return createByokPrivateProviderDirectProvider(key.providerId, key.privateProvider);
  }
  return findDirectByokProvider(key.providerId);
}

/** The organization private providers among `keys`, in key order. */
export function getByokPrivateProviders(keys: ReadonlyArray<DirectByokKey>): DirectByokProvider[] {
  return keys.flatMap(key => (key.privateProvider ? (directByokProviderForKey(key) ?? []) : []));
}

/**
 * The direct BYOK providers of `keys`: providers of `DIRECT_BYOK_PROVIDERS` in that order, then
 * the organization private providers in key order.
 */
export function directByokProvidersForKeys(
  keys: ReadonlyArray<DirectByokKey>
): DirectByokProvider[] {
  return [
    ...directByokProviderList.filter(provider => keys.some(key => key.providerId === provider.id)),
    ...getByokPrivateProviders(keys),
  ];
}

/**
 * Whether the provider maps its models to catalog ids, which catalog mode needs: through models.dev
 * data, or, for an organization's private provider, by naming each model by its catalog id.
 */
function hasCatalogData(provider: DirectByokProvider): boolean {
  return provider.models_dev_id !== undefined || provider.private_provider !== undefined;
}

export function supportsCatalogMode(provider: DirectByokProvider): boolean {
  return hasCatalogData(provider);
}

export type DirectByokCatalogEntry = { catalogModelId: string; model: DirectByokModel };

type CatalogValidationSnapshots = {
  openRouterModels: Awaited<ReturnType<typeof getOpenRouterModelsMetadataFromDatabase>>;
  vercelLanguageModelIds: Awaited<ReturnType<typeof getVercelLanguageModelIdsFromDatabase>>;
  vercelModelIdOverrides: Awaited<ReturnType<typeof getVercelModelIdOverrides>>;
  customPricingConfig: Awaited<ReturnType<typeof getCustomPricingConfig>>;
  localFakeLlmEnabled: boolean;
};

type ServableCatalogModelsEntry = CatalogValidationSnapshots & {
  entries: Promise<DirectByokCatalogEntry[]>;
};

// Provider model lists are cached arrays. Keep one servable entry per live model-list snapshot,
// recomputing when the catalog or pricing snapshots it was validated against change.
const servableCatalogModelsByList = new WeakMap<
  ReadonlyArray<DirectByokModel>,
  ServableCatalogModelsEntry
>();

/** The servable catalog models of a provider, each with the model that serves it. */
async function getServableCatalogModels(
  provider: DirectByokProvider
): Promise<DirectByokCatalogEntry[]> {
  const [
    models,
    openRouterModels,
    vercelLanguageModelIds,
    vercelModelIdOverrides,
    customPricingConfig,
  ] = await Promise.all([
    provider.models(),
    getOpenRouterModelsMetadataFromDatabase(),
    getVercelLanguageModelIdsFromDatabase(),
    getVercelModelIdOverrides(),
    getCustomPricingConfig(),
  ]);
  const localFakeLlmEnabled = isLocalFakeLlmEnabled();
  const cached = servableCatalogModelsByList.get(models);
  if (
    cached &&
    cached.openRouterModels === openRouterModels &&
    cached.vercelLanguageModelIds === vercelLanguageModelIds &&
    cached.vercelModelIdOverrides === vercelModelIdOverrides &&
    cached.customPricingConfig === customPricingConfig &&
    cached.localFakeLlmEnabled === localFakeLlmEnabled
  ) {
    return cached.entries;
  }

  const primaries = [...getPrimaryCatalogModels(models)];
  const entries = Promise.all(
    primaries.map(async ([catalogModelId, model]) => ({
      catalogModelId,
      model,
      servable: await isByokServableCatalogModelId(catalogModelId),
    }))
  ).then(results =>
    results
      .filter(result => result.servable)
      .map(({ catalogModelId, model }) => ({ catalogModelId, model }))
  );
  const entry: ServableCatalogModelsEntry = {
    openRouterModels,
    vercelLanguageModelIds,
    vercelModelIdOverrides,
    customPricingConfig,
    localFakeLlmEnabled,
    entries,
  };
  servableCatalogModelsByList.set(models, entry);
  void entries.catch(() => {
    if (servableCatalogModelsByList.get(models) === entry) {
      servableCatalogModelsByList.delete(models);
    }
  });
  return entries;
}

/** The catalog ids a key of this provider serves in catalog mode, with the model serving each. */
export async function listCatalogModelsOfProvider(
  provider: DirectByokProvider
): Promise<DirectByokCatalogEntry[]> {
  if (!hasCatalogData(provider)) return [];
  return [...(await getServableCatalogModels(provider))];
}

/** The catalog ids a key of this provider serves in catalog mode, with the model serving each. */
export async function listDirectByokCatalogModels(
  providerId: string
): Promise<DirectByokCatalogEntry[]> {
  const provider = findDirectByokProvider(providerId);
  return provider ? listCatalogModelsOfProvider(provider) : [];
}

/**
 * Catalog mode is only offered while the provider maps at least one model to a catalog id;
 * otherwise a key in catalog mode would serve nothing.
 */
export async function offersCatalogMode(provider: DirectByokProvider): Promise<boolean> {
  if (!hasCatalogData(provider)) return false;
  return (await getServableCatalogModels(provider)).length > 0;
}

type CatalogModeKey = Pick<EnabledByokProvider, 'serveCatalogModels'>;

/**
 * Whether `key` serves `model` of its provider `provider` in catalog mode, that is, only under the
 * model's catalog id; otherwise it serves the model only under its bespoke id. The key's catalog
 * mode applies to every model, except that a private provider model can set its own.
 */
export function servesModelInCatalogMode(
  key: CatalogModeKey,
  provider: DirectByokProvider,
  model: Pick<DirectByokModel, 'id'>
): boolean {
  if (!hasCatalogData(provider)) return false;
  return provider.catalogModeOverride?.(model) ?? key.serveCatalogModels;
}

type CatalogModeViews = Map<`${boolean}:${boolean}`, DirectByokProvider>;

const catalogModeViewsByProvider = new WeakMap<DirectByokProvider, CatalogModeViews>();

/**
 * `provider` limited to the models `key` serves in catalog mode (`catalogMode`) or outside it.
 * Undefined when the key's whole provider is on the other side. A provider whose models can set
 * their own catalog mode gets a view, built once per provider and setting, so catalog lookups that
 * cache per model list keep working.
 */
function catalogModeView(
  key: CatalogModeKey,
  provider: DirectByokProvider,
  catalogMode: boolean
): DirectByokProvider | undefined {
  if (!provider.catalogModeOverride || !hasCatalogData(provider)) {
    const keyCatalogMode = hasCatalogData(provider) && key.serveCatalogModels;
    return keyCatalogMode === catalogMode ? provider : undefined;
  }
  let views = catalogModeViewsByProvider.get(provider);
  if (!views) {
    views = new Map();
    catalogModeViewsByProvider.set(provider, views);
  }
  const viewKey = `${key.serveCatalogModels}:${catalogMode}` as const;
  let view = views.get(viewKey);
  if (!view) {
    let models: Promise<ReadonlyArray<DirectByokModel>> | undefined;
    view = {
      ...provider,
      models: () =>
        (models ??= provider
          .models()
          .then(all =>
            all.filter(model => servesModelInCatalogMode(key, provider, model) === catalogMode)
          )),
    };
    views.set(viewKey, view);
  }
  return view;
}

/**
 * The providers of the direct BYOK keys among `keys`, each limited to the models its key serves in
 * catalog mode, or to those it serves outside it.
 */
function providersOfKeys(
  keys: ReadonlyArray<EnabledByokProvider>,
  { catalogMode }: { catalogMode: boolean }
): DirectByokProvider[] {
  return directByokProvidersForKeys(keys).flatMap(provider => {
    const key = keys.find(candidate => candidate.providerId === provider.id);
    return (key && catalogModeView(key, provider, catalogMode)) ?? [];
  });
}

/**
 * The organization private providers among `keys`, each limited to the models it serves under their
 * bespoke ids, outside catalog mode.
 */
export function getBespokeByokPrivateProviders(
  keys: ReadonlyArray<EnabledByokProvider>
): DirectByokProvider[] {
  return providersOfKeys(keys, { catalogMode: false }).filter(
    provider => provider.private_provider !== undefined
  );
}

/** The catalog id that replaces `model`'s bespoke id in catalog mode, or null when unmapped. */
export async function getDirectByokCatalogModelId(model: DirectByokModel): Promise<string | null> {
  const catalogModelId = model.catalog_model_id;
  return catalogModelId && (await isByokServableCatalogModelId(catalogModelId))
    ? catalogModelId
    : null;
}

export type DirectByokCatalogModel = { provider: DirectByokProvider; model: DirectByokModel };

/**
 * The catalog id that serves `catalogModelId`: a latest alias's current target, or the id itself.
 * Null when the id, or the target its alias points at, is no longer a servable catalog id.
 */
async function resolveServedCatalogModelId(
  catalogModelId: string,
  resolvedTargetModelId?: string
): Promise<string | null> {
  const targetModelId =
    resolvedTargetModelId ?? (await resolveOpenRouterModelAlias(catalogModelId));
  const [aliasServable, targetServable] = await Promise.all([
    isByokServableCatalogModelId(catalogModelId),
    targetModelId === catalogModelId
      ? Promise.resolve(true)
      : isByokServableCatalogModelId(targetModelId),
  ]);
  return aliasServable && targetServable ? targetModelId : null;
}

/**
 * The primary model of each provider that serves `catalogModelId`, in provider order. A latest
 * alias (`~vendor/family-latest`) is served by the models that serve its current target.
 */
export async function findDirectByokCatalogModels(
  catalogModelId: string,
  providers: ReadonlyArray<DirectByokProvider> = directByokProviderList
): Promise<DirectByokCatalogModel[]> {
  const servedModelId = await resolveServedCatalogModelId(catalogModelId);
  if (servedModelId === null) return [];
  const catalogProviders = providers.filter(hasCatalogData);
  await preloadDirectByokModelLists(catalogProviders);
  const candidates = await Promise.all(
    catalogProviders.map(async provider => {
      const model = getPrimaryCatalogModels(await provider.models()).get(servedModelId);
      return model ? [{ provider, model }] : [];
    })
  );
  return candidates.flat();
}

/** Serving models per catalog id; a latest alias is served by the models of its target. */
type CatalogModeModels = Map<string, DirectByokCatalogModel[]>;

async function addLatestAliasModelIds(modelsByModelId: CatalogModeModels): Promise<void> {
  if (modelsByModelId.size === 0) return;
  const storedModels = await getOpenRouterModelsMetadataFromDatabase();
  const aliasIds = Object.keys(storedModels).filter(modelId => modelId.startsWith('~'));
  const aliases = await Promise.all(
    aliasIds.map(async modelId => {
      const targetModelId = await resolveOpenRouterModelAlias(modelId);
      // A target no catalog-mode key serves has no models to attach the alias to.
      if (!modelsByModelId.has(targetModelId)) return null;
      const servedModelId = await resolveServedCatalogModelId(modelId, targetModelId);
      const targetModels = servedModelId ? modelsByModelId.get(servedModelId) : undefined;
      return targetModels ? ([modelId, targetModels] as const) : null;
    })
  );
  for (const alias of aliases) {
    if (alias) modelsByModelId.set(alias[0], alias[1]);
  }
}

/** Whether a catalog-mode key with policy target `target` may serve `catalogModelId`. */
export type DirectByokCatalogServingCheck = ((
  catalogModelId: string,
  target: DirectByokPolicyTarget
) => Promise<boolean>) & {
  /**
   * Prepares the check for all `catalogModelIds` of a catalog pass, returning the check to use
   * for them. Lets a caller batch lookups across the whole pass.
   */
  forCatalogModels?: (
    catalogModelIds: readonly string[]
  ) => DirectByokCatalogServingCheck | Promise<DirectByokCatalogServingCheck>;
};

const allowEveryCatalogProvider: DirectByokCatalogServingCheck = async () => true;

function servingKey(
  { provider, model }: DirectByokCatalogModel,
  target: DirectByokPolicyTarget
): DirectByokCatalogServingKey {
  const chatApis = getDirectByokModelChatApis(provider, model);
  return {
    ...(target.kind === 'provider' && { providerSlug: target.providerSlug }),
    chatApis,
    clientApi: provider.getModelChatApi?.(model) ?? chatApis[0],
  };
}

function policyTargetKey(target: DirectByokPolicyTarget): string {
  return target.kind === 'provider' ? `provider:${target.providerSlug}` : 'private-provider';
}

async function getCatalogModeServing(
  keys: readonly EnabledByokProvider[],
  isServingAllowed: DirectByokCatalogServingCheck
): Promise<DirectByokCatalogServing> {
  const providers = providersOfKeys(keys, { catalogMode: true });
  const providerIds = new Set(providers.map(provider => provider.id));
  const baseProviders = directByokProvidersForKeys(keys).filter(provider =>
    providerIds.has(provider.id)
  );
  await preloadDirectByokModelLists([...providers, ...baseProviders]);
  const modelsByModelId: CatalogModeModels = new Map();
  const providerModels = await Promise.all(
    providers.map(provider => listCatalogModelsOfProvider(provider))
  );
  providers.forEach((provider, index) => {
    for (const { catalogModelId, model } of providerModels[index] ?? []) {
      const catalogModel = { provider, model };
      const existing = modelsByModelId.get(catalogModelId);
      if (existing) existing.push(catalogModel);
      else modelsByModelId.set(catalogModelId, [catalogModel]);
    }
  });
  await addLatestAliasModelIds(modelsByModelId);
  const check = isServingAllowed.forCatalogModels
    ? await isServingAllowed.forCatalogModels([...modelsByModelId.keys()])
    : isServingAllowed;
  const evaluated = await Promise.all(
    [...modelsByModelId].map(async ([modelId, catalogModels]) => {
      if (check === allowEveryCatalogProvider) {
        return [
          modelId,
          catalogModels.map(catalogModel =>
            servingKey(catalogModel, getDirectByokPolicyTarget(catalogModel.provider))
          ),
        ] as const;
      }
      const allowedByTarget = new Map<string, Promise<boolean>>();
      const results = await Promise.all(
        catalogModels.map(async catalogModel => {
          const target = getDirectByokPolicyTarget(catalogModel.provider);
          const targetKey = policyTargetKey(target);
          let allowed = allowedByTarget.get(targetKey);
          if (!allowed) {
            allowed = check(modelId, target);
            allowedByTarget.set(targetKey, allowed);
          }
          return (await allowed) ? servingKey(catalogModel, target) : null;
        })
      );
      const allowed = results.filter(
        (serving): serving is DirectByokCatalogServingKey => serving !== null
      );
      return allowed.length > 0 ? ([modelId, allowed] as const) : null;
    })
  );
  const serving = new Map<string, DirectByokCatalogServingKey[]>();
  for (const entry of evaluated) {
    if (entry) serving.set(entry[0], entry[1]);
  }
  return serving;
}

/**
 * The catalog ids the owner's enabled keys serve, each with the APIs of its serving keys. With
 * `isServingAllowed`, only the keys that pass count, as routing skips the others.
 */
export async function getDirectByokCatalogServingForKeys(
  keys: readonly EnabledByokProvider[],
  isServingAllowed: DirectByokCatalogServingCheck = allowEveryCatalogProvider
): Promise<DirectByokCatalogServing> {
  return getCatalogModeServing(keys, isServingAllowed);
}

/**
 * The catalog ids the owner's catalog-mode keys serve, each with the APIs of its serving keys. With
 * `isServingAllowed`, only the keys that pass count, as routing skips the others.
 */
export async function getDirectByokCatalogServing(
  owner: ByokOwner,
  isServingAllowed: DirectByokCatalogServingCheck = allowEveryCatalogProvider
): Promise<DirectByokCatalogServing> {
  return getDirectByokCatalogServingForKeys(
    await getEnabledByokProviders(readDb, owner),
    isServingAllowed
  );
}

/** The catalog ids of `getDirectByokCatalogServing`. */
export async function getDirectByokCatalogModelIds(
  owner: ByokOwner,
  isServingAllowed: DirectByokCatalogServingCheck = allowEveryCatalogProvider
): Promise<ReadonlySet<string>> {
  return new Set((await getDirectByokCatalogServing(owner, isServingAllowed)).keys());
}

/**
 * Resolves a stored model reference, such as a custom router entry, for the owner's enabled
 * keys: a bespoke id of a catalog-mode key becomes its catalog id, or null when it has none. Any
 * other id is returned unchanged.
 */
export function createDirectByokReferenceResolver(
  enabledKeys: readonly EnabledByokProvider[]
): (modelId: string) => Promise<string | null> {
  const catalogModeProviders = providersOfKeys(enabledKeys, { catalogMode: true });
  return async modelId => {
    if (catalogModeProviders.length === 0) return modelId;
    const directByok = await getDirectByokModel(modelId, catalogModeProviders);
    if (!directByok) return modelId;
    return getDirectByokCatalogModelId(directByok.model);
  };
}

const listingsByProvider = new WeakMap<
  DirectByokProvider,
  WeakMap<ReadonlyArray<DirectByokModel>, DirectByokModelListing[]>
>();

function convertProviderModels(
  provider: DirectByokProvider,
  models: ReadonlyArray<DirectByokModel>
): DirectByokModelListing[] {
  let byModels = listingsByProvider.get(provider);
  if (!byModels) {
    byModels = new WeakMap();
    listingsByProvider.set(provider, byModels);
  }
  let listings = byModels.get(models);
  if (!listings) {
    listings = models.map(model => convertModel(provider, model));
    byModels.set(models, listings);
  }
  return listings;
}

/** Models the enabled keys among `keys` serve under their bespoke ids. */
export async function getDirectByokModels(
  keys: ReadonlyArray<EnabledByokProvider>
): Promise<DirectByokModelListing[]> {
  // A catalog-mode key serves only catalog ids, so its bespoke models are not listed.
  const enabledProviders = providersOfKeys(keys, { catalogMode: false });
  const providerIds = new Set(enabledProviders.map(provider => provider.id));
  const baseProviders = directByokProvidersForKeys(keys).filter(provider =>
    providerIds.has(provider.id)
  );
  await preloadDirectByokModelLists([...enabledProviders, ...baseProviders]);
  const modelsByProvider = await Promise.all(
    enabledProviders.map(async provider => ({ provider, models: await provider.models() }))
  );
  return modelsByProvider.flatMap(({ provider, models }) =>
    convertProviderModels(provider, models)
  );
}

const modelsByCanonicalId = new WeakMap<
  DirectByokProvider,
  WeakMap<ReadonlyArray<DirectByokModel>, ReadonlyMap<string, DirectByokModel>>
>();

function getModelsByCanonicalId(
  provider: DirectByokProvider,
  models: ReadonlyArray<DirectByokModel>
): ReadonlyMap<string, DirectByokModel> {
  let byModels = modelsByCanonicalId.get(provider);
  if (!byModels) {
    byModels = new WeakMap();
    modelsByCanonicalId.set(provider, byModels);
  }
  let index = byModels.get(models);
  if (!index) {
    const built = new Map<string, DirectByokModel>();
    for (const model of models) {
      const id = formatDirectByokModelId(provider, model);
      if (!built.has(id)) built.set(id, model);
    }
    index = built;
    byModels.set(models, index);
  }
  return index;
}

/**
 * Resolves a `<provider>/<model>` id to the provider among `providers` and the model it serves, or
 * null when either is unknown. The id is matched in any casing; the canonical form is lowercase.
 */
export async function getDirectByokModel(
  requestedModel: string,
  providers: ReadonlyArray<DirectByokProvider> = directByokProviderList
): Promise<{ provider: DirectByokProvider; model: DirectByokModel } | null> {
  const canonicalModelId = requestedModel.toLowerCase();
  const provider = providers.find(provider =>
    canonicalModelId.startsWith(modelIdPrefixOf(provider.id))
  );
  if (!provider) return null;
  const model = getModelsByCanonicalId(provider, await provider.models()).get(canonicalModelId);
  return model ? { provider, model } : null;
}

/** The owner's enabled keys and the bespoke models they serve. */
export type DirectByokOwnerSnapshot = {
  enabledKeys: EnabledByokProvider[];
  models: DirectByokModelListing[];
};

/** Reads the owner's enabled keys once and lists the bespoke models they serve. */
export async function getDirectByokOwnerSnapshot(
  owner: ByokOwner
): Promise<DirectByokOwnerSnapshot> {
  const enabledKeys = await getEnabledByokProviders(readDb, owner);
  return { enabledKeys, models: await getDirectByokModels(enabledKeys) };
}

/** Models the owner's enabled keys serve. */
export async function getDirectByokModelsForOwner(owner: ByokOwner) {
  return (await getDirectByokOwnerSnapshot(owner)).models;
}

export async function getDirectByokModelsForOrganization(organizationId: string) {
  return getDirectByokModelsForOwner({ type: 'organization', id: organizationId });
}

export async function getDirectByokModelsForUser(userId: string) {
  return getDirectByokModelsForOwner({ type: 'user', id: userId });
}

/** Interpolating the input would turn a `Request` into `[object Request]`. */
function fetchInputUrlString(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

/**
 * An AI SDK provider for calling `modelId` with a stored credential, such as for
 * key tests. It applies the resolved upstream's Chat Completions URL and auth;
 * the model is resolved by id alone, so it must be one the provider serves over
 * Chat Completions.
 *
 * The upstream comes from the credential, so the Chat Completions check reads the
 * credential-resolved `supportedChatApis` rather than the per-model set
 * `getDirectByokModelChatApis` returns.
 */
export async function createAiSdkProvider(
  directByokProvider: DirectByokProvider,
  credential: string,
  modelId: string
) {
  const upstream = await directByokProvider.resolveUpstream({
    credential,
    model: { id: modelId },
    stream: false,
  });
  if (!upstream.supportedChatApis.includes('chat_completions')) {
    throw new Error(`${directByokProvider.id} does not serve ${modelId} over Chat Completions`);
  }
  const chatCompletionsUrl = upstream.apiUrlOverrides.chat_completions ?? upstream.apiUrl;
  const { awsBedrock, apiKeyHeader, apiKey, disableUrlSuffix } = upstream;
  return createOpenAICompatible({
    baseURL: chatCompletionsUrl,
    apiKey: awsBedrock || apiKeyHeader ? undefined : apiKey,
    name: 'openaiCompatible',
    headers: directByokProvider.chatCompletionsHeaders(upstream),
    fetch: async (url, init) => {
      const requestUrl = disableUrlSuffix ? chatCompletionsUrl : fetchInputUrlString(url);
      const headers = new Headers(init?.headers);
      headers.set('user-agent', COMPATIBLE_USER_AGENT);
      if (!awsBedrock || typeof init?.body !== 'string') {
        return fetch(
          requestUrl,
          init
            ? { ...init, headers, redirect: init.redirect === 'manual' ? 'manual' : 'error' }
            : { headers, redirect: 'error' }
        );
      }
      const signedHeaders = await signBedrockRequest({
        url: requestUrl,
        method: init.method ?? 'POST',
        headers,
        body: init.body,
        credentials: awsBedrock,
      });
      return fetch(requestUrl, {
        ...init,
        headers: signedHeaders,
        redirect: init.redirect === 'manual' ? 'manual' : 'error',
      });
    },
  });
}
