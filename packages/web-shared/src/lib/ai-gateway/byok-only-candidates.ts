import { isVirtualAutoModelId } from '@kilocode/auto-routing-contracts';
import { kiloRoutesExhaustedFor } from './kilo-routes-exhausted';
import { tagClaudeBillingByokModels } from './claude-billing/byok-models';
import { claudeBillingSupportsApiKind } from './claude-billing/routing';
import {
  catalogKeyServes,
  chatGptCandidateIds,
  type GatewaySettingsRouting,
} from './gateway-settings-candidates';
import { autoProviderPreferences, resolveModelProviderAccess } from './model-provider-access';
import { isOpenAiChatGptModel } from './openai-chatgpt/routing';
import { isClaudeModel } from './providers/anthropic/claude-model';
import { byokOnlyProvidersForModel } from './providers/byok-only-providers';
import { getByokOnlyProvidersConfig } from './providers/byok-only-providers-config';
import { resolveOpenRouterModelAlias } from './providers/gateway-models-cache';
import { getRequestIgnoredVercelProviderIds } from './providers/openrouter/inference-provider-id';
import {
  getProviderSlugsForModel,
  getProviderSlugsForModels,
  getModelNonTrainingProviderSlugsIndex,
} from './providers/openrouter/models-by-provider-index.server';
import { isDataCollectionExplicitlyDisallowed } from './providers/openrouter/types';
import { isNonTrialEnterpriseOrganization } from '@kilocode/web-shared/lib/organizations/non-trial-enterprise';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  getEffectiveModelDecision,
  type EffectiveModelDecision,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import type { ProviderLookup } from '@kilocode/web-shared/lib/model-allow.server';

const ANTHROPIC_MODEL_PREFIX = /^anthropic\//i;

type CandidateRouting = Pick<
  GatewaySettingsRouting,
  'apiKind' | 'policy' | 'requestProvider' | 'effectivePrivacy' | 'loadStoredByokKeys'
> & {
  getModelDecision?: (model: string) => Promise<EffectiveModelDecision>;
  providerLookup?: ProviderLookup;
  caller: { userId: string; organizationId: string | undefined; botId?: string } | null;
};

function batchedLookup(
  ids: readonly string[],
  targets: readonly string[],
  providers: ReadonlyMap<string, ReadonlySet<string>>
): ProviderLookup {
  const byModel = new Map<string, Promise<ReadonlySet<string>>>();
  const resolvedSlugs = (modelId: string) =>
    Promise.resolve(providers.get(modelId) ?? new Set<string>());
  ids.forEach((id, index) => byModel.set(id, resolvedSlugs(targets[index])));
  for (const target of targets) {
    if (!byModel.has(target)) byModel.set(target, resolvedSlugs(target));
  }
  const singles = new Map<string, Promise<ReadonlySet<string>>>();
  return modelId => {
    const known = byModel.get(modelId);
    if (known) return known;
    let single = singles.get(modelId);
    if (!single) {
      single = getProviderSlugsForModel(modelId);
      singles.set(modelId, single);
    }
    return single;
  };
}

