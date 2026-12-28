import type { BYOKResult } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
import type { VercelUserByokInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  AzureCredentialsSchema,
  BedrockCredentialsSchema,
  canonicalInferenceProviderId,
  compileProviderPreferences,
  getRequestIgnoredVercelProviderIds,
  isGatewayUserByokProviderId,
  normalizeVercelInferenceProviderIdForRouting,
  openRouterToVercelInferenceProviderId,
  VertexCredentialsSchema,
  VercelUserByokInferenceProviderIdSchema,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import type {
  GatewayRequest,
  OpenRouterProviderConfig,
  VercelInferenceProviderConfig,
  VercelProviderConfig,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  getVercelModelIdOverrides,
  mapModelIdToVercel,
  mapResolvedModelIdToVercel,
  mapVercelModelIdToOpenRouter,
  resolveVercelModelId,
  type VercelModelIdOverrides,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import {
  getCachedVercelInferenceProviderIdsForModel,
  getCachedVercelLanguageModelEndpointsForModel,
  getCachedVercelModelEndpointsForModelWithSource,
  getOpenRouterChatModelIdsFromDatabase,
  getOpenRouterModelsMetadataFromDatabase,
  getVercelLanguageModelIdsFromDatabase,
  isValidOpenRouterModelId,
  type VercelEndpointRoutingInfo,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  getOpenRouterAliasTarget,
  type GatewayModelWithEndpoints,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import type { AnthropicProviderOptions } from '@ai-sdk/anthropic';
import type { GatewayProviderOptions } from '@ai-sdk/gateway';
import { readCachedWithSource } from '@kilocode/web-shared/lib/cached-fetch';
import {
  GatewayRoutingConfigUnavailableError,
  getRuntimeGatewayRoutingConfig,
} from '@kilocode/web-shared/lib/ai-gateway/providers/routing-config';

/**
 * Whether Vercel serves any of `openRouterInferenceProviders`. Tri-state because Vercel's
 * inference-provider data can be missing: `undefined` means the data is unavailable and the answer
 * is unknown, which callers treat differently from a known `false` (an `ignore` list fails closed,
 * an `only` list fails open).
 */
export function hasVercelInferenceProviderFor(
  openRouterInferenceProviders: string[],
  vercelInferenceProviders: string[] | null
): boolean | undefined {
  if (!vercelInferenceProviders) return undefined;
  return (
    getVercelInferenceProvidersExcludingIgnored(
      [],
      openRouterInferenceProviders,
      vercelInferenceProviders
    ).length > 0
  );
}

/**
 * Whether Vercel serves any of the model's endpoints under the allow-list. Endpoint metadata that
 * is unavailable (`null`) fails open because the providers are still forwarded to Vercel.
 */
export function canRouteVercelModelWithAllowedProviders(
  endpointProviderIds: readonly string[] | null,
  allowedProviders: ReadonlySet<string>
): boolean {
  if (endpointProviderIds === null) return true;
  const allowed = new Set([...allowedProviders].map(canonicalInferenceProviderId));
  return endpointProviderIds.some(providerId =>
    allowed.has(canonicalInferenceProviderId(providerId))
  );
}

/** `providerIds` in routable form, without duplicates. */
function routableVercelProviderIds(
  providerIds: readonly string[],
  isAllowed: (providerId: string) => boolean
): string[] {
  return [
    ...new Set(
      providerIds
        .map(providerId => normalizeVercelInferenceProviderIdForRouting(providerId))
        .filter(isAllowed)
    ),
  ];
}

export function getVercelInferenceProvidersExcludingIgnored(
  ignoredProviders: string[],
  onlyProviders: string[] | undefined,
  vercelInferenceProviders: string[]
) {
  const preferences = compileProviderPreferences({
    only: onlyProviders,
    ignore: ignoredProviders,
  });
  return routableVercelProviderIds(vercelInferenceProviders, providerId =>
    preferences.allows(providerId)
  );
}

/**
 * The `only` list to send Vercel after dropping ignored providers. Without the model's cached
 * Vercel providers, an `only` list is filtered by the ignore list alone.
 */
function getVercelOnlyProvidersExcludingIgnored(
  ignoredProviders: string[],
  onlyProviders: string[],
  vercelInferenceProviders: string[] | null
): string[] {
  if (vercelInferenceProviders) {
    return getVercelInferenceProvidersExcludingIgnored(
      ignoredProviders,
      onlyProviders,
      vercelInferenceProviders
    );
  }
  const preferences = compileProviderPreferences({
    only: onlyProviders,
    ignore: ignoredProviders,
  });
  return routableVercelProviderIds(
    onlyProviders.map(openRouterToVercelInferenceProviderId),
    providerId => preferences.allows(providerId)
  );
}

/**
 * The `only` list to send Vercel for the request's provider settings: the requested providers in
 * Vercel's ids, filtered through `provider.ignore` when it is set. An absent or empty `only`
 * imposes no restriction and is not forwarded. Without the model's cached Vercel providers, an
 * `ignore` list that also names an `only` list is applied to that list alone, and a whole-provider
 * `ignore` list without one throws; endpoint-scoped ignores leave every provider eligible.
 */
function effectiveVercelOnlyProviders(
  provider: Pick<OpenRouterProviderConfig, 'only' | 'ignore'> | undefined,
  vercelInferenceProviders: string[] | null
): string[] | undefined {
  const onlyProviders = provider?.only?.length ? provider.only : undefined;
  const ignoredProviders = provider?.ignore ?? [];
  if (ignoredProviders.length === 0) {
    return onlyProviders?.map(openRouterToVercelInferenceProviderId);
  }
  const preferences = compileProviderPreferences({ only: onlyProviders, ignore: ignoredProviders });
  if (preferences.ignored.size === 0) {
    return onlyProviders?.map(openRouterToVercelInferenceProviderId);
  }
  if (!onlyProviders) {
    if (!vercelInferenceProviders) {
      throw new Error('Vercel inference provider data is unavailable to apply provider.ignore');
    }
    return getVercelInferenceProvidersExcludingIgnored(
      ignoredProviders,
      undefined,
      vercelInferenceProviders
    );
  }
  return getVercelOnlyProvidersExcludingIgnored(
    ignoredProviders,
    onlyProviders,
    vercelInferenceProviders
  );
}

/** The `GetProviderInput` fields that decide whether Kilo's own route uses the Vercel AI Gateway. */
export type VercelRoutingInput = {
  requestedModel: string;
  /** Absent for the settings preview, which has no request body. */
  request?: GatewayRequest;
  boundedSpending: boolean;
  /**
   * The organization disabled OpenRouter, directly or through an inference region. Kilo's
   * Vercel opt-out list then does not apply, so a model Vercel serves goes there instead of
   * failing on the disabled OpenRouter.
   */
  openRouterDisabled?: boolean;
};

async function assertKiloVercelRoutingMetadataLoaded(requestedModel: string): Promise<void> {
  const [vercelModelIds, overrides, openRouterModels] = await Promise.all([
    readCachedWithSource(getVercelLanguageModelIdsFromDatabase),
    readCachedWithSource(getVercelModelIdOverrides),
    requestedModel.startsWith('~')
      ? readCachedWithSource(getOpenRouterModelsMetadataFromDatabase)
      : null,
  ]);
  if (vercelModelIds.coldDefault) {
    throw new GatewayRoutingConfigUnavailableError('gatewayModels[vercel]');
  }
  if (overrides.coldDefault) {
    throw new GatewayRoutingConfigUnavailableError('vercelModelIdOverrides');
  }
  if (openRouterModels?.coldDefault) {
    throw new GatewayRoutingConfigUnavailableError('gatewayModels[openrouter]');
  }
}

// Vercel rejects input_audio on both OpenAI APIs and video_url on Chat Completions.
// Responses input_video and file attachments work on Vercel.
function prefersOpenRouterForMedia(request: GatewayRequest | undefined): boolean {
  if (request?.kind !== 'chat_completions' && request?.kind !== 'responses') return false;
  const chat = request.kind === 'chat_completions';
  const messages = chat ? request.body.messages : request.body.input;
  if (!Array.isArray(messages)) return false;
  return messages.some((item: unknown) => {
    if (!isRecord(item) || !Array.isArray(item.content)) return false;
    // Responses also carries non-message items such as reasoning and tool calls.
    if (!chat && item.type !== undefined && item.type !== 'message') return false;
    return item.content.some(
      (part: unknown) =>
        isRecord(part) && (part.type === 'input_audio' || (chat && part.type === 'video_url'))
    );
  });
}

export async function shouldRouteToVercel(
  { requestedModel, request, boundedSpending, openRouterDisabled = false }: VercelRoutingInput,
  getRoutingProviderConfig: () => Promise<OpenRouterProviderConfig | undefined>
) {
  if (boundedSpending) {
    console.debug(
      `[shouldRouteToVercel] not routing model ${requestedModel} to Vercel because a spend ceiling is set`
    );
    return false;
  }

  if (!openRouterDisabled) {
    const routingConfig = await readCachedWithSource(getRuntimeGatewayRoutingConfig);
    if (routingConfig.coldDefault) {
      throw new GatewayRoutingConfigUnavailableError('runtimeGatewayRoutingConfig');
    }
    const preferOpenRouter =
      routingConfig.value.vercelOptOutModels.has(requestedModel) ||
      prefersOpenRouterForMedia(request);
    if (preferOpenRouter && (await isValidOpenRouterModelId(requestedModel))) {
      // Both halves of the opt-out decision need the config. Read it once, so
      // neither half can observe a different snapshot than the other.
      const provider = await getRoutingProviderConfig();
      const preferences = compileProviderPreferences(provider);
      const hasProviderFilter = preferences.only !== undefined || preferences.ignored.size > 0;
      if (hasProviderFilter) {
        const [openRouterModels, vercelModelIds, overrides] = await Promise.all([
          readCachedWithSource(getOpenRouterModelsMetadataFromDatabase),
          readCachedWithSource(getVercelLanguageModelIdsFromDatabase),
          readCachedWithSource(getVercelModelIdOverrides),
        ]);
        if (openRouterModels.coldDefault) {
          throw new GatewayRoutingConfigUnavailableError('gatewayModels[openrouter]');
        }
        if (vercelModelIds.coldDefault) {
          throw new GatewayRoutingConfigUnavailableError('gatewayModels[vercel]');
        }
        if (overrides.coldDefault) {
          throw new GatewayRoutingConfigUnavailableError('vercelModelIdOverrides');
        }
      }
      if (!(await allowsOnlyVercelProviders(requestedModel, provider))) {
        return false;
      }
      return await canRouteToVercel(requestedModel, provider);
    }
  }

  await assertKiloVercelRoutingMetadataLoaded(requestedModel);
  return await canRouteToVercel(requestedModel, await getRoutingProviderConfig());
}

/**
 * Whether the provider routing settings leave the model no OpenRouter provider but at least one
 * Vercel provider. OpenRouter cannot serve such a request, so Kilo's Vercel opt-out list does not
 * apply to it. Missing provider data on either gateway, including an unresolvable latest alias,
 * keeps the opt-out.
 */
async function allowsOnlyVercelProviders(
  requestedModel: string,
  provider: OpenRouterProviderConfig | undefined
): Promise<boolean> {
  if (!provider) return false;
  const preferences = compileProviderPreferences(provider);
  if (preferences.only === undefined && preferences.ignored.size === 0) return false;
  const { only, ignore = [] } = provider;
  const [openRouterModels, vercelModelId] = await Promise.all([
    getOpenRouterModelsMetadataFromDatabase(),
    mapModelIdToVercel(requestedModel),
  ]);
  // OpenRouter serves a latest alias's target, including Kilo's pin, not the alias row, whose
  // endpoints can be empty.
  const openRouterModelId = requestedModel.startsWith('~')
    ? getOpenRouterAliasTarget(openRouterModels, requestedModel)
    : requestedModel;
  const openRouterModel =
    openRouterModelId !== undefined && Object.hasOwn(openRouterModels, openRouterModelId)
      ? openRouterModels[openRouterModelId]
      : undefined;
  if (!openRouterModel) return false;

  const openRouterServesAllowedProvider = openRouterModel.endpoints.some(({ tag }) => {
    // An endpoint without a tag could belong to any provider.
    if (!tag) return true;
    return preferences.allows(tag);
  });
  if (openRouterServesAllowedProvider) return false;

  const vercelInferenceProviders = await getCachedVercelInferenceProviderIdsForModel(vercelModelId);
  if (
    !vercelInferenceProviders ||
    getVercelInferenceProvidersExcludingIgnored(ignore, only, vercelInferenceProviders).length === 0
  ) {
    return false;
  }

  console.debug(
    `[shouldRouteToVercel] routing opted-out model ${requestedModel} to Vercel because only Vercel serves the allowed providers`
  );
  return true;
}

/**
 * Whether Kilo's routing config sends the model to Vercel. The opt-out list only moves a model to
 * OpenRouter, so it applies only to models OpenRouter serves; a model only Vercel serves stays on
 * Vercel. While OpenRouter's model list is unavailable, the opt-out applies. Vercel must still serve
 * the model.
 */
export async function isVercelRoutingEnabledForModel(requestedModel: string) {
  const routingConfig = await getRuntimeGatewayRoutingConfig();
  if (!routingConfig.vercelOptOutModels.has(requestedModel)) {
    return true;
  }
  if (!(await isValidOpenRouterModelId(requestedModel))) {
    console.debug(
      `[shouldRouteToVercel] ignoring the Vercel opt-out of ${requestedModel} because OpenRouter does not serve it`
    );
    return true;
  }

  console.debug(`[shouldRouteToVercel] model ${requestedModel} opted out of Vercel routing`);
  return false;
}

/**
 * The single derivation of whether Vercel serves `requestedModel`: the Vercel language model ids,
 * the model's Vercel id and the admin overrides that mapped it, read together so the three
 * predicates cannot disagree about the same request.
 */
async function resolveVercelModel(requestedModel: string): Promise<{
  vercelModels: ReadonlySet<string>;
  vercelModelId: string;
  overrides: VercelModelIdOverrides;
}> {
  const [vercelModels, { vercelModelId, overrides }] = await Promise.all([
    getVercelLanguageModelIdsFromDatabase(),
    resolveVercelModelId(requestedModel),
  ]);
  return { vercelModels, vercelModelId, overrides };
}

/** Whether Vercel serves the model, regardless of the request's routing settings. */
export async function isVercelModel(requestedModel: string) {
  const { vercelModels, vercelModelId } = await resolveVercelModel(requestedModel);
  return vercelModels.has(vercelModelId);
}

function endpointsSatisfyingPrivacy(
  endpoints: readonly VercelEndpointRoutingInfo[],
  provider: Pick<OpenRouterProviderConfig, 'data_collection' | 'zdr'> | undefined
): VercelEndpointRoutingInfo[] {
  const requireNoTraining = provider?.data_collection === 'deny';
  const requireZdr = provider?.zdr === true;
  return endpoints.filter(
    endpoint => (!requireNoTraining || endpoint.hasNoTraining) && (!requireZdr || endpoint.hasZdr)
  );
}

type RegionRoutingSettings =
  | Pick<OpenRouterProviderConfig, 'only' | 'ignore' | 'data_collection' | 'zdr'>
  | undefined;

/** The Vercel providers that serve the model in the region and that the settings admit. */
function providersServingRegion(
  endpoints: readonly VercelEndpointRoutingInfo[] | null,
  provider: RegionRoutingSettings,
  region: OrganizationDataRegion
): string[] {
  if (!endpoints) return [];
  const providersInRegion = endpointsSatisfyingPrivacy(endpoints, provider)
    .filter(endpoint => endpoint.regions.has(region))
    .map(endpoint => endpoint.providerId);
  return getVercelInferenceProvidersExcludingIgnored(
    provider?.ignore ?? [],
    provider?.only,
    providersInRegion
  );
}

function endpointsAdmitRegion(
  endpoints: readonly VercelEndpointRoutingInfo[] | null,
  provider: RegionRoutingSettings,
  region: OrganizationDataRegion
): boolean {
  return providersServingRegion(endpoints, provider, region).length > 0;
}

/**
 * Where Vercel serves a resolved (non-alias) System One model pinned to the region: the model's Vercel ID and the
 * providers the settings admit, and whether that is unknown because the metadata is unavailable.
 */
export async function getRegionalSystemOneRoute(
  modelId: string,
  provider: RegionRoutingSettings,
  region: OrganizationDataRegion
): Promise<{ vercelModelId: string; providers: string[]; coldDefault: boolean }> {
  const overrides = await readCachedWithSource(getVercelModelIdOverrides);
  const vercelModelId = mapResolvedModelIdToVercel(modelId, overrides.value);
  const { endpoints, coldDefault } = await getCachedVercelModelEndpointsForModelWithSource(
    vercelModelId,
    'evaluation'
  );
  return {
    vercelModelId,
    providers: providersServingRegion(endpoints, provider, region),
    coldDefault: coldDefault || overrides.coldDefault,
  };
}

/**
 * Whether Vercel can serve the model pinned to the inference region under the provider routing
 * and privacy settings: some endpoint that the settings admit must serve it in that region and
 * satisfy `data_collection: 'deny'` / `zdr: true` when set, since Vercel fails the request
 * rather than relax those guarantees.
 */
export async function canRouteToVercelInRegion(
  requestedModel: string,
  provider: OpenRouterProviderConfig | undefined,
  region: OrganizationDataRegion
): Promise<boolean> {
  const endpoints = await getCachedVercelLanguageModelEndpointsForModel(
    await mapModelIdToVercel(requestedModel)
  );
  return endpointsAdmitRegion(endpoints, provider, region);
}

/**
 * Whether admission can admit the model pinned to the inference region. Unlike the routing
 * checks, a cold metadata cache fails open so Vercel enforces the region on a catalog outage.
 */
export async function canRouteToVercelInRegionForAdmission(
  requestedModel: string,
  provider: OpenRouterProviderConfig | undefined,
  region: OrganizationDataRegion,
  modelType: NonNullable<GatewayModelWithEndpoints['type']> = 'language'
): Promise<boolean> {
  const { endpoints, coldDefault } = await getCachedVercelModelEndpointsForModelWithSource(
    await mapModelIdToVercel(requestedModel),
    modelType
  );
  return coldDefault || endpointsAdmitRegion(endpoints, provider, region);
}

/**
 * Whether a request to Vercel may name the model. Vercel must serve the model, and the request must
 * name it by a Kilo model ID: an OpenRouter ID or the OpenRouter-style ID
 * a Vercel-only model is listed under. Vercel's own spelling, such as `zai/glm-5` for `z-ai/glm-5`,
 * is rejected. Like `isValidOpenRouterModelId`, it assumes the model is valid while Vercel's model
 * list is unavailable, so requests through a user's own Vercel key keep working during a metadata
 * outage.
 */
export async function isValidVercelModelId(requestedModel: string) {
  const { vercelModels, vercelModelId, overrides } = await resolveVercelModel(requestedModel);
  if (vercelModels.size === 0) return true;
  if (!vercelModels.has(vercelModelId)) return false;

  if (mapVercelModelIdToOpenRouter(vercelModelId, overrides) !== requestedModel) {
    return isValidOpenRouterModelId(requestedModel);
  }
  if (!overrides.has(requestedModel)) return true;

  // A stale override can reverse a listed model to a retired alias. Only accept
  // an unlisted override key if no current OpenRouter ID covers its Vercel model.
  const openRouterIds = await getOpenRouterChatModelIdsFromDatabase();
  if (openRouterIds.has(requestedModel)) return true;
  for (const id of openRouterIds) {
    if (mapResolvedModelIdToVercel(id, overrides) === vercelModelId) return false;
  }
  return true;
}

/**
 * Whether Vercel serves the model and can honor the provider routing and privacy settings.
 * Returns false when `data_collection: 'deny'`, `zdr: true`, or a whole-provider `ignore` list
 * cannot be checked because Vercel's endpoint metadata is unavailable. `only` lists without
 * privacy constraints or whole-provider `ignore` fail open: the requested providers are still
 * forwarded to Vercel as `only`.
 */
export async function canRouteToVercel(
  requestedModel: string,
  provider: OpenRouterProviderConfig | undefined
) {
  const { vercelModels, vercelModelId } = await resolveVercelModel(requestedModel);
  if (!vercelModels.has(vercelModelId)) {
    console.debug(`[shouldRouteToVercel] model not found in Vercel model list`);
    return false;
  }

  if (provider?.data_collection === 'deny' || provider?.zdr === true) {
    const endpoints = await getCachedVercelLanguageModelEndpointsForModel(vercelModelId);
    if (!endpoints) {
      console.debug(
        '[shouldRouteToVercel] not routing to Vercel because endpoint privacy data is unavailable'
      );
      return false;
    }
    const eligibleProviders = endpointsSatisfyingPrivacy(endpoints, provider).map(
      endpoint => endpoint.providerId
    );
    if (
      getVercelInferenceProvidersExcludingIgnored(
        provider.ignore ?? [],
        provider.only,
        eligibleProviders
      ).length === 0
    ) {
      console.debug(
        '[shouldRouteToVercel] no Vercel inference providers satisfy the request privacy and routing settings'
      );
      return false;
    }
    return true;
  }

  if (provider) {
    const preferences = compileProviderPreferences(provider);
    if (preferences.only !== undefined || preferences.ignored.size > 0) {
      const { only, ignore = [] } = provider;
      const vercelInferenceProviders =
        await getCachedVercelInferenceProviderIdsForModel(vercelModelId);

      if (preferences.ignored.size > 0) {
        if (!vercelInferenceProviders) {
          console.debug(
            '[shouldRouteToVercel] not routing to Vercel because inference provider data is unavailable'
          );
          return false;
        }

        const effectiveOnly = getVercelInferenceProvidersExcludingIgnored(
          ignore,
          only,
          vercelInferenceProviders
        );
        if (effectiveOnly.length === 0) {
          console.debug(
            '[shouldRouteToVercel] no inference providers remain after applying provider preferences'
          );
          return false;
        }
      } else if (
        only &&
        !canRouteVercelModelWithAllowedProviders(vercelInferenceProviders, new Set(only))
      ) {
        console.debug(
          '[shouldRouteToVercel] none of the requested inference providers are available on Vercel'
        );
        return false;
      }
    }
  }

  return true;
}

function getConversationId(request: GatewayRequest): string | undefined {
  if (request.kind === 'generate_content') return undefined;
  const id = request.kind === 'messages' ? request.body.session_id : request.body.prompt_cache_key;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

// An explicit session ID makes Vercel pin the exact credential that served the
// session, keeping its prompt cache warm after a fallback.
// https://vercel.com/docs/ai-gateway/models-and-providers/session-affinity
function getSessionAffinityOptions(
  request: GatewayRequest
): Pick<NonNullable<VercelProviderConfig['gateway']>, 'sessionId' | 'sessionAffinity'> {
  const sessionId = getConversationId(request);
  return sessionId ? { sessionId, sessionAffinity: true } : { sessionAffinity: true };
}

function convertProviderSort(
  sort: OpenRouterProviderConfig['sort']
): GatewayProviderOptions['sort'] {
  switch (sort) {
    case 'price':
      return 'cost';
    case 'throughput':
      return 'tps';
    case 'latency':
      return 'ttft';
    default:
      return undefined;
  }
}

function getDataHandlingOptions(
  provider: Pick<OpenRouterProviderConfig, 'zdr' | 'data_collection'> | undefined
) {
  return {
    zeroDataRetention: provider?.zdr,
    disallowPromptTraining: provider?.data_collection === 'deny' || undefined,
  };
}

/**
 * The zone-scoped inference region both Vercel paths send. Vercel fails the request instead of
 * leaving the region once one is asked for.
 * https://vercel.com/docs/ai-gateway/security-and-compliance/regional-inference
 */
function inferenceRegionOptions(dataRegion: OrganizationDataRegion) {
  return { scope: 'zone', geoRegion: dataRegion } as const;
}

/**
 * The BYOK credentials to send Vercel, by Vercel provider id. `provider.ignore` is a routing
 * preference, not an authorization boundary, so it never removes the last credential: an empty map
 * would send `only: []` with `byok: {}`, dropping BYOK pinning so inference bills Kilo's Vercel
 * account while the request still counts as BYOK downstream and skips the zero-balance rejection in
 * the gateway route.
 */
function getByokProvidersExcludingIgnored(
  userByok: readonly BYOKResult[],
  ignoredProviders: ReadonlySet<string>
): Record<string, VercelInferenceProviderConfig[]> {
  const allByokProviders: Record<string, VercelInferenceProviderConfig[]> = {};
  const retainedByokProviders: Record<string, VercelInferenceProviderConfig[]> = {};
  for (const byokEntry of userByok) {
    const [key, list] = getVercelInferenceProviderConfigForUserByok(byokEntry);
    allByokProviders[key] = [...(allByokProviders[key] ?? []), ...list];
    if (!ignoredProviders.has(key)) {
      retainedByokProviders[key] = [...(retainedByokProviders[key] ?? []), ...list];
    }
  }
  return Object.keys(retainedByokProviders).length > 0 ? retainedByokProviders : allByokProviders;
}

/**
 * The BYOK half of a Vercel gateway config. `only` and `byok` are produced from one call so they
 * always name the same providers: a request that dropped a key from `byok` but kept its provider in
 * `only`, or the reverse, would lose the BYOK pinning this pair exists to keep.
 */
function byokGatewayOptions(
  userByok: readonly BYOKResult[],
  ignoredProviders: ReadonlySet<string>
): { only: string[]; byok: Record<string, VercelInferenceProviderConfig[]> } {
  const byok = getByokProvidersExcludingIgnored(userByok, ignoredProviders);
  return { only: Object.keys(byok), byok };
}

/**
 * The request-level fields both routing paths forward: the caller's sort
 * preference, data-handling choices and session affinity.
 *
 * Caller fallback models are not among them: `removeModelsFallback` deletes
 * `body.models` and `body.fallbacks` before any Vercel setting is built, so a
 * fallback id never reaches this gateway in either spelling.
 */
function getSharedGatewayOptions(
  request: GatewayRequest
): Pick<
  NonNullable<VercelProviderConfig['gateway']>,
  'sort' | 'zeroDataRetention' | 'disallowPromptTraining' | 'sessionId' | 'sessionAffinity'
> {
  const provider = request.body.provider;
  return {
    sort: convertProviderSort(provider?.sort),
    ...getDataHandlingOptions(provider),
    ...getSessionAffinityOptions(request),
  };
}

export function convertProviderOptions(
  requestToMutate: GatewayRequest,
  vercelInferenceProviders: string[] | null
): VercelProviderConfig {
  const provider = requestToMutate.body.provider;
  const only = effectiveVercelOnlyProviders(provider, vercelInferenceProviders);

  const serviceTier =
    requestToMutate.kind === 'generate_content' ? undefined : requestToMutate.body.service_tier;
  return {
    gateway: {
      only,
      order: provider?.order?.map(openRouterToVercelInferenceProviderId),
      serviceTier: serviceTier === 'flex' || serviceTier === 'priority' ? serviceTier : undefined,
      ...getSharedGatewayOptions(requestToMutate),
    },
  };
}

/**
 * The Vercel gateway options of a non-chat request, such as embeddings or System One. Provider keys
 * sent through Kilo's Vercel account travel as `byok`, restricted to their providers, as on chat;
 * the request's `provider.ignore` drops a key unless it would drop them all. Kilo's own route and
 * the owner's Vercel AI Gateway key carry the effective provider routing settings instead (`only`,
 * `ignore` and `order`, in Vercel's provider ids), and only Kilo's route a region (see
 * `getRouteInferenceRegion`); Vercel fails the request instead of leaving the region. Both carry
 * the data-handling choices.
 *
 * Vercel treats an empty `only` as no filter, so when the routing settings leave no provider that
 * serves the model, the result names the model's providers instead and the caller rejects the
 * request, as `canRouteToVercel` keeps chat off Vercel.
 */
export async function getNonChatGatewayOptions(params: {
  /** The model id the request sends to Vercel, after `mapModelIdToVercel`. */
  vercelModelId: string;
  userByok: readonly BYOKResult[] | null;
  provider:
    | Pick<OpenRouterProviderConfig, 'only' | 'ignore' | 'order' | 'zdr' | 'data_collection'>
    | undefined;
  dataRegion: OrganizationDataRegion | null;
  modelType?: NonNullable<GatewayModelWithEndpoints['type']>;
}): Promise<
  | { kind: 'routable'; gateway: NonNullable<VercelProviderConfig['gateway']> }
  /** `providers` holds the model's Vercel providers, when known. */
  | { kind: 'no-eligible-provider'; providers: string[] }
  | { kind: 'inference-region-refused'; region: OrganizationDataRegion }
> {
  const { vercelModelId, userByok, provider, dataRegion, modelType = 'language' } = params;
  const dataHandling = getDataHandlingOptions(provider);
  const providerKeys = userByok?.filter(byok => !isGatewayUserByokProviderId(byok.providerId));
  if (providerKeys && providerKeys.length > 0) {
    return {
      kind: 'routable',
      gateway: {
        ...byokGatewayOptions(providerKeys, getRequestIgnoredVercelProviderIds(provider)),
        ...dataHandling,
      },
    };
  }
  if (dataRegion) {
    const { endpoints, coldDefault } = await getCachedVercelModelEndpointsForModelWithSource(
      vercelModelId,
      modelType
    );
    if (!coldDefault && !endpointsAdmitRegion(endpoints, provider, dataRegion)) {
      return { kind: 'inference-region-refused', region: dataRegion };
    }
  }
  const preferences = compileProviderPreferences(provider);
  const vercelInferenceProviders =
    preferences.only !== undefined || preferences.ignored.size > 0
      ? await getCachedVercelInferenceProviderIdsForModel(vercelModelId)
      : null;
  // The chat path was already vetted by `canRouteToVercel`, so it sends a mapped `only` list even
  // when none of those providers is compatible. This path has no such check, so it rejects instead.
  const only =
    preferences.only !== undefined &&
    preferences.ignored.size === 0 &&
    hasVercelInferenceProviderFor(provider?.only ?? [], vercelInferenceProviders) === false
      ? []
      : effectiveVercelOnlyProviders(provider, vercelInferenceProviders);
  if (only?.length === 0) {
    return {
      kind: 'no-eligible-provider',
      providers: vercelInferenceProviders
        ? routableVercelProviderIds(vercelInferenceProviders, () => true)
        : [],
    };
  }
  return {
    kind: 'routable',
    gateway: {
      only,
      order: provider?.order?.map(openRouterToVercelInferenceProviderId),
      ...dataHandling,
      ...(dataRegion && { inferenceRegion: inferenceRegionOptions(dataRegion) }),
    },
  };
}

function parseCredentials<T>(
  input: string,
  schema: { parse(input: unknown): T },
  providerName: string
): T {
  try {
    return schema.parse(JSON.parse(input));
  } catch {
    throw new Error(`Failed to parse ${providerName} credentials`);
  }
}

export function getAnthropicProviderOptionsForVercel(
  request: GatewayRequest
): AnthropicProviderOptions | undefined {
  const anthropicOptions: AnthropicProviderOptions = {};

  if (request.kind === 'chat_completions' && request.body.verbosity) {
    anthropicOptions.effort = request.body.verbosity;
  }
  if (request.kind === 'responses' && request.body.text?.verbosity) {
    anthropicOptions.effort = request.body.text.verbosity;
  }

  if (Object.keys(anthropicOptions).length === 0) {
    return undefined;
  }

  return anthropicOptions;
}

export function getVercelInferenceProviderConfigForUserByok(
  provider: BYOKResult
): [VercelUserByokInferenceProviderId, VercelInferenceProviderConfig[]] {
  const key = VercelUserByokInferenceProviderIdSchema.parse(provider.providerId);

  const list = new Array<VercelInferenceProviderConfig>();

  if (key === VercelUserByokInferenceProviderIdSchema.enum.zai) {
    // A zai key sends two credentials, in this order: the Z.ai Coding Plan endpoint first, then the
    // plain credential. The plain entry stays so the same key also works against the standard Z.ai
    // endpoint. The Coding Plan entry exists for older keys, because requiring them to move to the
    // explicit Z.ai Coding Plan option would be a breaking change.
    list.push({
      apiKey: provider.decryptedAPIKey,
      baseURL: 'https://api.z.ai/api/coding/paas/v4',
    });
    list.push({ apiKey: provider.decryptedAPIKey });
    return [key, list];
  }

  if (key === VercelUserByokInferenceProviderIdSchema.enum.azure) {
    list.push(parseCredentials(provider.decryptedAPIKey, AzureCredentialsSchema, 'Azure'));
  } else if (key === VercelUserByokInferenceProviderIdSchema.enum.bedrock) {
    list.push(parseCredentials(provider.decryptedAPIKey, BedrockCredentialsSchema, 'AWS'));
  } else if (key === VercelUserByokInferenceProviderIdSchema.enum.vertex) {
    list.push(parseCredentials(provider.decryptedAPIKey, VertexCredentialsSchema, 'Google Vertex'));
  } else {
    list.push({ apiKey: provider.decryptedAPIKey });
  }
  return [key, list];
}

export async function applyVercelSettings(
  requestedModel: string,
  requestToMutate: GatewayRequest,
  userByok: BYOKResult[] | null,
  dataRegion: OrganizationDataRegion | null
) {
  if (userByok?.length === 0) {
    throw new Error('Invalid state: userByok should be null or not empty');
  }

  const vercelModelId = await mapModelIdToVercel(requestedModel);
  requestToMutate.body.model = vercelModelId;

  if (userByok) {
    // Only honor the caller's own `provider.ignore` here. `getProvider` has
    // already dropped keys outside the organization provider allow-list (see
    // `isVercelUserByokProviderAllowed`). Filtering by `provider.only` again
    // would also drop keys whose provider has no OpenRouter slug, which the
    // allow-list cannot name.
    const byokGateway = byokGatewayOptions(
      userByok,
      getRequestIgnoredVercelProviderIds(requestToMutate.body.provider)
    );

    // Pass request-scoped credentials and restrict routing to the corresponding providers.
    // Unlike Vercel's documented behavior, Vercel special-cases Kilo to never fall back to
    // system credentials when BYOK credentials fail, so BYOK requests are never billed to Kilo.
    // https://anaconda.slack.com/archives/C0BQLEKUCV9/p1792652138592319
    // Request-level data handling preferences travel with the request on every routing path,
    // so upstream providers receive the caller's retention and training choices consistently.
    // `order` and `serviceTier` apply to the managed path only.
    requestToMutate.body.providerOptions = {
      gateway: { ...byokGateway, ...getSharedGatewayOptions(requestToMutate) },
    };
  } else {
    const vercelInferenceProviders =
      await getCachedVercelInferenceProviderIdsForModel(vercelModelId);
    requestToMutate.body.providerOptions = convertProviderOptions(
      requestToMutate,
      vercelInferenceProviders
    );
  }

  // The caller passes a region only for a route Kilo pays for (see `getRouteInferenceRegion`).
  if (dataRegion && requestToMutate.body.providerOptions?.gateway) {
    requestToMutate.body.providerOptions.gateway.inferenceRegion =
      inferenceRegionOptions(dataRegion);
  }

  if (requestToMutate.body.providerOptions) {
    const anthropicOptions = getAnthropicProviderOptionsForVercel(requestToMutate);
    if (anthropicOptions) {
      requestToMutate.body.providerOptions.anthropic = anthropicOptions;
    }
  }

  delete requestToMutate.body.provider;
}
