import { isVirtualAutoModelId } from '@kilocode/auto-routing-contracts';
import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
import type { StoredByokKeys } from '@kilocode/web-shared/lib/ai-gateway/byok';
import {
  claudeBillingLinkTakesRequests,
  resolveClaudeBillingModel,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/routing';
import {
  getOpenAiChatGptByokModelIds,
  openAiChatGptOwnerCandidates,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import {
  resolveModelProviderAccess,
  type ModelDecisionLookup,
  type ModelProviderAccess,
} from '@kilocode/web-shared/lib/ai-gateway/model-provider-access';
import type { ProviderLookup } from '@kilocode/web-shared/lib/model-allow.server';
import type { getEffectiveProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import { withIgnoredProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic';
import { getByokOnlyProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';
import { createDirectByokReferenceResolver } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { getRequestIgnoredVercelProviderIds } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  classifyRequestedModel,
  hasServingCatalogKey,
  prepareByokKeys,
  type PreparedByokKeys,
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
  isModelAllowedForProviderKey,
  type EffectiveOrganizationModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';

/**
 * What a request routes under, as far as the organization's gateway settings are concerned. It
 * exists only when they turn OpenRouter off, directly or through an inference region: Kilo then
 * pays only through Vercel, pinned to the region when one is set.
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
  isNonTrialEnterprise: () => Promise<boolean>;
  /** `botId` marks a service run, which may use the organization's shared ChatGPT connection. */
  caller: { userId: string; organizationId: string; botId?: string };
  /**
   * The caller's stored keys, or null when no route the caller pays for may serve the candidates:
   * no key, ChatGPT connection or Claude link.
   */
  loadStoredByokKeys: (() => Promise<StoredByokKeys>) | null;
  /** Shares per-candidate policy decisions across concurrent denial branches. */
  policyMemo?: { getDecision: ModelDecisionLookup };
};

/** The routing a single candidate's check needs: the caller matters only to its connections. */
type CandidateRouting = Omit<GatewaySettingsRouting, 'caller'>;

/**
 * Whether Kilo's route serves the model under the gateway settings: only Vercel may, under the
 * provider settings the request would route with, and only pinned to the region when one is set.
 * Extend this when another upstream can serve those requests.
 */
async function kiloRouteServes(
  routing: CandidateRouting,
  model: string,
  provider: OpenRouterProviderConfig | undefined
): Promise<boolean> {
  return routing.region
    ? canRouteToVercelInRegion(model, provider, routing.region)
    : canRouteToVercel(model, provider);
}

/**
 * Whether routing serves the catalog model under the gateway settings: Kilo's route (see
 * `kiloRouteServes`), or else one of the caller's keys, which the settings exempt (see
 * `getGatewaySettingsRefusal`).
 */
async function isCatalogModelServable(
  routing: CandidateRouting,
  model: string,
  checkCatalogKey: CatalogKeyChecker
): Promise<boolean> {
  const { policy } = routing;
  const access = await resolveModelProviderAccess({
    model,
    groupPolicy: policy,
    settings: routing.settings,
    requestProvider: routing.requestProvider,
    effectivePrivacy: routing.effectivePrivacy,
    getDecision: routing.policyMemo?.getDecision,
  });
  if (access.providerPreferencesExhausted) return false;
  const routingConfig = access.effectiveProviderConfig ?? routing.requestProvider;
  const kiloIgnoredProviders = await getByokOnlyProviders(
    model,
    await routing.isNonTrialEnterprise()
  );
  if (
    await kiloRouteServes(routing, model, withIgnoredProviders(routingConfig, kiloIgnoredProviders))
  ) {
    return true;
  }
  return checkCatalogKey(model, access);
}

export type CatalogKeyChecker = ((
  model: string,
  access: ModelProviderAccess
) => Promise<boolean>) & {
  /** The enabled keys prepared for this request, loaded on first use. */
  getPreparedKeys: () => Promise<PreparedByokKeys | null>;
};

/**
 * Checks catalog key serving for many candidates against one prepared key list. The keys are read
 * and prepared lazily on the first check that needs them, and only the key kinds the owner has are
 * looked up.
 */
export function createCatalogKeyChecker(
  routing: Pick<
    GatewaySettingsRouting,
    'policy' | 'apiKind' | 'loadStoredByokKeys' | 'requestProvider'
  >,
  options: { providerLookup?: ProviderLookup } = {}
): CatalogKeyChecker {
  const { policy, apiKind, loadStoredByokKeys, requestProvider } = routing;
  const requestIgnoredProviders = getRequestIgnoredVercelProviderIds(requestProvider);
  let prepared: Promise<PreparedByokKeys | null> | undefined;
  const getPreparedKeys = () =>
    (prepared ??= loadStoredByokKeys
      ? loadStoredByokKeys().then(prepareByokKeys)
      : Promise.resolve(null));
  const check = async (model: string, access: ModelProviderAccess): Promise<boolean> => {
    if (!loadStoredByokKeys) return false;
    const keys = await getPreparedKeys();
    if (!keys || keys.keys.length === 0) return false;
    return hasServingCatalogKey(keys, {
      requestedModel: model,
      apiKind: apiKind ?? 'chat_completions',
      allowUnsupportedApiKind: apiKind === null,
      // As in `resolveProviderAndPolicy`: provider allow-lists cannot name a private provider.
      isDirectByokProviderAllowed: async target => {
        if (target.kind !== 'provider') {
          return !access.groupDecision || allowsInferenceProviderUserByok(access.groupDecision);
        }
        if (!policy) return true;
        return options.providerLookup
          ? isModelAllowedForProviderKey(policy, model, target.providerSlug, options.providerLookup)
          : isModelAllowedForProviderKey(policy, model, target.providerSlug);
      },
      getAllowedProviders: async () => access.allowedProviders,
      getRoutingProviderConfig: async () => access.effectiveProviderConfig ?? requestProvider,
      requestIgnoredProviders,
    });
  };
  return Object.assign(check, { getPreparedKeys });
}

/** Check the caller's own routes without applying restrictions on Kilo-paid providers. */
export async function catalogKeyServes(
  routing: Pick<
    GatewaySettingsRouting,
    'policy' | 'apiKind' | 'loadStoredByokKeys' | 'requestProvider'
  >,
  model: string,
  access: ModelProviderAccess,
  providerLookup?: ProviderLookup
): Promise<boolean> {
  return createCatalogKeyChecker(routing, { providerLookup })(model, access);
}

/**
 * Whether the gateway settings leave the candidate servable. A custom LLM's route never pins a
 * region, and with OpenRouter off it is refused only when its upstream is on OpenRouter's domain. A
 * provider model id the caller's key serves is the caller's own route, and with no usable key it
 * fails whatever the settings, so only a catalog-mode key's rewrite to a catalog id matters.
 */
async function isCandidateServable(
  routing: CandidateRouting,
  modelId: string,
  checkCatalogKey: CatalogKeyChecker
): Promise<boolean> {
  const { loadStoredByokKeys } = routing;
  const requested = await classifyRequestedModel(
    modelId,
    loadStoredByokKeys
      ? async () => (await checkCatalogKey.getPreparedKeys())?.storedKeys ?? []
      : null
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
    const enabledKeys = (await checkCatalogKey.getPreparedKeys())?.keys ?? [];
    if (enabledKeys.some(key => key.providerId === requested.provider.id)) {
      const resolved = await createDirectByokReferenceResolver(enabledKeys)(modelId);
      if (resolved === null || resolved === modelId) return true;
      return isCatalogModelServable(routing, resolved, checkCatalogKey);
    }
  }
  return isCatalogModelServable(routing, modelId, checkCatalogKey);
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
  const checkCatalogKey = createCatalogKeyChecker(routing);
  const servable = await Promise.all(
    candidates.map(modelId => isCandidateServable(routing, modelId, checkCatalogKey))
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
  const kiloRouting: CandidateRouting = { ...routing, loadStoredByokKeys: null };
  const checkCatalogKey = createCatalogKeyChecker(kiloRouting);
  const servable = await Promise.all(
    candidates.map(modelId => isCandidateServable(kiloRouting, modelId, checkCatalogKey))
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
