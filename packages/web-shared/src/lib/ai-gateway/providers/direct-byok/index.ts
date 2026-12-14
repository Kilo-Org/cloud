import {
  COMPATIBLE_USER_AGENT,
  type DirectByokAiSdkProvider,
  type DirectByokModel,
  type DirectByokProvider,
  type DirectByokTransformRequestContext,
  type DirectByokUpstream,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import type { OpenRouterProvider } from '@kilocode/db/schema-types';
import {
  AI_SDK_PROVIDER_FOR_CHAT_API,
  type GatewayChatApiKind,
  type Provider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { DIRECT_BYOK_PROVIDERS_META } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/direct-byok-meta';
import { directByokProviderList } from './direct-byok-definitions';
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
  resolveOpenRouterModelAlias,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  isByokServableCatalogModelId,
  lookupByokCatalogModel,
} from '@kilocode/web-shared/lib/ai-gateway/byok/servable-catalog-model';
import { readCachedWithSource } from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { getAiSdkProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/model-settings';
import { getFallbackReasoningOptions } from '@kilocode/web-shared/lib/ai-gateway/providers/reasoning-options';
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

function convertModel(
  provider: DirectByokProvider,
  model: DirectByokModel
): DirectByokModelListing {
  const id = formatDirectByokModelId(provider, model);
  const name = getDirectByokProviderName(provider) + ': ' + model.name;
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
    pricing: {
      prompt: '0.0000000',
      completion: '0.0000000',
      request: '0',
      image: '0',
      web_search: '0',
      internal_reasoning: '0',
      input_cache_read: '0.00000000',
    },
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
      reasoning_options:
        model.reasoning_options ?? (hasReasoning ? getFallbackReasoningOptions(id) : undefined),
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
  upstream: DirectByokUpstream,
  { servesCatalogId = false }: { servesCatalogId?: boolean } = {}
): Provider {
  const directByokModel: DirectByokTransformRequestContext['directByokModel'] = {
    id: model.id,
    endpoint: model.endpoint,
  };
  // A catalog id names the model it serves; a private provider's own model id is the organization's
  // choice, so its upstream id names the model instead.
  const modelFamilyId =
    directByok.private_provider && !servesCatalogId
      ? getDirectByokUpstreamModelId(directByok, model)
      : undefined;
  return {
    type: 'direct-byok',
    ...upstream,
    inferenceProviderId: getDirectByokPolicyProviderId(directByok),
    directByokKeyLabel: getDirectByokKeyLabel(directByok),
    ...(modelFamilyId !== undefined && { modelFamilyId }),
    async transformRequest(context) {
      context.request.body.model = getDirectByokUpstreamModelId(directByok, model);
      delete context.request.body.provider;
      directByok.transformRequest({
        ...context,
        model: modelFamilyId ?? context.model,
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

/** The servable catalog models of a provider, each with the model that serves it. */
async function* servableCatalogModels(
  provider: DirectByokProvider
): AsyncGenerator<DirectByokCatalogEntry> {
  const models = getPrimaryCatalogModels(await provider.models());
  for (const [catalogModelId, model] of models) {
    if (await isByokServableCatalogModelId(catalogModelId)) yield { catalogModelId, model };
  }
}

/** The catalog ids a key of this provider serves in catalog mode, with the model serving each. */
export async function listCatalogModelsOfProvider(
  provider: DirectByokProvider
): Promise<DirectByokCatalogEntry[]> {
  if (!hasCatalogData(provider)) return [];
  const entries: DirectByokCatalogEntry[] = [];
  for await (const entry of servableCatalogModels(provider)) entries.push(entry);
  return entries;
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
  for await (const _ of servableCatalogModels(provider)) return true;
  return false;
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
async function resolveServedCatalogModelId(catalogModelId: string) {
  const targetModelId = await resolveOpenRouterModelAlias(catalogModelId);
  const listed = await lookupByokCatalogModel(catalogModelId);
  if (listed === false) return null;
  const targetListed =
    targetModelId === catalogModelId ? listed : await lookupByokCatalogModel(targetModelId);
  if (targetListed === false) return null;
  return { id: targetModelId, verified: listed === true && targetListed === true };
}

/**
 * The primary model of each provider that serves `catalogModelId`, in provider order. A latest
 * alias (`~vendor/family-latest`) is served by the models that serve its current target.
 * `onUnavailable` reports providers whose list is missing, or a matching model whose gateway
 * listing is incomplete. An explicit per-model opt-out still excludes the latter.
 */
export async function findDirectByokCatalogModels(
  catalogModelId: string,
  providers: ReadonlyArray<DirectByokProvider> = directByokProviderList,
  onUnavailable?: (provider: DirectByokProvider, model?: DirectByokModel) => void
): Promise<DirectByokCatalogModel[]> {
  const target = await resolveServedCatalogModelId(catalogModelId);
  if (!target || (!target.verified && !onUnavailable)) return [];
  const candidates = await Promise.all(
    providers.map(async provider => {
      if (!hasCatalogData(provider)) return [];
      const { value: models, coldDefault } = await readCachedWithSource(provider.models);
      if (coldDefault) {
        onUnavailable?.(provider);
        return [];
      }
      const model = getPrimaryCatalogModels(models).get(target.id);
      if (model && !target.verified) {
        onUnavailable?.(provider, model);
        return [];
      }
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
  for (const modelId of Object.keys(storedModels)) {
    if (!modelId.startsWith('~')) continue;
    const target = await resolveServedCatalogModelId(modelId);
    const targetModels = target?.verified ? modelsByModelId.get(target.id) : undefined;
    if (targetModels) modelsByModelId.set(modelId, targetModels);
  }
}

/** Whether a catalog-mode key with policy target `target` may serve `catalogModelId`. */
export type DirectByokCatalogServingCheck = (
  catalogModelId: string,
  target: DirectByokPolicyTarget
) => Promise<boolean>;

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

async function getCatalogModeServing(
  keys: readonly EnabledByokProvider[],
  isServingAllowed: DirectByokCatalogServingCheck
): Promise<DirectByokCatalogServing> {
  const modelsByModelId: CatalogModeModels = new Map();
  for (const provider of providersOfKeys(keys, { catalogMode: true })) {
    for (const { catalogModelId, model } of await listCatalogModelsOfProvider(provider)) {
      modelsByModelId.set(catalogModelId, [
        ...(modelsByModelId.get(catalogModelId) ?? []),
        { provider, model },
      ]);
    }
  }
  await addLatestAliasModelIds(modelsByModelId);
  const serving = new Map<string, DirectByokCatalogServingKey[]>();
  for (const [modelId, catalogModels] of modelsByModelId) {
    const allowed: DirectByokCatalogServingKey[] = [];
    for (const catalogModel of catalogModels) {
      const target = getDirectByokPolicyTarget(catalogModel.provider);
      if (await isServingAllowed(modelId, target)) {
        allowed.push(servingKey(catalogModel, target));
      }
    }
    if (allowed.length > 0) serving.set(modelId, allowed);
  }
  return serving;
}

/**
 * The catalog ids the owner's catalog-mode keys serve, each with the APIs of its serving keys. With
 * `isServingAllowed`, only the keys that pass count, as routing skips the others.
 */
export async function getDirectByokCatalogServing(
  owner: ByokOwner,
  isServingAllowed: DirectByokCatalogServingCheck = allowEveryCatalogProvider
): Promise<DirectByokCatalogServing> {
  return getCatalogModeServing(await getEnabledByokProviders(readDb, owner), isServingAllowed);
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

/** Models the enabled keys among `keys` serve under their bespoke ids. */
export async function getDirectByokModels(
  keys: ReadonlyArray<EnabledByokProvider>
): Promise<DirectByokModelListing[]> {
  // A catalog-mode key serves only catalog ids, so its bespoke models are not listed.
  const enabledProviders = providersOfKeys(keys, { catalogMode: false });
  const modelsByProvider = await Promise.all(
    enabledProviders.map(async provider => ({ provider, models: await provider.models() }))
  );
  return modelsByProvider.flatMap(({ provider, models }) =>
    models.map(model => convertModel(provider, model))
  );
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
  const model = (await provider.models()).find(
    model => formatDirectByokModelId(provider, model) === canonicalModelId
  );
  return model ? { provider, model } : null;
}

/** Models the owner's enabled keys serve. */
export async function getDirectByokModelsForOwner(owner: ByokOwner) {
  return getDirectByokModels(await getEnabledByokProviders(readDb, owner));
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
        return fetch(requestUrl, init ? { ...init, headers } : { headers });
      }
      const signedHeaders = await signBedrockRequest({
        url: requestUrl,
        method: init.method ?? 'POST',
        headers,
        body: init.body,
        credentials: awsBedrock,
      });
      return fetch(requestUrl, { ...init, headers: signedHeaders });
    },
  });
}
