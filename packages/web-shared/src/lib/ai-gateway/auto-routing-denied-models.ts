import {
  isVirtualAutoModelId,
  type AutoRouter,
  type AutoRoutingDeniedModelsRequest,
} from '@kilocode/auto-routing-contracts';
import { organizations } from '@kilocode/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { getCachedRoutingTable } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  byokOwner,
  enabledStoredByokKeys,
  getStoredByokKeys,
  type StoredByokKeys,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { isByokPrivateModelId } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider';
import {
  createDirectByokReferenceResolver,
  getDirectByokModel,
  supportsCatalogMode,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import type { GatewayChatApiKind } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { isLatestAliasId } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { isNonTrialEnterpriseOrganization } from '@kilocode/web-shared/lib/organizations/non-trial-enterprise';
import { gatewaySettingsIneligibleCandidates } from '@kilocode/web-shared/lib/ai-gateway/gateway-settings-candidates';
import {
  getRuntimeOrganizationFeatures,
  isOrganizationFeatureEnabled,
  organizationFeaturesRefreshFailed,
  organizationFeaturesServedColdDefault,
} from '@kilocode/web-shared/lib/ai-gateway/organization-features';
import { getOrganizationGatewaySettings } from '@kilocode/web-shared/lib/ai-gateway/providers/organization-gateway-settings';
import { isDeniedByProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { ORGANIZATION_BOT_ID } from '@kilocode/web-shared/lib/ai-gateway/organization-bot';
import { getEffectiveProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import {
  normalizeInferenceProviderId,
  openRouterToVercelInferenceProviderId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  getModelNonTrainingProviderSlugsIndex,
  type ModelNonTrainingProviderSlugsIndex,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import {
  isDataCollectionExplicitlyDisallowed,
  type OpenRouterProviderConfig,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { kiloRoutesExhaustedFor } from '@kilocode/web-shared/lib/ai-gateway/kilo-routes-exhausted';
import {
  VIRTUAL_PROVIDER,
  withoutVirtualProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';
import { getConfiguredUnavailableModelIdSet } from '@kilocode/web-shared/lib/ai-gateway/unavailable-models';
import {
  isKeyPlanStep,
  planRoutes,
} from '@kilocode/web-shared/lib/ai-gateway/providers/route-plan';
import {
  allowsInferenceProviderUserByok,
  getEffectiveModelDecision,
  isModelAllowedForProviderKey,
  resolveOrganizationDefaultModelPolicy,
  resolveOrganizationMemberModelPolicy,
  type EffectiveModelDecision,
  type EffectiveOrganizationModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import {
  getAllowedDirectByokCatalogModelIds,
  modelsServedByOrganizationInferenceProviderUserByok,
} from '@kilocode/web-shared/lib/ai-gateway/byok/organization-inference-provider-user-byok';

export function policyNeedsCandidateEvaluation(policy: EffectiveOrganizationModelPolicy): boolean {
  return (
    policy.requireModelInCurrentSnapshot === true ||
    policy.organizationProviderCeiling !== undefined ||
    policy.memberGrant.mode !== 'unrestricted'
  );
}

export function candidateModelIdsFromTable(
  table: { routes: Record<string, ReadonlyArray<{ model: string }>> } | null
): string[] {
  const fromTable = Object.values(table?.routes ?? {}).flatMap(candidates =>
    candidates.map(candidate => candidate.model)
  );
  return [...new Set(fromTable.filter(id => !isVirtualAutoModelId(id)))];
}

export function deniedModelIdsForCandidates(
  policy: EffectiveOrganizationModelPolicy,
  candidateIds: ReadonlyArray<string>,
  isAllowed: (modelId: string) => boolean
): string[] {
  const normalizedDeny = new Set(
    policy.memberGrant.mode === 'organization_baseline'
      ? policy.organizationModelDenyList.map(normalizeModelId)
      : []
  );
  const denied = new Set(normalizedDeny);
  for (const candidate of new Set(candidateIds.filter(id => !isVirtualAutoModelId(id)))) {
    if (normalizedDeny.has(normalizeModelId(candidate)) || !isAllowed(candidate)) {
      denied.add(candidate);
    }
  }
  return [...denied];
}

export type PolicyEvaluationMemo = {
  getDecision: (modelId: string) => Promise<EffectiveModelDecision>;
  getDirectByokCatalogModelIds: () => Promise<ReadonlySet<string>>;
};

/** Shares per-candidate policy decisions and direct-BYOK enumeration across concurrent denial branches. */
export function createPolicyEvaluationMemo(
  policy: EffectiveOrganizationModelPolicy
): PolicyEvaluationMemo {
  const decisions = new Map<string, Promise<EffectiveModelDecision>>();
  let directByokCatalogModelIds: Promise<ReadonlySet<string>> | undefined;
  return {
    getDecision: modelId => {
      let decision = decisions.get(modelId);
      if (!decision) {
        decision = getEffectiveModelDecision(policy, modelId);
        decisions.set(modelId, decision);
      }
      return decision;
    },
    getDirectByokCatalogModelIds: () =>
      (directByokCatalogModelIds ??= getAllowedDirectByokCatalogModelIds(
        policy.customLlmGrantee.organizationId,
        policy
      )),
  };
}

export async function collectDeniedAutoRoutingModelIds(
  policy: EffectiveOrganizationModelPolicy,
  router: AutoRouter,
  memo?: PolicyEvaluationMemo
): Promise<string[]> {
  if (!policyNeedsCandidateEvaluation(policy)) return [];
  return deniedAutoRoutingCandidates(
    policy,
    candidateModelIdsFromTable(await getCachedRoutingTable(router)),
    memo
  );
}

/**
 * Whether one of the organization's keys serves an allowed model under the policy's provider
 * routes, as `getProvider` would route it. The keys are read once, and only when asked. Without the
 * request's API, a key that serves the model over any API counts.
 */
type OrganizationKeyServingOptions = {
  apiKind?: GatewayChatApiKind;
  allowDirectByok?: boolean;
  allowGatewayByok?: boolean;
  requestIgnoredProviders?: ReadonlySet<string>;
};

function organizationKeyServing(
  policy: EffectiveOrganizationModelPolicy,
  organizationId: string,
  options: OrganizationKeyServingOptions = {}
) {
  const {
    apiKind,
    allowDirectByok = true,
    allowGatewayByok = true,
    requestIgnoredProviders = new Set<string>(),
  } = options;
  let storedKeys: Promise<StoredByokKeys> | undefined;
  return async (modelId: string, decision: EffectiveModelDecision): Promise<boolean> => {
    const eligibleProviderRoutes = decision.eligibleProviderRoutes;
    const plan = await planRoutes({
      requestedModel: modelId,
      apiKind: apiKind ?? 'chat_completions',
      loadKeys: async () =>
        (
          await (storedKeys ??= getStoredByokKeys(readDb, {
            type: 'organization',
            id: organizationId,
          }))
        ).keys,
      // As in `resolveProviderAndPolicy`: provider allow-lists cannot name a private provider.
      isDirectByokProviderAllowed: async target =>
        target.kind === 'provider'
          ? await isModelAllowedForProviderKey(policy, modelId, target.providerSlug)
          : true,
      getAllowedProviders: async () => eligibleProviderRoutes,
      getRoutingProviderConfig: async () =>
        eligibleProviderRoutes
          ? { only: withoutVirtualProvider([...eligibleProviderRoutes]) }
          : undefined,
      requestIgnoredProviders,
    });
    return plan.some(step => {
      if (!isKeyPlanStep(step)) return false;
      if (!allowDirectByok && step.route === 'direct-byok') return false;
      if (!allowGatewayByok && step.route === 'gateway-byok') return false;
      if (apiKind) return step.decision === 'serves';
      return step.decision === 'serves' || step.decision === 'unsupported-api-kind';
    });
  };
}

export async function deniedAutoRoutingCandidates(
  policy: EffectiveOrganizationModelPolicy,
  candidateIds: ReadonlyArray<string>,
  memo: PolicyEvaluationMemo = createPolicyEvaluationMemo(policy)
): Promise<string[]> {
  // A policy that needs no evaluation has an unrestricted member grant, and the organization
  // deny list applies to baseline grants only, so it denies nothing.
  if (!policyNeedsCandidateEvaluation(policy)) return [];

  const uniqueCandidates = [...new Set(candidateIds.filter(id => !isVirtualAutoModelId(id)))];
  const allowed = new Set<string>();
  const denied: string[] = [];
  const allowedForInferenceProviderUserByok: string[] = [];
  const organizationId = policy.customLlmGrantee.organizationId;
  let isNonTrialEnterprise: Promise<boolean> | undefined;
  const kiloRoutesExhausted = kiloRoutesExhaustedFor(
    () => (isNonTrialEnterprise ??= isNonTrialEnterpriseOrganization(organizationId, readDb))
  );
  const keyServing = organizationKeyServing(policy, organizationId);
  await Promise.all(
    uniqueCandidates.map(async modelId => {
      const decision = await memo.getDecision(modelId);
      if (decision.allowed) {
        if (
          !(await kiloRoutesExhausted(modelId, decision.eligibleProviderRoutes)) ||
          (await keyServing(modelId, decision))
        ) {
          allowed.add(modelId);
        } else {
          denied.push(modelId);
        }
        return;
      }
      denied.push(modelId);
      if (allowsInferenceProviderUserByok(decision)) {
        allowedForInferenceProviderUserByok.push(modelId);
      }
    })
  );
  const directByokCatalogModelIds =
    denied.length > 0 ? await memo.getDirectByokCatalogModelIds() : new Set<string>();
  for (const modelId of denied) {
    if (directByokCatalogModelIds.has(modelId)) allowed.add(modelId);
  }
  for (const modelId of await modelsServedByOrganizationInferenceProviderUserByok(
    policy.customLlmGrantee.organizationId,
    allowedForInferenceProviderUserByok
  )) {
    allowed.add(modelId);
  }
  return deniedModelIdsForCandidates(policy, uniqueCandidates, modelId => allowed.has(modelId));
}

export type PrivacyCandidateOptions = {
  zdr?: boolean;
  policy?: EffectiveOrganizationModelPolicy | null;
  requestProvider?: Pick<OpenRouterProviderConfig, 'only' | 'ignore'>;
  apiKind?: GatewayChatApiKind;
  memo?: PolicyEvaluationMemo;
};

/**
 * Denies candidates that cannot satisfy effective privacy (`data_collection: 'deny'` or `zdr: true`).
 * Under `zdr: true`, custom LLMs and free models are denied by `isDeniedByProviderPrivacy`, and
 * managed candidates are intersected against non-training providers (downstream OpenRouter/Vercel
 * `zdr: true` enforces prompt retention because `models_by_provider` stores worst-case
 * `retainsPrompts`). Direct BYOK strips `provider` flags before sending upstream, so direct BYOK
 * keys never rescue a privacy-denied candidate; only Vercel/gateway BYOK keys that preserve
 * `provider` privacy flags can rescue a candidate when managed Kilo routes are filtered or exhausted.
 */
async function dataCollectionRequiredCandidates(
  candidateIds: ReadonlyArray<string>,
  nonTrainingIndex: ModelNonTrainingProviderSlugsIndex,
  options: PrivacyCandidateOptions
): Promise<string[]> {
  const { zdr = false, policy = null, requestProvider, apiKind } = options;
  const memo = options.memo ?? (policy ? createPolicyEvaluationMemo(policy) : null);
  const privacy = zdr ? { zdr } : { data_collection: 'deny' as const };
  const requestOnly = requestProvider?.only?.length
    ? new Set(requestProvider.only.map(provider => normalizeInferenceProviderId(provider)))
    : undefined;
  // Endpoint-specific ignores such as `deepinfra/turbo` leave the provider's other endpoints eligible.
  const requestIgnored = new Set(
    (requestProvider?.ignore ?? [])
      .filter(provider => !provider.includes('/'))
      .map(provider => normalizeInferenceProviderId(provider))
  );
  const requestIgnoredVercel = new Set(
    [...requestIgnored].map(openRouterToVercelInferenceProviderId)
  );
  const matchesProviderSet = (set: ReadonlySet<string>, provider: string) =>
    set.has(provider) || set.has(openRouterToVercelInferenceProviderId(provider));
  const evaluatePolicyProviders = policy !== null && policyNeedsCandidateEvaluation(policy);
  let isNonTrialEnterprise: Promise<boolean> | undefined;
  const kiloRoutesExhausted = policy
    ? kiloRoutesExhaustedFor(
        () =>
          (isNonTrialEnterprise ??= isNonTrialEnterpriseOrganization(
            policy.customLlmGrantee.organizationId,
            readDb
          ))
      )
    : null;
  const vercelByokKeyServing = policy
    ? organizationKeyServing(policy, policy.customLlmGrantee.organizationId, {
        apiKind,
        allowDirectByok: false,
        allowGatewayByok: false,
        requestIgnoredProviders: requestIgnoredVercel,
      })
    : null;
  const managedByokKeyServing = policy
    ? organizationKeyServing(policy, policy.customLlmGrantee.organizationId, {
        apiKind,
        allowDirectByok: false,
        requestIgnoredProviders: requestIgnoredVercel,
      })
    : null;

  const requiresDataCollection = await Promise.all(
    candidateIds.map(async modelId => {
      if (await isDeniedByProviderPrivacy(modelId, privacy)) return true;
      const compliantProviders = nonTrainingIndex.get(modelId);
      if (!compliantProviders) return false;
      if (compliantProviders.size === 0) return true;
      // Snapshot-only virtual models (e.g. `openrouter/auto`) have no concrete provider of their
      // own, so they cannot be intersected with provider allow-lists or request `only`/`ignore`.
      if (compliantProviders.has(VIRTUAL_PROVIDER.slug)) return false;

      let policyOnly: ReadonlySet<string> | undefined;
      if (evaluatePolicyProviders && memo) {
        const decision = await memo.getDecision(modelId);
        if (decision.allowed && decision.eligibleProviderRoutes) {
          policyOnly = new Set(withoutVirtualProvider([...decision.eligibleProviderRoutes]));
        }
      }

      const policyCompliantNotIgnored = [...compliantProviders].filter(
        provider =>
          (!policyOnly || policyOnly.has(provider)) && !matchesProviderSet(requestIgnored, provider)
      );
      const surviving = policyCompliantNotIgnored.filter(
        provider => !requestOnly || matchesProviderSet(requestOnly, provider)
      );
      if (surviving.length === 0) {
        // `applyVercelSettings` ignores request `provider.only` for an org's Vercel inference-provider
        // BYOK key while still forwarding `data_collection` / `zdr`.
        if (vercelByokKeyServing && policyCompliantNotIgnored.length > 0) {
          return !(await vercelByokKeyServing(modelId, {
            allowed: true,
            eligibleProviderRoutes: new Set(policyCompliantNotIgnored),
          }));
        }
        return true;
      }
      if (
        kiloRoutesExhausted &&
        managedByokKeyServing &&
        (await kiloRoutesExhausted(modelId, new Set(surviving)))
      ) {
        const servingDecision: EffectiveModelDecision = {
          allowed: true,
          eligibleProviderRoutes: new Set(surviving),
        };
        return !(await managedByokKeyServing(modelId, servingDecision));
      }
      return false;
    })
  );
  return candidateIds.filter((_modelId, index) => requiresDataCollection[index]);
}

export async function dataCollectionRequiredAutoRoutingCandidates(
  candidateIds: ReadonlyArray<string>,
  options: PrivacyCandidateOptions = {}
): Promise<string[]> {
  return await dataCollectionRequiredCandidates(
    candidateIds,
    await getModelNonTrainingProviderSlugsIndex(),
    options
  );
}

export async function collectDataCollectionRequiredAutoRoutingModelIds(
  router: AutoRouter,
  options: PrivacyCandidateOptions = {}
): Promise<string[]> {
  const [table, nonTrainingIndex] = await Promise.all([
    getCachedRoutingTable(router),
    getModelNonTrainingProviderSlugsIndex(),
  ]);
  return dataCollectionRequiredCandidates(
    candidateModelIdsFromTable(table),
    nonTrainingIndex,
    options
  );
}

// The gateway evaluation for named candidates, served to the auto-routing worker's CLI path.
// A CLI request carries no provider privacy of its own, so only the organization's
// data-collection setting can deny data-collection-required models.
export type GatewayDeniedModelsRequest = AutoRoutingDeniedModelsRequest & {
  organizationBot?: boolean;
  apiKind?: GatewayChatApiKind;
};

async function mayNameCatalogModeKeyModel(model: string): Promise<boolean> {
  if (isByokPrivateModelId(model.toLowerCase())) return true;
  const directByok = await getDirectByokModel(model.toLowerCase());
  return directByok !== null && supportsCatalogMode(directByok.provider);
}

async function resolveCatalogModeCandidateIds(
  candidateIds: ReadonlyArray<string>,
  loadStoredByokKeys: () => Promise<StoredByokKeys>
): Promise<string[]> {
  const mayResolve = await Promise.all(candidateIds.map(mayNameCatalogModeKeyModel));
  if (!mayResolve.includes(true)) return [...candidateIds];
  const resolveReference = createDirectByokReferenceResolver(
    enabledStoredByokKeys(await loadStoredByokKeys())
  );
  return await Promise.all(
    candidateIds.map(async (modelId, index) =>
      mayResolve[index] ? ((await resolveReference(modelId)) ?? modelId) : modelId
    )
  );
}

export async function deniedAutoRoutingModelIdsForMember(
  request: GatewayDeniedModelsRequest
): Promise<string[]> {
  // An organization bot key is not a member: organization-level policy only.
  const policy = request.organizationBot
    ? await resolveOrganizationDefaultModelPolicy({ organizationId: request.organizationId })
    : await resolveOrganizationMemberModelPolicy({
        organizationId: request.organizationId,
        kiloUserId: request.userId,
        fromDb: readDb,
      });
  const candidateIds = [...new Set(request.modelIds.filter(id => !isVirtualAutoModelId(id)))];
  const owner = byokOwner(request.userId, request.organizationId);
  let storedKeys: Promise<StoredByokKeys> | undefined;
  const loadStoredByokKeys = () => (storedKeys ??= getStoredByokKeys(readDb, owner));
  const servedIds = await resolveCatalogModeCandidateIds(candidateIds, loadStoredByokKeys);
  const uniqueServedIds = [...new Set(servedIds)];
  const servedIdSet = new Set(uniqueServedIds);
  const memo = createPolicyEvaluationMemo(policy);
  const [deniedByPolicy, deniedByPrivacy, deniedByGatewaySettings, configuredUnavailable] =
    await Promise.all([
      deniedAutoRoutingCandidates(policy, uniqueServedIds, memo),
      isDataCollectionExplicitlyDisallowed(
        getEffectiveProviderPrivacy(undefined, policy.dataCollection)
      )
        ? dataCollectionRequiredAutoRoutingCandidates(uniqueServedIds, {
            policy,
            apiKind: request.apiKind,
            memo,
          })
        : [],
      gatewaySettingsDeniedCandidatesForMember(
        request,
        policy,
        uniqueServedIds,
        loadStoredByokKeys
      ),
      getConfiguredUnavailableModelIdSet(),
    ]);
  const deniedByUnavailable = uniqueServedIds.filter(id => configuredUnavailable.has(id));
  const deniedServed = new Set([
    ...deniedByPolicy,
    ...deniedByPrivacy,
    ...deniedByGatewaySettings,
    ...deniedByUnavailable,
  ]);
  return [
    ...new Set([
      ...deniedByPolicy.filter(id => !servedIdSet.has(id)),
      ...candidateIds.filter((_, index) => deniedServed.has(servedIds[index])),
    ]),
  ];
}

async function gatewaySettingsDeniedCandidatesForMember(
  request: GatewayDeniedModelsRequest,
  policy: EffectiveOrganizationModelPolicy,
  candidateIds: ReadonlyArray<string>,
  loadStoredByokKeys: () => Promise<StoredByokKeys>
): Promise<string[]> {
  const [organization] = await readDb
    .select({ plan: organizations.plan, settings: organizations.settings })
    .from(organizations)
    .where(and(eq(organizations.id, request.organizationId), isNull(organizations.deleted_at)))
    .limit(1);
  if (!organization) return [];
  const features = await getRuntimeOrganizationFeatures();
  const gatewaySettings = getOrganizationGatewaySettings(features, {
    id: request.organizationId,
    plan: organization.plan,
    settings: organization.settings,
  });
  const storedRestricted =
    organization.plan === 'enterprise' &&
    Boolean(organization.settings?.disable_openrouter || organization.settings?.data_region);
  const featuresUnavailable =
    organizationFeaturesServedColdDefault() ||
    (organizationFeaturesRefreshFailed() &&
      !isOrganizationFeatureEnabled(features, 'gateway_settings', request.organizationId));
  const { openRouterDisabled, dataRegion } =
    !gatewaySettings.openRouterDisabled && storedRestricted && featuresUnavailable
      ? {
          openRouterDisabled: true,
          dataRegion: organization.settings?.data_region ?? null,
        }
      : gatewaySettings;
  if (!openRouterDisabled) return [];
  let isNonTrialEnterprise: Promise<boolean> | undefined;
  return gatewaySettingsIneligibleCandidates(
    {
      region: dataRegion,
      // A CLI decision names its candidates before the request, so its API is not known yet.
      apiKind: null,
      policy,
      settings: organization.settings,
      requestProvider: undefined,
      effectivePrivacy: getEffectiveProviderPrivacy(undefined, policy.dataCollection),
      isNonTrialEnterprise: () =>
        (isNonTrialEnterprise ??=
          organization.plan === 'enterprise'
            ? isNonTrialEnterpriseOrganization(request.organizationId, readDb)
            : Promise.resolve(false)),
      caller: {
        userId: request.userId,
        organizationId: request.organizationId,
        ...(request.organizationBot ? { botId: ORGANIZATION_BOT_ID } : {}),
      },
      loadStoredByokKeys,
    },
    // An alias runs as its pin or stored target, which are candidates of their own.
    candidateIds.filter(id => !isLatestAliasId(id))
  );
}
