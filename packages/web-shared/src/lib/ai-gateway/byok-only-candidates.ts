import { isVirtualAutoModelId } from '@kilocode/auto-routing-contracts';
import { kiloRoutesExhaustedFor } from './kilo-routes-exhausted';
import { tagClaudeBillingByokModels } from './claude-billing/byok-models';
import { claudeBillingSupportsApiKind, resolveClaudeBillingModel } from './claude-billing/routing';
import {
  getCachedClaudeBillingServedModelIds,
  getCachedOpenAiChatGptByokModelIds,
} from './connection-eligibility-cache';
import { catalogKeyServes, type GatewaySettingsRouting } from './gateway-settings-candidates';
import {
  getOpenAiChatGptByokModelIds,
  isOpenAiChatGptModelId,
  openAiChatGptOwnerCandidates,
  openAiChatGptOwnerKey,
} from './openai-chatgpt/routing';
import { autoProviderPreferences, resolveModelProviderAccess } from './model-provider-access';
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
  const chatGptCandidates =
    routing.apiKind === 'responses' || routing.apiKind === null
      ? ineligible.filter(id => {
          const target = targetById.get(id);
          return target !== undefined && isOpenAiChatGptModelId(target);
        })
      : [];
  const claudeCandidates =
    routing.apiKind === null || claudeBillingSupportsApiKind(routing.apiKind)
      ? (
          await Promise.all(
            ineligible.map(async id => {
              const target = targetById.get(id);
              return target !== undefined && (await resolveClaudeBillingModel(target)) !== null
                ? id
                : null;
            })
          )
        ).filter((id): id is string => id !== null)
      : [];
  const [chatGpt, claude] = await Promise.all([
    chatGptCandidates.length > 0
      ? Promise.all(
          openAiChatGptOwnerCandidates(caller).map(owner =>
            getCachedOpenAiChatGptByokModelIds(
              openAiChatGptOwnerKey(owner),
              chatGptCandidates,
              () => getOpenAiChatGptByokModelIds(owner, chatGptCandidates)
            )
          )
        ).then(results => new Set(results.flatMap(served => [...(served ?? [])])))
      : new Set<string>(),
    claudeCandidates.length > 0
      ? getCachedClaudeBillingServedModelIds(
          organizationId ? `org:${organizationId}` : `user:${caller.userId}`,
          claudeCandidates,
          async () => {
            const candidates: { id: string; hasUserByokAvailable?: boolean }[] =
              claudeCandidates.map(id => ({ id, hasUserByokAvailable: false }));
            const tagged = await tagClaudeBillingByokModels(
              organizationId
                ? { kind: 'organization', organizationId }
                : { kind: 'personal', kiloUserId: caller.userId },
              candidates
            );
            return new Set(
              tagged.filter(model => model.hasUserByokAvailable === true).map(model => model.id)
            );
          }
        )
      : Promise.resolve(new Set<string>()),
  ]);
  return ineligible.filter(id => !chatGpt.has(id) && !claude.has(id));
}
