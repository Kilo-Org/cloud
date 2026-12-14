import type {
  GatewayRequest,
  OpenRouterProviderConfig,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  GatewayUserByokProviderIdSchema,
  UserByokProviderIdSchema,
  getRequestIgnoredVercelProviderIds,
  type UserByokProviderId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  byokOwner,
  getByokKeyStates,
  getStoredByokKeys,
  type ByokKeysUnreadable,
  type ByokOwner,
  type ByokSourceDb,
  type StoredByokKeys,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import {
  createRoutingDecisionRecorder,
  type ByokCandidateSkipReason,
  type ByokUnservableReason,
  type PartnerSkipReason,
  type ProviderRoutingDecision,
  type RoutingDecisionRecorder,
} from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision';
import {
  classifyRequestedModel,
  isKeyPlanStep,
  planRoutes,
  type GatewayByokPlanStep,
  type KeyPlanStep,
  type RequestedModel,
  type RoutePlanInputs,
  type RoutePlanStep,
  type VercelByokPlanStep,
} from '@kilocode/web-shared/lib/ai-gateway/providers/route-plan';
import { InvalidByokPrivateProviderCredentialsError } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/direct-provider';
import { GatewayRoutingConfigUnavailableError } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-config';
import { shouldRouteToVercel } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import { withIgnoredProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic';
import { OPENAI_CHATGPT_PROVIDER_ID } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/provider-id';
import type { User } from '@kilocode/db/schema';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import type { AnonymousUserContext } from '@kilocode/web-shared/lib/anonymous';
import { isAnonymousContext } from '@kilocode/web-shared/lib/anonymous';
import {
  GatewayChatApiKindSchema,
  type BYOKResult,
  type GatewayChatApiKind,
  type Provider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import {
  createUserOpenRouterProvider,
  OPENROUTER,
} from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import {
  createUserVercelAiGatewayProvider,
  VERCEL_AI_GATEWAY,
} from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import { KILO_GATEWAY_CHAT_APIS } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/gateway-provider';
import {
  createDirectByokGatewayProvider,
  getDirectByokCatalogModelId,
  getDirectByokKeyLabel,
  getDirectByokModelChatApis,
  getDirectByokPolicyTarget,
  servesModelInCatalogMode,
  type DirectByokPolicyTarget,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import type {
  DirectByokModel,
  DirectByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import {
  checkOpenAiChatGptByok,
  openAiChatGptOwnerCandidates,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import { readOpenAiChatGptConnectionState } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import {
  checkClaudeBilling,
  claudeBillingLinkTakesRequests,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/routing';
import { isKiloCatalogModelId } from '@kilocode/web-shared/lib/ai-gateway/byok/servable-catalog-model';
import { resolveOpenRouterModelAlias } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import * as z from 'zod';
import { getReasoningEffort } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/request-helpers';
import { isReasoningExplicitlyDisabled } from '@kilocode/web-shared/lib/ai-gateway/providers/request-helpers';
import { getSupportedReasoningEfforts } from '@kilocode/web-shared/lib/ai-gateway/providers/legacy-variants';
import {
  ReasoningDetailsTransform,
  ReasoningEffortSchema,
  type CustomLlmCredentials,
  type CustomPricingTiers,
} from '@kilocode/db/schema-types';
import {
  allowsAnonymousCustomLlm,
  findPartnerCustomLlm,
  isPublicCustomLlm,
  type CustomLlm,
  type PartnerCustomLlm,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { getCustomLlmApiKinds } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/api-kinds';
import { withReasoningEffortMap } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/reasoning-effort-map';
import {
  buildDirectProvider,
  type DirectUpstreamAuth,
} from '@kilocode/web-shared/lib/ai-gateway/providers/build-direct-provider';
import { getGoogleServiceAccountAccessToken } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/google-service-account';
import { userHasCustomLlmAccess } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/access';
import { isCustomLlmDeniedInCountry } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/country-deny-list';
import { readCustomLlmCredentials } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/credentials-encryption';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import {
  resolveEmbeddingOrDecisionRoute,
  resolveTranscriptionRoute,
  type NonChatKiloCreditsFallbackRefused,
} from '@kilocode/web-shared/lib/ai-gateway/providers/non-chat-routes';
import {
  getPartnerSession,
  hasRecentPartnerUpstreamError,
  rememberPartnerUpstreamError,
} from '@kilocode/web-shared/lib/ai-gateway/providers/partner-upstream-error-cache';
import {
  removePaidServerFeatures,
  requestsPaidServerFeatures,
} from '@kilocode/web-shared/lib/ai-gateway/providers/remove-paid-server-features';
import {
  getLocalFakeLlmProvider,
  getLocalFakeTranscriptionProvider,
  isLocalFakeDeterministicModel,
  isLocalFakeLlmEnabled,
} from '@kilocode/web-shared/lib/ai-gateway/local-fake-llm';

/** One way to serve the request: the upstream provider and the credential that pays for it. */
export type ProviderRoute = {
  provider: Provider;
  userByok: BYOKResult[] | null;
  readonly isFree: boolean;
  /** Skip paid-auth and organization policy checks. Used by bespoke direct-byok
   *  ids and non-public custom_llm2 because both already require explicit admin
   *  opt-in. A request that is neither free nor user funded still needs a
   *  balance. */
  bypassAccessCheck: boolean;
  /** Skip only the zero-balance paid-model block. Set when a user credential
   *  outside Kilo credits pays for the request, such as the ChatGPT
   *  subscription, while abuse and organization policy checks still apply. */
  skipBalanceCheck?: boolean;
  /** What Kilo bills for the route instead of the model's own pricing. Set on partner routes. */
  customLlmPricing?: CustomPricingTiers;
  /** What the organization policy checks when a direct BYOK key serves a catalog id. */
  directByokPolicyTarget?: DirectByokPolicyTarget;
  /** Called when the route's upstream answers with a failure the client did not cause by leaving. */
  onUpstreamFailure?: () => void;
  /**
   * Kilo's own route, failed over to after every BYOK route of the request failed upstream,
   * because the owner's setting allows falling back to Kilo credits.
   */
  kiloCreditsFallback?: true;
};

/** Resolves a route. A BYOK key is decrypted only when its route is resolved. */
export type ResolveProviderRoute = () => Promise<ProviderRoute>;

/** Resolves a failover route, or null when its key turns out to be unreadable. */
export type ResolveFailoverProviderRoute = () => Promise<ProviderRoute | null>;

export type GetProviderProviderResult = {
  kind: 'provider';
  /**
   * The routes that can serve the request, in order. The first takes it; a later route is tried
   * only when the upstream of every route before it failed. Only the owner's BYOK keys follow a
   * BYOK key, never another payer's route. When the owner's setting allows falling back to Kilo
   * credits, the owner's serving keys also follow a ChatGPT or Claude billing route, and Kilo's own
   * route comes last (`ProviderRoute.kiloCreditsFallback`). Kilo's own route follows a partner
   * route, which Kilo also pays for.
   */
  routes: readonly [ResolveProviderRoute, ...ResolveFailoverProviderRoute[]];
};

function servedBy(route: ProviderRoute): GetProviderProviderResult {
  return { kind: 'provider', routes: [async () => route] };
}

/** A bespoke direct BYOK id whose key serves only catalog ids. */
export type DirectByokCatalogOnlyResult = {
  kind: 'direct-byok-catalog-only';
  /** The caller's key, as `getDirectByokKeyLabel` names it. */
  keyLabel: string;
  /** The catalog id that serves the same model through the key, when one exists. */
  catalogModelId: string | null;
};

export type GetProviderResult =
  | GetProviderProviderResult
  /**
   * The private provider model id names no enabled private provider model of the caller's organization, or the
   * private provider's credentials are unusable. Answered like an unknown model.
   */
  | { kind: 'byok-private-provider-unavailable' }
  /**
   * The KMS service did not open the caller's enabled ChatGPT connection, such as during an
   * outage. Serving the request another way would bill Kilo credits instead of the plan.
   */
  | { kind: 'chatgpt-connection-unreadable' }
  /**
   * The KMS service opened none of the caller's BYOK keys that would serve the request, such as
   * during an outage, and the owner's setting does not allow Kilo credits instead. `providerModelId`:
   * the request named a provider's own model id, which no other route serves whatever the setting.
   */
  | { kind: 'byok-key-unreadable'; providerModelId?: true }
  /**
   * The owner's Claude billing connection cannot bill. Serving the request any
   * other way would spend a different payer's allowance without telling them.
   */
  | { kind: 'claude-billing-unavailable'; message: string; retryable?: boolean }
  /**
   * The organization's Claude connection was linked by a person who is gone.
   * Only an organization owner reconnecting it changes the outcome, so the
   * request fails readably instead of on another billing path.
   */
  | { kind: 'claude-billing-reconnect'; message: string }
  /** The id is a custom LLM the caller may not use, or its stored credentials are unusable. */
  | { kind: 'custom-llm-unavailable' }
  /**
   * The KMS service did not open the stored credentials of a custom LLM the caller may use, such as
   * during an outage. A custom LLM owns its id, so no other upstream serves the request.
   */
  | { kind: 'custom-llm-credential-unreadable' }
  | DirectByokCatalogOnlyResult
  | DirectByokUnsupportedApiKindResult
  /**
   * A BYOK route the owner configured for the request could not serve it, and the owner's setting
   * does not allow falling back to Kilo credits. `reasons` lists each route and why, in the order
   * routing found them.
   */
  | { kind: 'byok-kilo-credits-fallback-refused'; reasons: ByokUnservableReason[] };

/**
 * Tracks the BYOK routes that could not serve a request, and applies the owner's Kilo-credits
 * fallback setting to them (see `kilo-credits-fallback.ts`).
 */
function createKiloCreditsFallback(enabled: boolean, decision: RoutingDecisionRecorder) {
  const reasons: ByokUnservableReason[] = [];
  const record = (outcome: 'fell-back' | 'refused') =>
    decision.step({ step: 'kilo-credits-fallback', outcome, reasons: [...reasons] });
  return {
    enabled,
    note(reason: ByokUnservableReason) {
      reasons.push(reason);
    },
    /** Records that the setting refused the fallback, and returns the result that explains it. */
    refuse<T extends GetProviderResult>(result: T): T {
      record('refused');
      return result;
    },
    /**
     * Applied when routing reaches Kilo's route: null when the request may take it, or the
     * refusal when a configured BYOK route could not serve and the setting is off.
     */
    atKiloRoute(): GetProviderResult | null {
      if (reasons.length === 0) return null;
      if (enabled) {
        record('fell-back');
        return null;
      }
      return this.refuse({ kind: 'byok-kilo-credits-fallback-refused', reasons: [...reasons] });
    },
  };
}

/**
 * No key serves the catalog id over the request's API, but a catalog-mode direct BYOK key serves it
 * over another. BYOK requests are never billed to Kilo, so the request fails with the API mismatch,
 * known without decrypting the key or authenticating with its upstream.
 */
export type DirectByokUnsupportedApiKindResult = {
  kind: 'direct-byok-unsupported-api-kind';
  providerId: UserByokProviderId;
  /** The caller's key, as `getDirectByokKeyLabel` names it. */
  keyLabel: string;
  supportedApiKinds: GatewayChatApiKind[];
};

async function directByokRoute(
  directByok: DirectByokProvider,
  directByokModel: DirectByokModel,
  credential: BYOKResult,
  request: GatewayRequest,
  servesCatalogId: boolean
): Promise<ProviderRoute> {
  const upstream = await directByok.resolveUpstream({
    credential: credential.decryptedAPIKey,
    model: directByokModel,
    stream: request.body.stream === true,
  });
  return {
    provider: createDirectByokGatewayProvider(directByok, directByokModel, upstream, {
      servesCatalogId,
    }),
    userByok: [{ decryptedAPIKey: credential.decryptedAPIKey, providerId: credential.providerId }],
    // The key's owner pays its upstream, never Kilo, whatever the id looks like: a bespoke id is
    // named by its provider or organization, and catalog-mode keys never serve free models.
    isFree: false,
    // Organization model and provider policies cover catalog ids. A bespoke id is only served by a
    // key outside catalog mode, which stays exempt as before.
    bypassAccessCheck: !servesCatalogId,
    directByokPolicyTarget: getDirectByokPolicyTarget(directByok),
  };
}

type UnavailablePrivateModelReason =
  | Extract<RequestedModel, { kind: 'unavailable-private-model' }>['reason']
  | 'no-organization'
  | 'invalid-credentials';

/** A private provider model id its private provider cannot serve, answered like an unknown model. */
function rejectPrivateModel(
  providerId: string,
  reason: UnavailablePrivateModelReason,
  decision: RoutingDecisionRecorder
): GetProviderResult {
  decision.step({
    step: 'direct-byok-model',
    outcome: 'rejected',
    provider_id: providerId,
    reason,
  });
  return { kind: 'byok-private-provider-unavailable' };
}

/**
 * Direct BYOK model IDs name their provider, such as `neuralwatt/...`, and the request goes straight
 * to that provider with the stored key, bypassing Kilo's gateways. A key in catalog mode instead
 * serves the catalog ids its provider maps. An organization's private provider owns its model ids, so when
 * it cannot serve one, no other route may.
 */
async function resolveDirectByokModel(
  directByok: DirectByokProvider,
  directByokModel: DirectByokModel,
  request: GatewayRequest,
  /** The owner's keys, from the read that classified the id, or null when the caller cannot own keys. */
  storedKeys: StoredByokKeys | null,
  decision: RoutingDecisionRecorder
): Promise<GetProviderResult | null> {
  const providerId = directByok.id;
  // The key comes from the read that produced `directByok`, so a private provider's URL and
  // credential always belong to the same saved definition, even while it is being updated.
  const key = storedKeys?.keys.find(candidate => candidate.providerId === providerId);
  if (!storedKeys || !key?.isEnabled) {
    if (directByok.private_provider) return rejectPrivateModel(providerId, 'no-key', decision);
    decision.step({
      step: 'direct-byok-model',
      outcome: 'skipped',
      provider_id: providerId,
      reason: key ? 'disabled' : 'no-key',
    });
    return null;
  }
  if (servesModelInCatalogMode(key, directByok, directByokModel)) {
    const catalogModelId = await getDirectByokCatalogModelId(directByokModel);
    decision.step({
      step: 'direct-byok-model',
      outcome: 'rejected',
      provider_id: providerId,
      reason: 'catalog-only',
      catalog_model_id: catalogModelId,
    });
    return {
      kind: 'direct-byok-catalog-only',
      keyLabel: getDirectByokKeyLabel(directByok),
      catalogModelId,
    };
  }
  const decryption = await storedKeys.decrypt(providerId);
  if (decryption.kind === 'unreadable') {
    // The id names its provider, so no other route serves it and the Kilo-credits fallback does
    // not apply: Kilo's gateways do not list a provider's own model ids or a private provider's.
    decision.step({
      step: 'direct-byok-model',
      outcome: 'rejected',
      provider_id: providerId,
      reason: 'unreadable-credential',
    });
    return { kind: 'byok-key-unreadable', providerModelId: true };
  }
  let route: ProviderRoute;
  try {
    route = await directByokRoute(
      directByok,
      directByokModel,
      decryption.credential,
      request,
      false
    );
  } catch (error) {
    if (!(error instanceof InvalidByokPrivateProviderCredentialsError)) throw error;
    console.error('[getProvider] Private provider credentials are invalid', { providerId });
    return rejectPrivateModel(providerId, 'invalid-credentials', decision);
  }
  decision.step({ step: 'direct-byok-model', outcome: 'selected', provider_id: providerId });
  return servedBy(route);
}

async function isEligibleForCustomLlm(
  customLlm: CustomLlm,
  user: User | AnonymousUserContext,
  organizationId: string | undefined
) {
  // An anonymous caller has no balance to bill.
  if (isAnonymousContext(user))
    return (
      allowsAnonymousCustomLlm(customLlm.definition) && (await isFreeModel(customLlm.public_id))
    );
  if (isPublicCustomLlm(customLlm.definition)) return true;
  if (!organizationId) return false;
  return await userHasCustomLlmAccess(customLlm.definition, organizationId, user.id);
}

async function resolveCustomLlmAuth(
  credentials: CustomLlmCredentials
): Promise<DirectUpstreamAuth> {
  switch (credentials.type) {
    case 'api_key':
      return { type: 'api_key', apiKey: credentials.api_key, apiKeyHeader: null };
    case 'x-api-key':
      return { type: 'api_key', apiKey: credentials.api_key, apiKeyHeader: 'x-api-key' };
    case 'service_account':
      return {
        type: 'api_key',
        apiKey: await getGoogleServiceAccountAccessToken(credentials),
        apiKeyHeader: null,
      };
    case 'secure_proxy':
      return { type: 'secure_proxy', credentials };
    case 'aws_bedrock':
      return { type: 'aws_bedrock', credentials };
  }
}

/**
 * A custom LLM owns its id: a caller without access, including one from a
 * denied country, or a definition with unusable credentials, must not fall back
 * to another upstream for the same id.
 */
async function resolveCustomLlmProvider(
  customLlm: CustomLlm,
  user: User | AnonymousUserContext,
  organizationId: string | undefined,
  countryCode: string | null,
  decision: RoutingDecisionRecorder
): Promise<GetProviderResult> {
  const { definition } = customLlm;
  const isPublic = isPublicCustomLlm(definition);
  const visibility = isPublic ? 'public' : 'private';
  const reject = (
    reason: 'country-denied' | 'not-eligible' | 'invalid-credentials'
  ): GetProviderResult => {
    decision.step({ step: 'custom-llm', outcome: 'rejected', visibility, reason });
    return { kind: 'custom-llm-unavailable' };
  };
  if (isCustomLlmDeniedInCountry(definition, countryCode)) return reject('country-denied');
  if (!(await isEligibleForCustomLlm(customLlm, user, organizationId))) {
    return reject('not-eligible');
  }
  const read = await readCustomLlmCredentials(customLlm.encrypted_api_key);
  if (read.kind === 'unreadable') {
    // The cause may carry KMS response details, so only its type is logged.
    console.error('Custom LLM credentials could not be decrypted', customLlm.public_id, {
      errorType: read.cause instanceof Error ? read.cause.name : 'unknown',
    });
    decision.step({
      step: 'custom-llm',
      outcome: 'rejected',
      visibility,
      reason: 'unreadable-credential',
    });
    return { kind: 'custom-llm-credential-unreadable' };
  }
  if (read.kind === 'invalid') {
    console.error('Custom LLM credentials are missing or invalid', customLlm.public_id);
    return reject('invalid-credentials');
  }
  const { credentials } = read;

  decision.step({ step: 'custom-llm', outcome: 'selected', visibility });
  const provider = buildDirectProvider(
    isPublic ? 'custom-public' : 'custom',
    getCustomLlmApiKinds(definition),
    definition,
    await resolveCustomLlmAuth(credentials)
  );
  return servedBy({
    provider: isPublic ? withoutPaidServerFeatures(provider) : provider,
    userByok: null,
    isFree: await isFreeModel(customLlm.public_id),
    bypassAccessCheck: !isPublic,
  });
}

/**
 * A public custom LLM serves anyone on Kilo's credential, so like free models it
 * drops paid server features before the definition's own `extra_body` applies,
 * even when it sets pricing. Private custom LLMs keep them unless their id is free.
 */
function withoutPaidServerFeatures(provider: Provider): Provider {
  return {
    ...provider,
    async transformRequest(context) {
      removePaidServerFeatures(provider, context.model, context.request, context.kilo_user_id);
      await provider.transformRequest(context);
    },
  };
}

/** Whether the provider settings let the partner's provider serve the request. */
function providerSettingsAllowPartner(
  partner: PartnerCustomLlm,
  provider: OpenRouterProviderConfig | undefined,
  allowedProviders: ReadonlySet<string> | undefined
): boolean {
  // The slug schema keeps partner slugs lowercase; callers may send provider ids in any case.
  const slug = partner.definition.partner.inference_provider;
  const names = (providerIds: Iterable<string>) =>
    [...providerIds].some(providerId => providerId.toLowerCase() === slug);
  if (allowedProviders && !names(allowedProviders)) return false;
  if (!provider) return true;
  if (provider.only && !names(provider.only)) return false;
  if (provider.ignore && names(provider.ignore)) return false;
  if (provider.allow_fallbacks === false && provider.order && !names(provider.order)) {
    return false;
  }
  // The partner bills its own pricing, which a price ceiling does not cover.
  if (provider.max_price) return false;
  // Kilo does not vouch for zero data retention on any custom LLM, partners included.
  if (provider.zdr === true) return false;
  if (provider.data_collection === 'deny' && partner.definition.may_train_on_prompts !== false) {
    return false;
  }
  return true;
}

/**
 * The reasoning effort the upstream receives, following the partner's reasoning transform: an
 * explicit disable is `none`, otherwise the effort the request carries for its API kind. The
 * `reasoning-content` and `reasoning` transforms drop the `reasoning` object and forward only its
 * effort, behind an existing `reasoning_effort`, so `reasoning.enabled: false` does not reach the
 * upstream there and `reasoning_effort` wins over `reasoning.effort`. Null when the request
 * carries no effort, even though `mistral-thinking` then sends `high`, after
 * `reasoning_effort_map`: the partner is not skipped for an effort the client did not choose.
 */
function getUpstreamReasoningEffort(
  request: GatewayRequest,
  transform: ReasoningDetailsTransform | undefined
): string | null {
  const replacesReasoningObject =
    transform === ReasoningDetailsTransform.ReasoningContent ||
    transform === ReasoningDetailsTransform.Reasoning;
  if (replacesReasoningObject && request.kind === 'chat_completions') {
    const effort = request.body.reasoning_effort ?? request.body.reasoning?.effort;
    if (effort) return effort;
    // The transform drops the reasoning object, so a disable inside it never reaches the upstream.
    const disabledOutsideReasoningObject =
      request.body.enable_thinking === false || request.body.thinking?.type === 'disabled';
    return disabledOutsideReasoningObject ? 'none' : null;
  }
  if (isReasoningExplicitlyDisabled(request)) return 'none';
  return getReasoningEffort(request);
}

/**
 * Whether the partner declares its supported efforts and the request asks for one it lacks, once
 * the definition's `reasoning_effort_map` has rewritten it.
 */
function requestsUnsupportedReasoningEffort(
  partner: PartnerCustomLlm,
  request: GatewayRequest
): boolean {
  const { definition } = partner;
  const supported = getSupportedReasoningEfforts(definition.opencode_settings?.reasoning_options);
  if (!supported) return false;
  const effort = ReasoningEffortSchema.safeParse(
    getUpstreamReasoningEffort(
      withReasoningEffortMap(request, definition.reasoning_effort_map),
      definition.reasoning_details_transform
    )
  );
  return effort.success && !supported.has(effort.data);
}

/**
 * A partner serves the catalog model ahead of Kilo's gateway route, which stays behind it as the
 * failover; see `CustomLlmPartnerSchema`. Returns the skip reason when the partner may not serve.
 */
async function resolvePartnerRoute(
  partner: PartnerCustomLlm,
  input: GetProviderInput,
  isFree: boolean
): Promise<ProviderRoute | PartnerSkipReason> {
  const { definition } = partner;
  if (!getCustomLlmApiKinds(definition).includes(input.request.kind)) {
    return 'unsupported-api-kind';
  }
  // Only the gateways run and bill plugins and server tools, so the gateway serves those requests.
  if (requestsPaidServerFeatures(input.request)) return 'server-features';
  if (input.boundedSpending) return 'bounded-spending';
  // Implied by an inference region, which admits only Kilo's Vercel AI Gateway route.
  if (input.openRouterDisabled) return 'openrouter-disabled';
  const session = getPartnerSession(input.request, input.taskId, input.user.id, partner.public_id);
  // Started now so the Redis read overlaps the provider settings lookups. It never rejects.
  const recentUpstreamError = session ? hasRecentPartnerUpstreamError(session) : null;
  const providerConfig = withIgnoredProviders(
    await input.getRoutingProviderConfig(),
    input.kiloIgnoredProviders ?? []
  );
  if (!providerSettingsAllowPartner(partner, providerConfig, await input.getAllowedProviders())) {
    return 'provider-settings';
  }
  // The partner would answer 400, and the failover would cost a wasted round trip.
  if (requestsUnsupportedReasoningEffort(partner, input.request)) {
    return 'unsupported-reasoning-effort';
  }
  // Once the session's prompt cache sits with Kilo's route, returning to the partner would
  // discard it, and the partner may still be failing.
  if (await recentUpstreamError) return 'recent-upstream-error';
  // Unlike a custom LLM that owns its id, a partner has a fallback, so unusable
  // credentials skip it instead of failing the request.
  let auth: DirectUpstreamAuth;
  try {
    const read = await readCustomLlmCredentials(partner.encrypted_api_key);
    if (read.kind === 'unreadable') throw read.cause;
    if (read.kind === 'invalid') throw new Error('missing or unparseable');
    auth = await resolveCustomLlmAuth(read.credentials);
  } catch (error) {
    console.error('Partner custom LLM credentials are unusable', partner.public_id, {
      errorType: error instanceof Error ? error.name : 'unknown',
    });
    return 'invalid-credentials';
  }
  return {
    provider: {
      ...buildDirectProvider('partner', getCustomLlmApiKinds(definition), definition, auth),
      inferenceProviderId: definition.partner.inference_provider,
    },
    userByok: null,
    isFree,
    bypassAccessCheck: false,
    customLlmPricing: definition.pricing,
    ...(session ? { onUpstreamFailure: () => rememberPartnerUpstreamError(session) } : {}),
  };
}

function gatewayRoutedByokRoute(
  step: VercelByokPlanStep | GatewayByokPlanStep,
  key: BYOKResult,
  isFree: boolean
): ProviderRoute {
  return {
    provider:
      step.route === 'vercel-byok'
        ? VERCEL_AI_GATEWAY
        : step.providerId === 'vercel-ai-gateway'
          ? createUserVercelAiGatewayProvider(key.decryptedAPIKey)
          : createUserOpenRouterProvider(key.decryptedAPIKey),
    userByok: [key],
    isFree,
    bypassAccessCheck: false,
  };
}

export type GetProviderInput = {
  requestedModel: string;
  request: GatewayRequest;
  user: User | AnonymousUserContext;
  organizationId: string | undefined;
  /** The platform caller for a service run; see `OpenAiChatGptRoutingInput`. */
  botId?: string | undefined;
  /**
   * Serve only the route Kilo pays for: no stored key, no ChatGPT connection, no Claude
   * billing connection, no partner route. A measurement run needs one identical transport for
   * every payer, and a payer's own key would both change what is measured and bill a
   * different account. Organization model and provider policy still apply.
   */
  managedRoutesOnly?: boolean;
  /** The provider routing settings, from the organization or group policy and otherwise the
   * request's own `provider`. Decides whether the Vercel AI Gateway key serves and which gateway
   * Kilo's route uses. Direct BYOK and custom LLM routes do not use it. */
  getRoutingProviderConfig: () => Promise<OpenRouterProviderConfig | undefined>;
  /** Kilo's own provider exclusions for the model (see `getByokOnlyProviders`).
   * They apply to routes Kilo pays for, never to a user's own gateway key. */
  kiloIgnoredProviders?: string[];
  /** The organization's gateway settings disable OpenRouter; see `VercelRoutingInput`. */
  openRouterDisabled?: boolean;
  /** The request carries a spend ceiling. Only a provider that can cap the
   * price of the route it serves may take it. */
  boundedSpending?: boolean;
  /** The OpenRouter provider slugs the organization policy allows for the model, or undefined
   * when it does not restrict providers. Provider keys sent through Vercel must honor it (see
   * `isVercelUserByokProviderAllowed`). */
  getAllowedProviders: () => Promise<ReadonlySet<string> | undefined>;
  /** Whether the organization policy admits the model served by a catalog-mode direct BYOK key
   * with this policy target (see `getDirectByokPolicyTarget` and `isModelAllowedForProviderKey`).
   * Keys it rejects are skipped. */
  isDirectByokProviderAllowed: (target: DirectByokPolicyTarget) => Promise<boolean>;
  /** The caller's Vercel IP country, for custom LLM country deny lists. */
  countryCode?: string | null;
  /** The `x-kilocode-taskid` header, from which the upstream prompt cache key is derived. */
  taskId?: string | null;
  /** Receives the steps and BYOK candidates behind the result, when the call returns. */
  onDecision?: (decision: ProviderRoutingDecision) => void;
  /**
   * The caller's stored keys, for a request that already reads them before routing. Omitted, the
   * keys are read here, at most once.
   */
  loadStoredByokKeys?: () => Promise<StoredByokKeys>;
  /**
   * The owner's "fall back to Kilo credits when BYOK cannot serve" setting
   * (`resolveByokKiloCreditsFallback`). Ignored for anonymous callers, who have no BYOK.
   */
  byokKiloCreditsFallback: boolean;
  /**
   * The request named an auto model, which picked `requestedModel`. Its caller left the choice of
   * model to Kilo and pays Kilo credits for that choice anyway, so falling back is always allowed.
   */
  autoModel?: boolean;
};

/** The model a request is served and billed as, and that model's free class. */
type ServedModel = {
  readonly id: string;
  readonly isFree: boolean;
  readonly aliasUnavailable: boolean;
};

export async function getProvider(input: GetProviderInput): Promise<GetProviderResult> {
  const { user, organizationId } = input;
  const decision = createRoutingDecisionRecorder({
    requested_model: input.requestedModel,
    api_kind: input.request.kind,
    owner_type: isAnonymousContext(user) ? 'anonymous' : organizationId ? 'organization' : 'user',
    ...(isAnonymousContext(user)
      ? {}
      : {
          byok_kilo_credits_fallback: input.autoModel === true || input.byokKiloCreditsFallback,
          byok_kilo_credits_fallback_source: input.autoModel ? 'auto-model' : 'setting',
        }),
  });
  // The free class belongs to the model that is served and billed, which a `~` alias names by its target.
  let aliasUnavailable = false;
  const servedModel = await resolveOpenRouterModelAlias(input.requestedModel, () => {
    aliasUnavailable = true;
  });
  const result = await selectProvider(input, decision, {
    id: servedModel,
    aliasUnavailable,
    isFree: await isFreeModel(servedModel),
  });
  if (input.onDecision) {
    const decided =
      result.kind === 'provider'
        ? { kind: 'provider' as const, ...(await result.routes[0]()) }
        : result.kind === 'direct-byok-unsupported-api-kind'
          ? {
              kind: 'provider' as const,
              provider: { type: 'direct-byok' as const },
              userByok: [{ providerId: result.providerId }],
              isFree: false,
            }
          : result;
    try {
      input.onDecision(decision.finish(decided));
    } catch (error) {
      console.error('[getProvider] failed to report the routing decision', {
        errorType: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  return result;
}

/** Why routing passes over a key at its own rank, or null when the key takes the request there. */
function reasonToPass(step: KeyPlanStep): ByokCandidateSkipReason | null {
  if (step.decision !== 'serves') return step.decision;
  return step.route === 'vercel-byok' && step.ignoredByRequest ? 'ignored-by-request' : null;
}

type ByokSkippedKey = { providerId: UserByokProviderId; reason: ByokCandidateSkipReason };

/**
 * Serves the request with the first step of its route plan that can take it. The plan is built from
 * key metadata; only the key that takes the request is decrypted, and the ChatGPT connection is
 * read only when routing reaches it.
 */
/**
 * Kilo's own route for a managed-only call. It keeps the gateway choice the organization's
 * settings imply and never reaches a partner route, so every payer of a case is measured on the
 * same transport with the same effort.
 */
async function kiloRouteFor(
  input: GetProviderInput,
  requestedModel: string,
  isFree: boolean,
  decision: RoutingDecisionRecorder
): Promise<GetProviderResult> {
  const { kiloIgnoredProviders = [], boundedSpending = false, openRouterDisabled = false } = input;
  decision.step({ step: 'managed-routes-only' });
  const routesToVercel = await shouldRouteToVercel(
    { requestedModel, boundedSpending, openRouterDisabled },
    async () => withIgnoredProviders(await input.getRoutingProviderConfig(), kiloIgnoredProviders)
  );
  decision.step({
    step: 'kilo',
    outcome: 'selected',
    gateway: routesToVercel ? 'vercel' : 'openrouter',
    bounded_spending: boundedSpending,
    kilo_ignored_providers: kiloIgnoredProviders,
  });
  return servedBy({
    provider: routesToVercel ? VERCEL_AI_GATEWAY : OPENROUTER,
    userByok: null,
    isFree,
    bypassAccessCheck: false,
  });
}

async function selectProvider(
  input: GetProviderInput,
  decision: RoutingDecisionRecorder,
  served: ServedModel
): Promise<GetProviderResult> {
  const { requestedModel, request, user, organizationId, botId } = input;
  const isFree = served.isFree;

  if (isLocalFakeLlmEnabled() && isLocalFakeDeterministicModel(requestedModel)) {
    const localFakeProvider = getLocalFakeLlmProvider();
    if (localFakeProvider) {
      decision.step({ step: 'local-fake-llm', outcome: 'selected' });
      return servedBy({
        provider: localFakeProvider,
        userByok: null,
        isFree: true,
        bypassAccessCheck: true,
      });
    }
  }

  let storedKeys: Promise<StoredByokKeys> | undefined;
  const loadStoredKeys = () =>
    (storedKeys ??=
      input.loadStoredByokKeys?.() ??
      getStoredByokKeys(readDb, byokOwner(user.id, organizationId)));
  const loadKeys = isAnonymousContext(user) ? null : async () => (await loadStoredKeys()).keys;

  const model = await classifyRequestedModel(requestedModel, loadKeys);
  if (model.kind === 'custom-llm') {
    return await resolveCustomLlmProvider(
      model.customLlm,
      user,
      organizationId,
      input.countryCode ?? null,
      decision
    );
  }
  decision.step({ step: 'custom-llm', outcome: 'skipped', reason: 'no-match' });
  if (model.kind === 'unavailable-private-model') {
    // Private providers belong to organizations; outside one, a private provider id names nothing.
    const reason = isAnonymousContext(user) || !organizationId ? 'no-organization' : model.reason;
    return rejectPrivateModel(model.providerId, reason, decision);
  }
  if (input.managedRoutesOnly) {
    // A measurement run must use one identical transport for every payer: no stored key, no
    // ChatGPT connection, no Claude billing connection, no partner route. Straight to Kilo's
    // own route, whose organization policy still applies.
    return kiloRouteFor(input, requestedModel, isFree, decision);
  }
  const fallback = createKiloCreditsFallback(
    !isAnonymousContext(user) && (input.autoModel === true || input.byokKiloCreditsFallback),
    decision
  );
  if (model.kind === 'direct-byok-model') {
    const result = await resolveDirectByokModel(
      model.provider,
      model.model,
      request,
      isAnonymousContext(user) ? null : await loadStoredKeys(),
      decision
    );
    if (result) return result;
  } else {
    decision.step({ step: 'direct-byok-model', outcome: 'skipped', reason: 'no-match' });
  }

  let kiloGateway: Promise<'vercel' | 'openrouter'> | undefined;
  /** The gateway of Kilo's own route for the request. */
  const kiloGatewayOf = () =>
    (kiloGateway ??= shouldRouteToVercel(
      {
        requestedModel,
        boundedSpending: input.boundedSpending ?? false,
        openRouterDisabled: input.openRouterDisabled ?? false,
      },
      async () =>
        withIgnoredProviders(
          await input.getRoutingProviderConfig(),
          input.kiloIgnoredProviders ?? []
        )
    ).then(routesToVercel => (routesToVercel ? 'vercel' : 'openrouter')));
  /** Kilo's own gateway route for the request, paid with Kilo credits. */
  const kiloGatewayRoute = async (): Promise<ProviderRoute> => {
    return {
      provider: (await kiloGatewayOf()) === 'vercel' ? VERCEL_AI_GATEWAY : OPENROUTER,
      userByok: null,
      isFree,
      bypassAccessCheck: false,
    };
  };

  /**
   * The routes of a request a BYOK route takes. With the owner's fallback setting on, Kilo's own
   * route follows them, for when every BYOK route fails upstream.
   */
  const withKiloCreditsFallback = (
    routes: readonly [ResolveProviderRoute, ...ResolveFailoverProviderRoute[]]
  ): GetProviderProviderResult => ({
    kind: 'provider',
    routes: fallback.enabled
      ? [...routes, async () => ({ ...(await kiloGatewayRoute()), kiloCreditsFallback: true })]
      : routes,
  });

  const claudeBilling = await checkClaudeBilling({
    request,
    requestedModel,
    userId: isAnonymousContext(user) ? null : user.id,
    organizationId,
  });
  if (claudeBilling?.kind === 'reconnect' || claudeBilling?.kind === 'unavailable') {
    decision.step({ step: 'claude-billing', outcome: 'rejected', reason: claudeBilling.kind });
    fallback.note({ route: 'claude-billing', reason: claudeBilling.kind });
    // The link stays unusable until its owner acts, so the request continues only with the setting on.
    if (!fallback.enabled) {
      return fallback.refuse(
        claudeBilling.kind === 'reconnect'
          ? { kind: 'claude-billing-reconnect', message: claudeBilling.message }
          : {
              kind: 'claude-billing-unavailable',
              message: claudeBilling.message,
              retryable: claudeBilling.retryable,
            }
      );
    }
  }
  let claudeRoute: ProviderRoute | undefined;
  if (claudeBilling?.kind === 'provider') {
    decision.step({ step: 'claude-billing', outcome: 'selected' });
    claudeRoute = {
      provider: claudeBilling.provider,
      userByok: null,
      isFree,
      bypassAccessCheck: false,
      skipBalanceCheck: true,
    };
    // Without the fallback, nothing follows the link, so the owner's keys need not be planned.
    if (!fallback.enabled) return servedBy(claudeRoute);
  }

  const planInputs = {
    requestedModel,
    aliasUnavailable: served.aliasUnavailable,
    apiKind: request.kind,
    loadKeys,
    isDirectByokProviderAllowed: input.isDirectByokProviderAllowed,
    getAllowedProviders: input.getAllowedProviders,
    getRoutingProviderConfig: input.getRoutingProviderConfig,
    requestIgnoredProviders: getRequestIgnoredVercelProviderIds(request.body.provider),
    onExcludedByPolicy: excluded =>
      decision.step({ step: 'organization-policy', excluded_provider_ids: excluded }),
  } satisfies RoutePlanInputs;
  const plan = await planRoutes(planInputs);
  const keySteps = plan.filter(isKeyPlanStep);
  decision.recordByokCandidates(keySteps);

  // Skipped keys explain a route the settings page alone cannot: request-time inputs such as
  // `provider.ignore` or the provider settings decide them. Logged only when the order mattered.
  const skipped: ByokSkippedKey[] = [];
  const logSelection = (selected: string) => {
    if (keySteps.length > 1) {
      console.debug('[getProvider] BYOK route selected', {
        requestedModel,
        selected,
        candidates: keySteps.length,
        skipped,
      });
    }
  };
  const decryptKey = async (step: KeyPlanStep) =>
    (await loadStoredKeys()).decrypt(step.key.providerId);

  /** The key's route, or null when the KMS service did not open the key. */
  const resolveKey = async (step: KeyPlanStep): Promise<ProviderRoute | null> => {
    if (step.decision !== 'serves') throw new Error('Cannot resolve a skipped BYOK key');
    const decryption = await decryptKey(step);
    if (decryption.kind === 'unreadable') return null;
    return step.route === 'direct-byok'
      ? directByokRoute(step.provider, step.model, decryption.credential, request, true)
      : gatewayRoutedByokRoute(step, decryption.credential, isFree);
  };

  /** The serving keys after `planIndex`, then the key the request ignores. */
  const failoverStepsAfter = (planIndex: number): KeyPlanStep[] =>
    plan.slice(planIndex + 1).flatMap(step => {
      if (step.route === 'ignored-key-fallback') return [step.step];
      return isKeyPlanStep(step) && !reasonToPass(step) ? [step] : [];
    });

  /**
   * The routes after a delegated route (Claude billing, ChatGPT) at `planIndex` that fails upstream:
   * with the fallback on, the owner's serving keys, so Kilo credits are spent only when none of them
   * serves either. With it off, nothing follows a delegated route, as before the setting existed.
   */
  const delegatedRouteFailover = (
    route: ProviderRoute,
    planIndex: number
  ): GetProviderProviderResult =>
    withKiloCreditsFallback([
      async () => route,
      ...(fallback.enabled
        ? failoverStepsAfter(planIndex).map(step => () => resolveKey(step))
        : []),
    ]);

  if (claudeRoute) return delegatedRouteFailover(claudeRoute, -1);

  /**
   * Serves the request with the key of `step`. Like a failover route, a key whose route cannot be
   * resolved, such as one the KMS service does not open or whose upstream authentication fails,
   * yields to the owner's next serving key. When none resolves, the first failure fails the
   * request, never another payer's route, unless the owner's setting allows falling back to Kilo
   * credits: then the result is null and the request takes Kilo's route.
   */
  const takeKey = async (
    step: KeyPlanStep,
    planIndex: number
  ): Promise<GetProviderProviderResult | { kind: 'byok-key-unreadable' } | null> => {
    const candidates = [step, ...failoverStepsAfter(planIndex)];
    const failures: ({ kind: 'unreadable' } | { kind: 'error'; error: unknown })[] = [];
    for (const [index, candidate] of candidates.entries()) {
      const { providerId } = candidate.key;
      let route: ProviderRoute | null;
      try {
        route = await resolveKey(candidate);
      } catch (error) {
        failures.push({ kind: 'error', error });
        // The error may carry upstream or credential details, so only its type is logged.
        console.error('[getProvider] Skipping a BYOK key whose route could not be resolved', {
          providerId,
          errorType: error instanceof Error ? error.name : 'unknown',
        });
        decision.markByokCandidate(candidate, 'skipped', 'unusable-credential');
        fallback.note({
          route: 'byok-key',
          provider_id: providerId,
          reason: 'unusable-credential',
        });
        continue;
      }
      if (!route) {
        failures.push({ kind: 'unreadable' });
        console.error('[getProvider] Skipping a BYOK key the KMS service did not open', {
          providerId,
        });
        decision.markByokCandidate(candidate, 'skipped', 'unreadable-credential');
        fallback.note({
          route: 'byok-key',
          provider_id: providerId,
          reason: 'unreadable-credential',
        });
        continue;
      }
      const served = route;
      logSelection(providerId);
      decision.markByokCandidate(candidate, 'selected');
      decision.step({
        step: 'byok-key',
        outcome: 'selected',
        route: candidate.route,
        provider_id: providerId,
      });
      return withKiloCreditsFallback([
        async () => served,
        ...candidates.slice(index + 1).map(failoverStep => () => resolveKey(failoverStep)),
      ]);
    }
    if (fallback.enabled) return null;
    const [firstFailure] = failures;
    if (firstFailure.kind === 'error') throw firstFailure.error;
    decision.step({ step: 'byok-key', outcome: 'rejected', reason: 'unreadable-credential' });
    return fallback.refuse({ kind: 'byok-key-unreadable' });
  };

  /**
   * A connection whose credential is unreadable fails readably instead of resolving to another
   * billing path, unless the owner's setting allows Kilo credits. A terminally dead credential is
   * unservable: the owner's serving keys go first, then the setting decides at Kilo's route.
   */
  const checkChatGpt = async (planIndex: number): Promise<GetProviderResult | null> => {
    const openAiChatGptByok = await checkOpenAiChatGptByok({
      request,
      requestedModel,
      userId: isAnonymousContext(user) ? null : user.id,
      organizationId,
      botId,
    });
    if (!openAiChatGptByok) {
      decision.step({ step: 'chatgpt', outcome: 'skipped', reason: 'unavailable' });
      return null;
    }
    switch (openAiChatGptByok.kind) {
      case 'unreadable': {
        decision.step({ step: 'chatgpt', outcome: 'rejected', reason: 'unreadable-credential' });
        fallback.note({ route: 'chatgpt', reason: 'unreadable-credential' });
        if (fallback.enabled) return null;
        return fallback.refuse({ kind: 'chatgpt-connection-unreadable' });
      }
      case 'unservable': {
        // A later key may still serve; only reaching Kilo's route applies the setting. A connection
        // the owner turned off does not count as configured.
        const { reason } = openAiChatGptByok;
        decision.step({ step: 'chatgpt', outcome: 'skipped', reason });
        if (reason !== 'disabled') fallback.note({ route: 'chatgpt', reason });
        return null;
      }
      case 'provider': {
        decision.step({ step: 'chatgpt', outcome: 'selected' });
        logSelection(OPENAI_CHATGPT_PROVIDER_ID);
        const { provider, userByok, bypassAccessCheck, skipBalanceCheck } = openAiChatGptByok;
        const chatGptRoute: ProviderRoute = {
          provider,
          userByok,
          bypassAccessCheck,
          skipBalanceCheck,
          isFree,
        };
        return delegatedRouteFailover(chatGptRoute, planIndex);
      }
    }
  };

  const recordNoKeyServed = () =>
    decision.step({
      step: 'byok-key',
      outcome: 'skipped',
      reason: keySteps.length === 0 ? 'no-candidates' : 'none-served',
    });

  /** Kilo's own route, which the owner's setting may refuse when a BYOK route could not serve. */
  const takeKiloRoute = async (): Promise<GetProviderResult> => {
    recordNoKeyServed();
    // A failed pin lookup can hide an owner's route on the pinned model. Check only before
    // switching to paid routing, so a known owner route can still serve and no-key users proceed.
    if (served.aliasUnavailable && !fallback.enabled && !isFree && !isAnonymousContext(user)) {
      const owner = { userId: user.id, organizationId, botId };
      if (
        (requestedModel.startsWith('~openai/') &&
          (await readOpenAiChatGptConnectionState(openAiChatGptOwnerCandidates(owner))) ===
            'enabled') ||
        (requestedModel.startsWith('~anthropic/') && (await claudeBillingLinkTakesRequests(owner)))
      ) {
        throw new GatewayRoutingConfigUnavailableError('latestAliasTargets');
      }
    }
    const refusal = fallback.atKiloRoute();
    if (refusal) return refusal;
    const { kiloIgnoredProviders = [], boundedSpending = false } = input;
    // A `~` latest alias reaches the partner of the catalog model it currently points at.
    const partner = await findPartnerCustomLlm(served.id);
    if (partner) {
      const inferenceProvider = partner.definition.partner.inference_provider;
      const partnerRoute = await resolvePartnerRoute(partner, input, isFree);
      if (typeof partnerRoute !== 'string') {
        let gateway: 'vercel' | 'openrouter' = 'openrouter';
        try {
          gateway = await kiloGatewayOf();
        } catch (error) {
          if (!(error instanceof GatewayRoutingConfigUnavailableError)) throw error;
        }
        decision.step({
          step: 'kilo',
          outcome: 'selected',
          gateway,
          bounded_spending: boundedSpending,
          kilo_ignored_providers: kiloIgnoredProviders,
          partner_inference_provider: inferenceProvider,
        });
        // Defer Kilo's gateway route to failover so a partner route still serves when gateway
        // routing metadata has not yet loaded on a cold server.
        return { kind: 'provider', routes: [async () => partnerRoute, () => kiloGatewayRoute()] };
      }
      decision.step({
        step: 'partner',
        outcome: 'skipped',
        partner_inference_provider: inferenceProvider,
        reason: partnerRoute,
      });
    }
    const kiloRoute = await kiloGatewayRoute();
    decision.step({
      step: 'kilo',
      outcome: 'selected',
      gateway: await kiloGatewayOf(),
      bounded_spending: boundedSpending,
      kilo_ignored_providers: kiloIgnoredProviders,
    });
    return servedBy(kiloRoute);
  };

  for (const [planIndex, step] of plan.entries()) {
    switch (step.route) {
      case 'direct-byok':
      case 'vercel-byok':
      case 'gateway-byok': {
        const reason = reasonToPass(step);
        if (!reason) return (await takeKey(step, planIndex)) ?? (await takeKiloRoute());
        skipped.push({ providerId: step.key.providerId, reason });
        decision.markByokCandidate(step, 'skipped', reason);
        if (isUnservableKeyReason(reason)) {
          fallback.note({ route: 'byok-key', provider_id: step.key.providerId, reason });
        }
        break;
      }
      case 'chatgpt': {
        const chatGpt = await checkChatGpt(planIndex);
        if (chatGpt) return chatGpt;
        break;
      }
      case 'ignored-key-fallback':
        console.warn(
          '[getProvider] Using a BYOK key the request ignores, since no other key serves',
          { requestedModel, providerId: step.step.key.providerId }
        );
        return (await takeKey(step.step, planIndex)) ?? (await takeKiloRoute());
      case 'unsupported-api-kind': {
        // With the setting on, the key's API mismatch is one more reason to take Kilo's route, when
        // Kilo's gateways serve the API; otherwise the key's refusal names the APIs it serves.
        if (fallback.enabled && KILO_GATEWAY_CHAT_APIS.includes(request.kind)) break;
        recordNoKeyServed();
        const { providerId } = step.step.key;
        const supportedApiKinds = [
          ...getDirectByokModelChatApis(step.step.provider, step.step.model),
        ];
        decision.markByokCandidate(step.step, 'selected');
        decision.step({
          step: 'unsupported-api-kind',
          outcome: 'selected',
          provider_id: providerId,
          supported_api_kinds: supportedApiKinds,
        });
        return fallback.refuse({
          kind: 'direct-byok-unsupported-api-kind',
          providerId,
          keyLabel: getDirectByokKeyLabel(step.step.provider),
          supportedApiKinds,
        });
      }
      case 'kilo':
        return await takeKiloRoute();
    }
  }
  throw new Error('A route plan always ends with the Kilo step');
}

/**
 * An enabled key the owner configured for the model that cannot serve it, which makes the request
 * a BYOK request. A disabled key, a key outside catalog mode, and one whose gateway does not offer
 * the model do not.
 */
function isUnservableKeyReason(
  reason: ByokCandidateSkipReason
): reason is Extract<ByokUnservableReason, { route: 'byok-key' }>['reason'] {
  return (
    reason === 'provider-settings' ||
    reason === 'unsupported-api-kind' ||
    reason === 'metadata-unavailable'
  );
}

/**
 * `used`: the step takes the request. `unreached`: it would, but an earlier step takes it.
 * `conditional`: it takes the request only when a credential outside the key list, such as a
 * member's ChatGPT connection, is usable.
 */
const ByokRoutePreviewOutcomeSchema = z.enum(['used', 'skipped', 'unreached', 'conditional']);

export const ByokRoutePreviewStepSchema = z.discriminatedUnion('route', [
  z.object({
    route: z.literal('direct-byok'),
    outcome: ByokRoutePreviewOutcomeSchema,
    providerId: UserByokProviderIdSchema,
    reason: z.enum([
      'serves',
      'unsupported-api-kind',
      'disabled',
      'not-catalog-mode',
      'metadata-unavailable',
    ]),
    supportedApiKinds: z.array(GatewayChatApiKindSchema),
  }),
  z.object({ route: z.literal('chatgpt'), outcome: ByokRoutePreviewOutcomeSchema }),
  z.object({
    route: z.literal('vercel-byok'),
    outcome: ByokRoutePreviewOutcomeSchema,
    providerIds: z.array(UserByokProviderIdSchema),
    reason: z.enum(['serves', 'disabled', 'metadata-unavailable']),
  }),
  z.object({
    route: z.literal('gateway-byok'),
    outcome: ByokRoutePreviewOutcomeSchema,
    providerId: GatewayUserByokProviderIdSchema,
    reason: z.enum([
      'serves',
      'disabled',
      'model-unavailable',
      'provider-settings',
      'metadata-unavailable',
    ]),
  }),
  z.object({
    route: z.literal('unsupported-api-kind'),
    outcome: ByokRoutePreviewOutcomeSchema,
    providerId: UserByokProviderIdSchema,
    supportedApiKinds: z.array(GatewayChatApiKindSchema),
    /** False when Kilo's gateways do not serve the request's API either, so no fallback applies. */
    kiloServesApiKind: z.boolean(),
  }),
  z.object({
    route: z.literal('kilo'),
    outcome: ByokRoutePreviewOutcomeSchema,
    gateway: z.enum(['vercel', 'openrouter']),
    /**
     * How the owner's Kilo-credits fallback setting applies. `none`: no BYOK route is configured
     * for the model, so Kilo's route is the ordinary one. `allowed`: Kilo's route serves only when
     * the BYOK routes above cannot. `refused`: it never serves when a BYOK route is configured;
     * the request fails instead.
     */
    byokFallback: z.enum(['none', 'allowed', 'refused']),
    /** False when Kilo's gateways do not serve the request's API, so this route never serves. */
    servesApiKind: z.boolean(),
  }),
]);

export type ByokRoutePreviewStep = z.infer<typeof ByokRoutePreviewStepSchema>;

export const ByokRoutingPreviewSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('routes'), steps: z.array(ByokRoutePreviewStepSchema) }),
  /** A custom LLM owns its id, so no BYOK key or Kilo route applies. */
  z.object({ kind: z.literal('custom-llm') }),
  z.object({ kind: z.literal('not-catalog-model') }),
]);

export type ByokRoutingPreview = z.infer<typeof ByokRoutingPreviewSchema>;

function markUnreachedSteps(steps: ByokRoutePreviewStep[]): ByokRoutePreviewStep[] {
  let taken = false;
  return steps.map(step => {
    if (step.outcome !== 'used' && step.outcome !== 'conditional') return step;
    if (taken) return { ...step, outcome: 'unreached' };
    if (step.outcome === 'used') taken = true;
    return step;
  });
}

/** The key decisions that make a request for the model a BYOK request; see `isUnservableKeyReason`. */
function isConfiguredKeyStep(step: KeyPlanStep): boolean {
  return step.decision === 'serves' || isUnservableKeyReason(step.decision);
}

async function previewStep(
  step: RoutePlanStep,
  requestedModel: string,
  apiKind: GatewayChatApiKind,
  byokFallback: 'none' | 'allowed' | 'refused',
  keysConfigured: boolean
): Promise<ByokRoutePreviewStep[]> {
  const kiloServesApiKind = KILO_GATEWAY_CHAT_APIS.includes(apiKind);
  switch (step.route) {
    case 'direct-byok':
      return [
        {
          route: 'direct-byok',
          outcome: step.decision === 'serves' ? 'used' : 'skipped',
          providerId: step.key.providerId,
          reason: step.decision,
          supportedApiKinds:
            step.decision === 'metadata-unavailable'
              ? []
              : [...getDirectByokModelChatApis(step.provider, step.model)],
        },
      ];
    case 'vercel-byok':
      return [
        {
          route: 'vercel-byok',
          outcome: step.decision === 'serves' ? 'used' : 'skipped',
          providerIds: [step.key.providerId],
          reason: step.decision,
        },
      ];
    case 'gateway-byok':
      return [
        {
          route: 'gateway-byok',
          outcome: step.decision === 'serves' ? 'used' : 'skipped',
          providerId: step.providerId,
          reason: step.decision,
        },
      ];
    case 'chatgpt':
      return [{ route: 'chatgpt', outcome: apiKind === 'responses' ? 'conditional' : 'skipped' }];
    // The preview ignores no provider, so its plan never falls back to an ignored key.
    case 'ignored-key-fallback':
      return [];
    case 'unsupported-api-kind':
      return [
        {
          route: 'unsupported-api-kind',
          // With the fallback allowed, Kilo's route takes the request instead of the API error, when
          // Kilo's gateways serve the API.
          outcome: byokFallback === 'allowed' && kiloServesApiKind ? 'skipped' : 'used',
          providerId: step.step.key.providerId,
          supportedApiKinds: [...getDirectByokModelChatApis(step.step.provider, step.step.model)],
          kiloServesApiKind,
        },
      ];
    case 'kilo': {
      // The preview explains the unrestricted route, so no request can carry a spend ceiling here.
      // Degrade to 'openrouter' if gateway routing metadata failed cold so the settings preview
      // does not throw INTERNAL_SERVER_ERROR.
      let gateway: 'vercel' | 'openrouter' = 'openrouter';
      try {
        gateway = (await shouldRouteToVercel(
          { requestedModel, boundedSpending: false },
          async () => undefined
        ))
          ? 'vercel'
          : 'openrouter';
      } catch (error) {
        if (!(error instanceof GatewayRoutingConfigUnavailableError)) throw error;
      }
      return [
        {
          route: 'kilo',
          // A configured key either serves or fails the request, so Kilo's route never serves.
          outcome:
            (byokFallback === 'refused' && keysConfigured) || !kiloServesApiKind
              ? 'skipped'
              : 'used',
          byokFallback,
          servesApiKind: kiloServesApiKind,
          gateway,
        },
      ];
    }
  }
}

/**
 * The route plan `getProvider` would follow for a catalog model, for the BYOK settings page. Reads
 * key metadata only: it never decrypts a key or calls KMS. Organization model and provider
 * policies are not applied, so Kilo's gateway and the Vercel AI Gateway key assume no provider
 * restrictions, and no request-time `provider.ignore` or spend ceiling applies. A ChatGPT connection
 * is personal and its state is encrypted, so it is reported as conditional.
 */
export async function previewByokRouting({
  fromDb,
  owner,
  requestedModel,
  apiKind,
  kiloCreditsFallback,
}: {
  /** The settings page passes the primary, so the preview matches the key list it explains. */
  fromDb: ByokSourceDb;
  owner: ByokOwner;
  requestedModel: string;
  apiKind: GatewayChatApiKind;
  /** The owner's `resolveByokKiloCreditsFallback` setting. */
  kiloCreditsFallback: boolean;
}): Promise<ByokRoutingPreview> {
  const loadKeys = () => getByokKeyStates(fromDb, owner);
  const model = await classifyRequestedModel(requestedModel, loadKeys);
  if (model.kind === 'custom-llm') return { kind: 'custom-llm' };
  if (model.kind !== 'catalog' || !(await isKiloCatalogModelId(requestedModel))) {
    return { kind: 'not-catalog-model' };
  }

  let aliasUnavailable = false;
  if (requestedModel.startsWith('~'))
    await resolveOpenRouterModelAlias(requestedModel, () => {
      aliasUnavailable = true;
    });
  const inputs = {
    requestedModel,
    aliasUnavailable,
    apiKind,
    loadKeys,
    isDirectByokProviderAllowed: async () => true,
    getAllowedProviders: async () => undefined,
    getRoutingProviderConfig: async () => undefined,
    requestIgnoredProviders: new Set<string>(),
  } satisfies RoutePlanInputs;
  const plan = await planRoutes(inputs);
  const keysConfigured = plan.some(step => isKeyPlanStep(step) && isConfiguredKeyStep(step));
  // A ChatGPT connection is personal and encrypted, so its step only says one may be configured.
  const byokFallback =
    !keysConfigured && !plan.some(step => step.route === 'chatgpt')
      ? 'none'
      : kiloCreditsFallback
        ? 'allowed'
        : 'refused';
  const steps = await Promise.all(
    plan.map(step => previewStep(step, requestedModel, apiKind, byokFallback, keysConfigured))
  );
  return { kind: 'routes', steps: markUnreachedSteps(steps.flat()) };
}

/**
 * The route of an embeddings request; see `resolveEmbeddingOrDecisionRoute`. `allowedProviders`
 * holds the OpenRouter provider slugs the organization policy allows, or is undefined for any.
 */
export async function getEmbeddingProvider(
  requestedModel: string,
  user: User | AnonymousUserContext,
  organizationId: string | undefined,
  options: {
    allowedProviders?: ReadonlySet<string>;
    openRouterDisabled?: boolean;
    /** The owner's `resolveByokKiloCreditsFallback` setting. */
    kiloCreditsFallback: boolean;
  }
): Promise<
  | { provider: Provider; userByok: BYOKResult[] | null; isFree: boolean }
  | ByokKeysUnreadable
  | NonChatKiloCreditsFallbackRefused
> {
  let aliasUnavailable = false;
  if (requestedModel.startsWith('~')) {
    await resolveOpenRouterModelAlias(requestedModel, () => {
      aliasUnavailable = true;
    });
  }
  const route = await resolveEmbeddingOrDecisionRoute({
    requestedModel,
    aliasUnavailable,
    modelType: 'embedding',
    user,
    organizationId,
    allowedProviders: options.allowedProviders,
    openRouterDisabled: options.openRouterDisabled ?? false,
    kiloCreditsFallback: options.kiloCreditsFallback,
  });
  if ('kind' in route) return route;
  return { ...route, isFree: await isFreeModel(requestedModel) };
}

/** The route of a transcription request; see `resolveTranscriptionRoute`. */
export async function getTranscriptionProvider(input: {
  requestedModel: string;
  user: User | AnonymousUserContext;
  organizationId: string | undefined;
  /** The owner's `resolveByokKiloCreditsFallback` setting. */
  kiloCreditsFallback: boolean;
}): Promise<
  | { provider: Provider; userByok: BYOKResult[] | null }
  | ByokKeysUnreadable
  | NonChatKiloCreditsFallbackRefused
> {
  if (isLocalFakeLlmEnabled()) {
    const localFakeProvider = getLocalFakeTranscriptionProvider();
    if (localFakeProvider) {
      return { provider: localFakeProvider, userByok: null };
    }
  }
  return await resolveTranscriptionRoute(input);
}