/** Check the same providers as the picker, without building a full catalog on the inference path. */
export async function byokOnlyIneligibleCandidates(
  routing: CandidateRouting,
  getCandidateIds: () => Promise<readonly string[]>
): Promise<string[]> {
  const { rules } = await getByokOnlyProvidersConfig();
  if (!rules.length) return [];
  const ids = [...new Set(await getCandidateIds())].filter(
    id => !isVirtualAutoModelId(id) && byokOnlyProvidersForModel(rules, id).length > 0
  );
  if (!ids.length) return [];

  const targets = await Promise.all(ids.map(id => resolveOpenRouterModelAlias(id)));
  const { caller, policy, effectivePrivacy } = routing;
  // Previews have no request provider, but gateway keys still inherit organization privacy.
  const requestProvider = { ...routing.requestProvider, ...effectivePrivacy };
  const preferences = autoProviderPreferences(requestProvider);
  const [providers, nonTraining] = await Promise.all([
    getProviderSlugsForModels(targets),
    isDataCollectionExplicitlyDisallowed(effectivePrivacy)
      ? getModelNonTrainingProviderSlugsIndex()
      : undefined,
  ]);
  const requestedProviderSlugs = routing.providerLookup ?? batchedLookup(ids, targets, providers);
  const requestIgnoredProviders = getRequestIgnoredVercelProviderIds(requestProvider);
  const decisions = new Map<string, Promise<EffectiveModelDecision>>();
  const getModelDecision = (modelId: string): Promise<EffectiveModelDecision> => {
    if (routing.getModelDecision) return routing.getModelDecision(modelId);
    if (!policy) return Promise.resolve({ allowed: true });
    let decision = decisions.get(modelId);
    if (!decision) {
      decision = getEffectiveModelDecision(policy, modelId, requestedProviderSlugs);
      decisions.set(modelId, decision);
    }
    return decision;
  };
  const organizationId = caller?.organizationId;
  let enterprise: Promise<boolean> | undefined;
  const requiresKey = kiloRoutesExhaustedFor(
    () =>
      (enterprise ??= organizationId
        ? isNonTrialEnterpriseOrganization(organizationId, readDb)
        : Promise.resolve(false))
  );
  const denied = await Promise.all(
    ids.map(async (id, index) => {
      const servedModelId = targets[index];
      const access = await resolveModelProviderAccess({
        model: id,
        groupPolicy: policy,
        settings: undefined,
        requestProvider,
        effectivePrivacy,
        getModelDecision,
        providerLookup: requestedProviderSlugs,
      });
      // The policy branch handles denials and its own key exceptions.
      if (access.groupDecision && !access.groupDecision.allowed) return false;
      const known = access.allowedProviders ?? providers.get(servedModelId);
      if (!known?.size) return false;
      const compliant = nonTraining?.get(servedModelId);
      const routes = [...known].filter(
        provider =>
          preferences.allows(provider) &&
          !preferences.ignores(provider) &&
          (!compliant || compliant.has(provider))
      );
      // An empty intersection cannot prove a BYOK-only denial. Still check the known providers
      // so preferences cannot re-admit a model already excluded from the catalog.
      if (!(await requiresKey(id, routes.length ? routes : known))) return false;
      return !(await catalogKeyServes({ ...routing, requestProvider }, id, access, {
        providerLookup: requestedProviderSlugs,
        requestIgnoredProviders,
      }));
    })
  );
  const ineligible = ids.filter((_, index) => denied[index]);
  // Auto Free and anonymous requests never use the caller's keys or connections.
  if (!ineligible.length || !caller || !routing.loadStoredByokKeys) return ineligible;
  const targetById = new Map(ids.map((id, index) => [id, targets[index]]));
  const chatGptCandidates = ineligible.filter(id => isOpenAiChatGptModel(targetById.get(id) ?? id));
  const claudeCandidates = ineligible.filter(id => {
    const target = (targetById.get(id) ?? id).trim();
    return ANTHROPIC_MODEL_PREFIX.test(target) && isClaudeModel(target);
  });
  const claudeCanServe = routing.apiKind === null || claudeBillingSupportsApiKind(routing.apiKind);
  const [chatGpt, claude] = await Promise.all([
    chatGptCandidates.length
      ? chatGptCandidateIds(caller, routing.apiKind, chatGptCandidates)
      : Promise.resolve([]),
    claudeCanServe && claudeCandidates.length
      ? tagClaudeBillingByokModels(
          organizationId
            ? { kind: 'organization', organizationId }
            : { kind: 'personal', kiloUserId: caller.userId },
          claudeCandidates.map(id => ({ id, hasUserByokAvailable: false }))
        )
      : Promise.resolve(null),
  ]);
  const claudeServed = new Set<string>();
  if (claude) {
    claudeCandidates.forEach((id, index) => {
      if (claude[index]?.hasUserByokAvailable) claudeServed.add(id);
    });
  }
  return ineligible.filter(id => !chatGpt.includes(id) && !claudeServed.has(id));
}
