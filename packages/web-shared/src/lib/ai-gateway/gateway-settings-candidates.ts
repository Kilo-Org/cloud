import { isVirtualAutoModelId } from '@kilocode/auto-routing-contracts';
import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
import {
  enabledStoredByokKeys,
  type StoredByokKeys,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import {
  claudeBillingLinkTakesRequests,
  resolveClaudeBillingModel,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/routing';
import {
  getOpenAiChatGptByokModelIds,
  openAiChatGptOwnerCandidates,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import {
  createBatchedProviderLookup,
  resolveModelProviderAccess,
  type ModelProviderAccess,
} from '@kilocode/web-shared/lib/ai-gateway/model-provider-access';
import { getCustomLlmApiKinds } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/api-kinds';
import { findPartnerCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import {
  gatewaySettingsAllowPartner,
  providerSettingsAllowPartner,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/partner-eligibility';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { resolveOpenRouterModelAlias } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type { getEffectiveProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import { withIgnoredProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic';
import {
  byokOnlyProviderRulesFor,
  byokOnlyProvidersForModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';
import { getByokOnlyProvidersConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';
import type { ProviderLookup } from '@kilocode/web-shared/lib/model-allow.server';
import { createDirectByokReferenceResolver } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { getRequestIgnoredVercelProviderIds } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  classifyRequestedModel,
  isKeyPlanStep,
  planRoutes,
} from '@kilocode/web-shared/lib/ai-gateway/providers/route-plan';
import type { GatewayChatApiKind } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import {
  canRouteToVercel,
  canRouteToVercelInRegion,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import { getManagedGatewayFromUrl } from '@kilocode/web-shared/lib/ai-gateway/providers/organization-gateway-settings';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  allowsInferenceProviderUserByok,
  getEffectiveModelDecision,
  isModelAllowedForProviderKey,
  type EffectiveModelDecision,
  type EffectiveOrganizationModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';

/**
 * What a request routes under, as far as the organization's gateway settings are concerned. It
 * exists only when they turn OpenRouter off, directly or through an inference region: Kilo then
 * pays through Vercel, pinned to the region when one is set, or without a region also through a
 * partner whose upstream is not OpenRouter.
 */
export type GatewaySettingsRouting = {
  /** The inference region, or null when the settings only turn OpenRouter off. */
  region: OrganizationDataRegion | null;
  /** The request's API, or null when the candidates are named before the request exists. */
  apiKind: GatewayChatApiKind | null;
  policy: EffectiveOrganizationModelPolicy | null;
  settings: OrganizationSettings | undefined;
  /** The request's provider object, with the organization's privacy settings applied. */
  requestProvider: OpenRouterProviderConfig | undefined;
  effectivePrivacy: ReturnType<typeof getEffectiveProviderPrivacy>;
  /** A request-scoped policy decision memo shared with concurrent denial branches. */
  getModelDecision?: (model: string) => Promise<EffectiveModelDecision>;
  /** A batched provider-slug lookup shared across the candidate batch. */
  providerLookup?: ProviderLookup;
  isNonTrialEnterprise: () => Promise<boolean>;
  /** `botId` marks a service run, which may use the organization's shared ChatGPT connection. */
  caller: { userId: string; organizationId: string; botId?: string };
  /**
   * The caller's stored keys, or null when no route the caller pays for may serve the candidates:
   * no key, ChatGPT connection or Claude link.
   */
  loadStoredByokKeys: (() => Promise<StoredByokKeys>) | null;
};

/** The routing a single candidate's check needs: the caller matters only to its connections. */
type CandidateRouting = Omit<GatewaySettingsRouting, 'caller'>;

/**
 * Batch-scoped lookups shared by every candidate check in one call: policy decisions, provider
 * slugs, enterprise status, byok-only rules, request ignores and direct-BYOK resolution all run at
 * most once for the candidates that need them.
 */
type CandidateBatch = {
  getModelDecision: (model: string) => Promise<EffectiveModelDecision>;
  providerLookup: ProviderLookup;
  ignoredProvidersFor: (model: string) => Promise<string[]>;
  requestIgnoredProviders: ReadonlySet<string>;
  getEnabledKeys: () => Promise<ReturnType<typeof enabledStoredByokKeys>>;
  resolveDirectByokReference: (modelId: string) => Promise<string | null>;
};

function createCandidateBatch(
  routing: CandidateRouting,
  candidates: readonly string[]
): CandidateBatch {
  const providerLookup = routing.providerLookup ?? createBatchedProviderLookup(candidates);
  let localDecisions: Map<string, Promise<EffectiveModelDecision>> | undefined;
  const getModelDecision = (model: string): Promise<EffectiveModelDecision> => {
    if (routing.getModelDecision) return routing.getModelDecision(model);
    const { policy } = routing;
    if (!policy) return Promise.resolve({ allowed: true });
    localDecisions ??= new Map();
    let decision = localDecisions.get(model);
    if (!decision) {
      decision = getEffectiveModelDecision(policy, model, providerLookup);
      localDecisions.set(model, decision);
    }
    return decision;
  };
  let isNonTrialEnterprise: Promise<boolean> | undefined;
  const resolveIsNonTrialEnterprise = () =>
    (isNonTrialEnterprise ??= routing.isNonTrialEnterprise());
  let byokOnlyConfig: ReturnType<typeof getByokOnlyProvidersConfig> | undefined;
  const ignoredProvidersFor = async (model: string) => {
    const [config, nonTrialEnterprise] = await Promise.all([
      (byokOnlyConfig ??= getByokOnlyProvidersConfig()),
      resolveIsNonTrialEnterprise(),
    ]);
    return byokOnlyProvidersForModel(byokOnlyProviderRulesFor(config, nonTrialEnterprise), model);
  };
  const requestIgnoredProviders = getRequestIgnoredVercelProviderIds(routing.requestProvider);
  let enabledKeys: Promise<ReturnType<typeof enabledStoredByokKeys>> | undefined;
  const getEnabledKeys = () => {
    const loadStoredByokKeys = routing.loadStoredByokKeys;
    if (!loadStoredByokKeys) return Promise.resolve([]);
    return (enabledKeys ??= loadStoredByokKeys().then(enabledStoredByokKeys));
  };
  let directByokResolver: Promise<ReturnType<typeof createDirectByokReferenceResolver>> | undefined;
  const resolveDirectByokReference = async (modelId: string) => {
    directByokResolver ??= getEnabledKeys().then(createDirectByokReferenceResolver);
    const resolver = await directByokResolver;
    return await resolver(modelId);
  };
  return {
    getModelDecision,
    providerLookup,
    ignoredProvidersFor,
    requestIgnoredProviders,
    getEnabledKeys,
    resolveDirectByokReference,
  };
}

/**
 * Whether Kilo's route serves the model under the gateway settings, with the provider settings the
 * request would route with: Vercel, pinned to the region when one is set, or a partner the
 * settings admit. Extend this when another upstream can serve those requests.
 */
async function kiloRouteServes(
  routing: CandidateRouting,
  model: string,
  provider: OpenRouterProviderConfig | undefined,
  allowedProviders: ReadonlySet<string> | undefined
): Promise<boolean> {
  if (routing.region) return canRouteToVercelInRegion(model, provider, routing.region);
  if (await canRouteToVercel(model, provider)) return true;
  const partner = await findPartnerCustomLlm(await resolveOpenRouterModelAlias(model));
  return (
    partner !== null &&
    gatewaySettingsAllowPartner(partner, { openRouterDisabled: true, dataRegion: null }) &&
    (routing.apiKind === null ||
      getCustomLlmApiKinds(partner.definition).includes(routing.apiKind)) &&
    providerSettingsAllowPartner(partner, provider, allowedProviders, await isFreeModel(model))
  );
}

/**
 * Whether routing serves the catalog model under the gateway settings: Kilo's route (see
 * `kiloRouteServes`), or else one of the caller's keys, which the settings exempt (see
 * `getGatewaySettingsRefusal`).
 */
async function isCatalogModelServable(
  routing: CandidateRouting,
  batch: CandidateBatch,
  model: string
): Promise<boolean> {
  const { policy } = routing;
  const access = await resolveModelProviderAccess({
    model,
    groupPolicy: policy,
    settings: routing.settings,
    requestProvider: routing.requestProvider,
    effectivePrivacy: routing.effectivePrivacy,
    getModelDecision: batch.getModelDecision,
    providerLookup: batch.providerLookup,
  });
  if (access.providerPreferencesExhausted) return false;
  const routingConfig = access.effectiveProviderConfig ?? routing.requestProvider;
  const kiloIgnoredProviders = await batch.ignoredProvidersFor(model);
  if (
    await kiloRouteServes(
      routing,
      model,
      withIgnoredProviders(routingConfig, kiloIgnoredProviders),
      access.allowedProviders
    )
  ) {
    return true;
  }
  return catalogKeyServes(routing, model, access, {
    providerLookup: batch.providerLookup,
    requestIgnoredProviders: batch.requestIgnoredProviders,
  });
}

/** Check the caller's own routes without applying restrictions on Kilo-paid providers. */
export async function catalogKeyServes(
  routing: Pick<
    GatewaySettingsRouting,
    'policy' | 'apiKind' | 'loadStoredByokKeys' | 'requestProvider'
  >,
  model: string,
  access: ModelProviderAccess,
  options: {
    providerLookup?: ProviderLookup;
    requestIgnoredProviders?: ReadonlySet<string>;
  } = {}
): Promise<boolean> {
  const { policy, loadStoredByokKeys } = routing;
  if (!loadStoredByokKeys) return false;
  const { providerLookup, requestIgnoredProviders } = options;
  const plan = await planRoutes({
    requestedModel: model,
    apiKind: routing.apiKind ?? 'chat_completions',
    loadKeys: async () => (await loadStoredByokKeys()).keys,
    // As in `resolveProviderAndPolicy`: provider allow-lists cannot name a private provider.
    isDirectByokProviderAllowed: async target =>
      target.kind === 'provider'
        ? !policy ||
          (await isModelAllowedForProviderKey(policy, model, target.providerSlug, providerLookup))
        : !access.groupDecision || allowsInferenceProviderUserByok(access.groupDecision),
    getAllowedProviders: async () => access.allowedProviders,
    getRoutingProviderConfig: async () => access.effectiveProviderConfig ?? routing.requestProvider,
    requestIgnoredProviders:
      requestIgnoredProviders ?? getRequestIgnoredVercelProviderIds(routing.requestProvider),
  });
  // Without the request's API, a key that serves the model over any API counts.
  return plan.some(
    step =>
      isKeyPlanStep(step) &&
      (step.decision === 'serves' ||
        (routing.apiKind === null && step.decision === 'unsupported-api-kind'))
  );
}

/**
 * Whether the gateway settings leave the candidate servable. A custom LLM's route never pins a
 * region, and with OpenRouter off it is refused only when its upstream is on OpenRouter's domain. A
 * provider model id the caller's key serves is the caller's own route, and with no usable key it
 * fails whatever the settings, so only a catalog-mode key's rewrite to a catalog id matters.
 */
async function isCandidateServable(
  routing: CandidateRouting,
  batch: CandidateBatch,
  modelId: string
): Promise<boolean> {
  const { loadStoredByokKeys } = routing;
  const requested = await classifyRequestedModel(
    modelId,
    loadStoredByokKeys ? async () => (await loadStoredByokKeys()).keys : null
  );
  // A private provider id the caller's organization cannot serve fails whatever the settings.
  if (requested.kind === 'unavailable-private-model') return true;
  if (requested.kind === 'custom-llm') {
    return (
      routing.region === null &&
      getManagedGatewayFromUrl(requested.customLlm.definition.base_url) !== 'openrouter'
    );
  }
  if (requested.kind === 'direct-byok-model' && routing.loadStoredByokKeys) {
    const enabledKeys = await batch.getEnabledKeys();
    if (enabledKeys.some(key => key.providerId === requested.provider.id)) {
      const resolved = await batch.resolveDirectByokReference(modelId);
      if (resolved === null || resolved === modelId) return true;
      return isCatalogModelServable(routing, batch, resolved);
    }
  }
  return isCatalogModelServable(routing, batch, modelId);
}

/**
 * The candidates the organization's gateway settings rule out: those routing would refuse only
 * because OpenRouter is off or because of the inference region. Auto routing denies them so it
 * never picks a model the request then fails on. Candidates that fail for other reasons are left
 * to the policy checks that cover them.
 */
export async function gatewaySettingsIneligibleCandidates(
  routing: GatewaySettingsRouting,
  candidateIds: ReadonlyArray<string>
): Promise<string[]> {
  const candidates = [...new Set(candidateIds.filter(id => !isVirtualAutoModelId(id)))];
  if (candidates.length === 0) return [];
  const batch = createCandidateBatch(routing, candidates);
  const servable = await Promise.all(
    candidates.map(modelId => isCandidateServable(routing, batch, modelId))
  );
  const ineligible = candidates.filter((_modelId, index) => !servable[index]);
  if (ineligible.length === 0 || !routing.loadStoredByokKeys) return ineligible;
  const servedByConnection = await candidatesServedByConnection(routing, ineligible);
  return ineligible.filter(modelId => !servedByConnection.has(modelId));
}

/**
 * The candidates no route Kilo pays for can serve under the gateway settings. Unlike
 * `gatewaySettingsIneligibleCandidates`, it ignores the caller's keys and connections, for callers
 * that already know which candidates those serve.
 */
export async function kiloRouteIneligibleCandidates(
  routing: Omit<GatewaySettingsRouting, 'caller' | 'loadStoredByokKeys'>,
  candidateIds: ReadonlyArray<string>
): Promise<string[]> {
  const candidates = [...new Set(candidateIds.filter(id => !isVirtualAutoModelId(id)))];
  if (candidates.length === 0) return [];
  const kiloRouting: CandidateRouting = { ...routing, loadStoredByokKeys: null };
  const batch = createCandidateBatch(kiloRouting, candidates);
  const servable = await Promise.all(
    candidates.map(modelId => isCandidateServable(kiloRouting, batch, modelId))
  );
  return candidates.filter((_modelId, index) => !servable[index]);
}

/**
 * The candidates the caller's ChatGPT connection or Claude link takes, which the gateway settings
 * exempt like a key. A Claude link takes every Claude request, serving it or failing it, so the
 * settings never decide those either way.
 */
async function candidatesServedByConnection(
  routing: GatewaySettingsRouting,
  candidateIds: string[]
): Promise<ReadonlySet<string>> {
  const { userId, organizationId, botId } = routing.caller;
  const [chatGptModelIds, claudeLinkTakesRequests] = await Promise.all([
    chatGptCandidateIds({ userId, organizationId, botId }, routing.apiKind, candidateIds),
    claudeBillingLinkTakesRequests({ userId, organizationId }),
  ]);
  const served = new Set(chatGptModelIds);
  if (claudeLinkTakesRequests) {
    const claudeModels = await Promise.all(candidateIds.map(resolveClaudeBillingModel));
    candidateIds.forEach((modelId, index) => {
      if (claudeModels[index] !== null) served.add(modelId);
    });
  }
  return served;
}

/** ChatGPT serves only Responses requests; a CLI decision does not know its API yet. */
export async function chatGptCandidateIds(
  caller: Parameters<typeof openAiChatGptOwnerCandidates>[0],
  apiKind: GatewayChatApiKind | null,
  candidateIds: readonly string[]
): Promise<string[]> {
  if (apiKind !== 'responses' && apiKind !== null) return [];
  const results = await Promise.all(
    openAiChatGptOwnerCandidates(caller).map(owner =>
      getOpenAiChatGptByokModelIds(owner, candidateIds)
    )
  );
  return results.flatMap(ids => [...(ids ?? [])]);
}
