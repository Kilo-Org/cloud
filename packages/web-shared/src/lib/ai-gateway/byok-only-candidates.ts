import { isVirtualAutoModelId } from '@kilocode/auto-routing-contracts';
import { createByokOnlyModelCheck } from './catalog-visibility';
import { tagClaudeBillingByokModels } from './claude-billing/byok-models';
import { claudeBillingSupportsApiKind } from './claude-billing/routing';
import {
  catalogKeyServes,
  chatGptCandidateIds,
  type GatewaySettingsRouting,
} from './gateway-settings-candidates';
import { autoProviderPreferences, resolveModelProviderAccess } from './model-provider-access';
import { byokOnlyProvidersForModel } from './providers/byok-only-providers';
import { getByokOnlyProvidersConfig } from './providers/byok-only-providers-config';
import { resolveOpenRouterModelAlias } from './providers/gateway-models-cache';
import {
  getProviderSlugsForModels,
  getModelNonTrainingProviderSlugsIndex,
} from './providers/openrouter/models-by-provider-index.server';
import { isDataCollectionExplicitlyDisallowed } from './providers/openrouter/types';
import { isNonTrialEnterpriseOrganization } from '@kilocode/web-shared/lib/organizations/non-trial-enterprise';
import { readDb } from '@kilocode/web-shared/lib/drizzle';

type CandidateRouting = Pick<
  GatewaySettingsRouting,
  'apiKind' | 'policy' | 'requestProvider' | 'effectivePrivacy' | 'loadStoredByokKeys'
> & {
  caller: { userId: string; organizationId: string | undefined; botId?: string } | null;
};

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
  // CLI decisions have no request provider, but gateway keys still inherit organization privacy.
  const requestProvider = { ...routing.requestProvider, ...effectivePrivacy };
  const preferences = autoProviderPreferences(requestProvider);
  const [providers, nonTraining] = await Promise.all([
    getProviderSlugsForModels(targets),
    isDataCollectionExplicitlyDisallowed(effectivePrivacy)
      ? getModelNonTrainingProviderSlugsIndex()
      : undefined,
  ]);
  const organizationId = caller?.organizationId;
  let enterprise: Promise<boolean> | undefined;
  const requiresKey = createByokOnlyModelCheck(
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
      const partner = access.allowedProviders
        ? undefined
        : {
            servedModelId,
            apiKind: routing.apiKind,
            requestProvider,
          };
      // An empty intersection cannot prove a BYOK-only denial. Still check the known providers
      // so preferences cannot re-admit a model already excluded from the catalog.
      if (!(await requiresKey(id, routes.length ? routes : known, partner))) return false;
      return !(await catalogKeyServes({ ...routing, requestProvider }, id, access));
    })
  );
  const ineligible = ids.filter((_, index) => denied[index]);
  // Auto Free and anonymous requests never use the caller's keys or connections.
  if (!ineligible.length || !caller || !routing.loadStoredByokKeys) return ineligible;
  const [chatGpt, claude] = await Promise.all([
    chatGptCandidateIds(caller, routing.apiKind, ineligible),
    routing.apiKind === null || claudeBillingSupportsApiKind(routing.apiKind)
      ? tagClaudeBillingByokModels(
          organizationId
            ? { kind: 'organization', organizationId }
            : { kind: 'personal', kiloUserId: caller.userId },
          ineligible.map(id => ({ id, hasUserByokAvailable: false }))
        )
      : null,
  ]);
  return ineligible.filter(
    (id, index) => !chatGpt.includes(id) && !claude?.[index].hasUserByokAvailable
  );
}
