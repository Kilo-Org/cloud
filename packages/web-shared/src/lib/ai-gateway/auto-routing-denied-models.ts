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
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import {
  createDirectByokReferenceResolver,
  getDirectByokModel,
  supportsCatalogMode,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import type { GatewayChatApiKind } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { isLatestAliasId } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { isNonTrialEnterpriseOrganization } from '@kilocode/web-shared/lib/organizations/non-trial-enterprise';
import { gatewaySettingsIneligibleCandidates } from '@kilocode/web-shared/lib/ai-gateway/gateway-settings-candidates';
import { byokOnlyIneligibleCandidates } from './byok-only-candidates';
import { getOrganizationGatewaySettings } from '@kilocode/web-shared/lib/ai-gateway/providers/organization-gateway-settings';
import { isDeniedByProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { ORGANIZATION_BOT_ID } from '@kilocode/web-shared/lib/ai-gateway/organization-bot';
import { getEffectiveProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import { autoProviderPreferences, createBatchedProviderLookup } from './model-provider-access';
import type { ProviderLookup } from '@kilocode/web-shared/lib/model-allow.server';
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

export type PolicyEvaluationMemo = {
  getDecision: (modelId: string) => Promise<EffectiveModelDecision>;
  getDirectByokCatalogModelIds: () => Promise<ReadonlySet<string>>;
  providerLookup?: ProviderLookup;
};

/** Shares per-candidate policy decisions and direct-BYOK enumeration across concurrent denial branches. */
export function createPolicyEvaluationMemo(
  policy: EffectiveOrganizationModelPolicy,
  providerLookup?: ProviderLookup
): PolicyEvaluationMemo {
  const decisions = new Map<string, Promise<EffectiveModelDecision>>();
  let directByokCatalogModelIds: Promise<ReadonlySet<string>> | undefined;
  return {
    getDecision: modelId => {
      let decision = decisions.get(modelId);
      if (!decision) {
        decision = providerLookup
          ? getEffectiveModelDecision(policy, modelId, providerLookup)
          : getEffectiveModelDecision(policy, modelId);
        decisions.set(modelId, decision);
      }
      return decision;
    },
    getDirectByokCatalogModelIds: () =>
      (directByokCatalogModelIds ??= getAllowedDirectByokCatalogModelIds(
        policy.customLlmGrantee.organizationId,
        policy
      )),
    ...(providerLookup && { providerLookup }),
  };
}

// Bound both policy work and the /decide payload for a small pin. Only off-table hints
// count: all routing-table candidates and any unknown worker pick are always evaluated.
const MAX_OFF_TABLE_PIN_HINTS = 64;

export async function collectDeniedAutoRoutingModelIds(
  policy: EffectiveOrganizationModelPolicy,
  router: AutoRouter,
  memo?: PolicyEvaluationMemo
): Promise<string[]> {
  if (!policyNeedsCandidateEvaluation(policy)) return [];
  const usesOrganizationBaseline =
    policy.memberGrant.mode === 'organization_baseline' ||
    (policy.memberGrant.mode === 'selected' && policy.memberGrant.includeOrganizationBaseline);
  const allowList = usesOrganizationBaseline ? policy.organizationModelAllowList : undefined;
  const [table, catalog] = await Promise.all([
    getCachedRoutingTable(router),
    // The index includes exact variant IDs even for models with no non-training providers.
    // This prefilter is best-effort; the gateway still checks a pick outside the cached table.
    allowList ? getModelNonTrainingProviderSlugsIndex().catch(() => undefined) : undefined,
  ]);
  const candidates = new Set(candidateModelIdsFromTable(table));
  if (usesOrganizationBaseline) {
    // The worker may have a newer table. Evaluate inherited denials and pinned catalog
    // exclusions through the same policy so selected grants and exemptions still win.
    const limit = allowList ? candidates.size + MAX_OFF_TABLE_PIN_HINTS : Infinity;
    for (const ids of [policy.organizationModelDenyList, catalog?.keys() ?? []]) {
      for (const id of ids) {
        if (candidates.size >= limit) break;
        const trimmedId = id.trim();
        const baseId = normalizeModelId(id);
        if (
          trimmedId &&
          !allowList?.has(baseId) &&
          !isVirtualAutoModelId(id) &&
          !isByokPrivateModelId(trimmedId.toLowerCase())
        ) {
          candidates.add(id);
          // Worker exclusions match exact IDs. Its table may name the base even when the
          // gateway snapshot only lists a variant.
          if (allowList && candidates.size < limit && baseId !== id && baseId.trim())
            candidates.add(baseId);
        }
      }
    }
  }
  return deniedAutoRoutingCandidates(policy, [...candidates], memo);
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
  memo?: PolicyEvaluationMemo
): Promise<string[]> {
  if (!policyNeedsCandidateEvaluation(policy)) return [];

  const uniqueCandidates = [...new Set(candidateIds.filter(id => !isVirtualAutoModelId(id)))];
  const effectiveMemo =
    memo ?? createPolicyEvaluationMemo(policy, createBatchedProviderLookup(uniqueCandidates));
  const allowed = new Set<string>();
  const directByokCandidates: string[] = [];
  const allowedForInferenceProviderUserByok: string[] = [];
  const organizationId = policy.customLlmGrantee.organizationId;
  let isNonTrialEnterprise: Promise<boolean> | undefined;
  const kiloRoutesExhausted = kiloRoutesExhaustedFor(
    () => (isNonTrialEnterprise ??= isNonTrialEnterpriseOrganization(organizationId, readDb))
  );
  const keyServing = organizationKeyServing(policy, organizationId);
  await Promise.all(
    uniqueCandidates.map(async modelId => {
      const decision = await effectiveMemo.getDecision(modelId);
      if (
        decision.allowed &&
        (!(await kiloRoutesExhausted(modelId, decision.eligibleProviderRoutes)) ||
          (await keyServing(modelId, decision)))
      ) {
        allowed.add(modelId);
        return;
      }
      // A key cannot override a baseline model block. A selected grant can still admit a
      // catalog-mode key's provider even when it admits none of the snapshot's providers.
      if (
        policy.memberGrant.mode === 'organization_baseline' &&
        decision.denialSource === 'organization_model'
      ) {
        return;
      }
      directByokCandidates.push(modelId);
      if (!decision.allowed && allowsInferenceProviderUserByok(decision)) {
        allowedForInferenceProviderUserByok.push(modelId);
      }
    })
  );
  if (directByokCandidates.length > 0) {
    const directByokCatalogModelIds = await effectiveMemo.getDirectByokCatalogModelIds();
    for (const modelId of directByokCandidates) {
      if (directByokCatalogModelIds.has(modelId)) allowed.add(modelId);
    }
  }
  for (const modelId of await modelsServedByOrganizationInferenceProviderUserByok(
    policy.customLlmGrantee.organizationId,
    allowedForInferenceProviderUserByok
  )) {
    allowed.add(modelId);
  }
  // The worker matches exact ids (including variants), while policy normalizes model access.
  return uniqueCandidates.filter(modelId => !allowed.has(modelId));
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
 * `zdr: true` enforces prompt retention because the snapshot's `zdr` is the worst case across
 * routes). Direct BYOK strips `provider` flags before sending upstream, so direct BYOK
 * keys never rescue a privacy-denied candidate; only Vercel/gateway BYOK keys that preserve
 * `provider` privacy flags can rescue a candidate when managed Kilo routes are filtered or exhausted.
 */
async function dataCollectionRequiredCandidates(
  candidateIds: ReadonlyArray<string>,
  nonTrainingIndex: ModelNonTrainingProviderSlugsIndex,
  options: PrivacyCandidateOptions
): Promise<string[]> {
  const { zdr = false, policy = null, requestProvider, apiKind } = options;
  const memo =
    options.memo ??
    (policy ? createPolicyEvaluationMemo(policy, createBatchedProviderLookup(candidateIds)) : null);
  const privacy = zdr ? { zdr } : { data_collection: 'deny' as const };
  const preferences = autoProviderPreferences(requestProvider);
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
        requestIgnoredProviders: preferences.ignoredVercel,
      })
    : null;
  const managedByokKeyServing = policy
    ? organizationKeyServing(policy, policy.customLlmGrantee.organizationId, {
        apiKind,
        allowDirectByok: false,
        requestIgnoredProviders: preferences.ignoredVercel,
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
        provider => (!policyOnly || policyOnly.has(provider)) && !preferences.ignores(provider)
      );
      const surviving = policyCompliantNotIgnored.filter(preferences.allows);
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

// Only built-in previews can be personal here. The CLI policy endpoint remains organization-only.
export type GatewayDeniedModelsRequest = Omit<AutoRoutingDeniedModelsRequest, 'organizationId'> & {
  organizationBot?: boolean;
} & (
    | { organizationId: string; apiKind?: never }
    | { organizationId: string | null; apiKind: GatewayChatApiKind }
  );

export async function mayNameCatalogModeKeyModel(model: string): Promise<boolean> {
  if (isByokPrivateModelId(model.toLowerCase())) return true;
  const directByok = await getDirectByokModel(model.toLowerCase());
  return directByok !== null && supportsCatalogMode(directByok.provider);
}

export async function resolveCatalogModeCandidateIds(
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

export async function autoRoutingPolicyForCaller(request: GatewayDeniedModelsRequest) {
  if (!request.organizationId) return null;
  // An organization bot key is not a member: organization-level policy only.
  return request.organizationBot
    ? resolveOrganizationDefaultModelPolicy({
        organizationId: request.organizationId,
        fromDb: readDb,
      })
    : resolveOrganizationMemberModelPolicy({
        organizationId: request.organizationId,
        kiloUserId: request.userId,
        fromDb: readDb,
      });
}

export async function deniedAutoRoutingModelIdsForMember(
  request: GatewayDeniedModelsRequest,
  callerPolicy?: EffectiveOrganizationModelPolicy | null
): Promise<string[]> {
  const policy =
    callerPolicy === undefined ? await autoRoutingPolicyForCaller(request) : callerPolicy;
  const candidateIds = [...new Set(request.modelIds.filter(id => !isVirtualAutoModelId(id)))];
  const owner = byokOwner(request.userId, request.organizationId);
  let storedKeys: Promise<StoredByokKeys> | undefined;
  const loadStoredByokKeys = () => (storedKeys ??= getStoredByokKeys(readDb, owner));
  const servedIds = await resolveCatalogModeCandidateIds(candidateIds, loadStoredByokKeys);
  const uniqueServedIds = [...new Set(servedIds)];
  const providerLookup = createBatchedProviderLookup(uniqueServedIds);
  const memo = policy ? createPolicyEvaluationMemo(policy, providerLookup) : undefined;
  const [deniedByPolicy, deniedByPrivacy, deniedByGatewaySettings, configuredUnavailable] =
    await Promise.all([
      policy ? deniedAutoRoutingCandidates(policy, uniqueServedIds, memo) : [],
      isDataCollectionExplicitlyDisallowed(
        getEffectiveProviderPrivacy(undefined, policy?.dataCollection)
      )
        ? dataCollectionRequiredAutoRoutingCandidates(uniqueServedIds, {
            policy,
            apiKind: request.apiKind,
            memo,
          })
        : [],
      routeDeniedCandidatesForMember(
        request,
        policy,
        uniqueServedIds,
        loadStoredByokKeys,
        memo,
        providerLookup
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
  return candidateIds.filter((_, index) => deniedServed.has(servedIds[index]));
}

async function routeDeniedCandidatesForMember(
  request: GatewayDeniedModelsRequest,
  policy: EffectiveOrganizationModelPolicy | null,
  candidateIds: ReadonlyArray<string>,
  loadStoredByokKeys: () => Promise<StoredByokKeys>,
  memo?: PolicyEvaluationMemo,
  providerLookup?: ProviderLookup
): Promise<string[]> {
  const { organizationId, userId, apiKind } = request;
  const effectivePrivacy = getEffectiveProviderPrivacy(undefined, policy?.dataCollection);
  const botId = request.organizationBot ? ORGANIZATION_BOT_ID : undefined;
  // Saved custom pools (CLI) keep their existing policy and region checks only.
  const byokOnlyDenials = async () =>
    apiKind
      ? await byokOnlyIneligibleCandidates(
          {
            apiKind,
            policy,
            requestProvider: undefined,
            effectivePrivacy,
            ...(memo && { getModelDecision: memo.getDecision }),
            ...(providerLookup && { providerLookup }),
            caller: { userId, organizationId: organizationId ?? undefined, botId },
            loadStoredByokKeys,
          },
          async () => candidateIds
        )
      : [];
  if (!organizationId) return byokOnlyDenials();
  const [organization] = await readDb
    .select({ id: organizations.id, plan: organizations.plan, settings: organizations.settings })
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
    .limit(1);
  if (!organization) return byokOnlyDenials();
  const { openRouterDisabled, dataRegion } = getOrganizationGatewaySettings(organization);
  // With OpenRouter off, the check below already applies the BYOK-only rules.
  if (!openRouterDisabled) return byokOnlyDenials();
  let isNonTrialEnterprise: Promise<boolean> | undefined;
  return gatewaySettingsIneligibleCandidates(
    {
      region: dataRegion,
      // A CLI decision names its candidates before the request, so its API is not known yet.
      apiKind: apiKind ?? null,
      policy,
      settings: organization.settings,
      requestProvider: undefined,
      effectivePrivacy,
      ...(memo && { getModelDecision: memo.getDecision }),
      ...(providerLookup && { providerLookup }),
      isNonTrialEnterprise: () =>
        (isNonTrialEnterprise ??=
          organization.plan === 'enterprise'
            ? isNonTrialEnterpriseOrganization(organizationId, readDb)
            : Promise.resolve(false)),
      caller: { userId, organizationId, ...(botId && { botId }) },
      loadStoredByokKeys,
    },
    // An alias runs as its pin or stored target, which are candidates of their own.
    candidateIds.filter(id => !isLatestAliasId(id))
  );
}
