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
  getStoredByokKeys,
  type StoredByokKeys,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { isLatestAliasId } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { isNonTrialEnterpriseOrganization } from '@kilocode/web-shared/lib/organizations/non-trial-enterprise';
import { gatewaySettingsIneligibleCandidates } from '@kilocode/web-shared/lib/ai-gateway/gateway-settings-candidates';
import { getRuntimeOrganizationFeatures } from '@kilocode/web-shared/lib/ai-gateway/organization-features';
import { getOrganizationGatewaySettings } from '@kilocode/web-shared/lib/ai-gateway/providers/organization-gateway-settings';
import { isDeniedByProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { getEffectiveProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import { getDataCollectionRequiredModelIds } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { isDataCollectionExplicitlyDisallowed } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  getIgnoredProviders,
  remainingOnlyProviders,
} from '@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic';
import { withoutVirtualProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';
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

export async function collectDeniedAutoRoutingModelIds(
  policy: EffectiveOrganizationModelPolicy,
  router: AutoRouter
): Promise<string[]> {
  if (!policyNeedsCandidateEvaluation(policy)) return [];
  return deniedAutoRoutingCandidates(
    policy,
    candidateModelIdsFromTable(await getCachedRoutingTable(router))
  );
}

/**
 * Whether the providers the policy lets serve a model are all providers Kilo does not route that
 * model to on its own accounts (see `getIgnoredProviders`), so only one of the caller's keys can
 * serve it. Whether the organization is a non-trial enterprise is read only when that decides it.
 */
function kiloRoutesExhaustedFor(organizationId: string) {
  let isNonTrialEnterprise: Promise<boolean> | undefined;
  return async (modelId: string, decision: EffectiveModelDecision): Promise<boolean> => {
    if (!decision.eligibleProviderRoutes) return false;
    const only = withoutVirtualProvider([...decision.eligibleProviderRoutes]);
    const exhaustedBy = (nonTrialEnterprise: boolean) =>
      remainingOnlyProviders(only, getIgnoredProviders(modelId, nonTrialEnterprise))?.length === 0;
    // A non-trial enterprise has the fewest ignored providers.
    if (exhaustedBy(true)) return true;
    if (!exhaustedBy(false)) return false;
    isNonTrialEnterprise ??= isNonTrialEnterpriseOrganization(organizationId, readDb);
    return !(await isNonTrialEnterprise);
  };
}

/**
 * Whether one of the organization's keys serves an allowed model under the policy's provider
 * routes, as `getProvider` would route it. The keys are read once, and only when asked. Without the
 * request's API, a key that serves the model over any API counts.
 */
function organizationKeyServing(policy: EffectiveOrganizationModelPolicy, organizationId: string) {
  let storedKeys: Promise<StoredByokKeys> | undefined;
  return async (modelId: string, decision: EffectiveModelDecision): Promise<boolean> => {
    const eligibleProviderRoutes = decision.eligibleProviderRoutes;
    const plan = await planRoutes({
      requestedModel: modelId,
      apiKind: 'chat_completions',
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
      requestIgnoredProviders: new Set(),
    });
    return plan.some(
      step =>
        isKeyPlanStep(step) &&
        (step.decision === 'serves' || step.decision === 'unsupported-api-kind')
    );
  };
}

export async function deniedAutoRoutingCandidates(
  policy: EffectiveOrganizationModelPolicy,
  candidateIds: ReadonlyArray<string>
): Promise<string[]> {
  // A policy that needs no evaluation has an unrestricted member grant, and the organization
  // deny list applies to baseline grants only, so it denies nothing.
  if (!policyNeedsCandidateEvaluation(policy)) return [];

  const uniqueCandidates = [...new Set(candidateIds.filter(id => !isVirtualAutoModelId(id)))];
  const allowed = new Set<string>();
  const denied: string[] = [];
  const allowedForInferenceProviderUserByok: string[] = [];
  const organizationId = policy.customLlmGrantee.organizationId;
  const kiloRoutesExhausted = kiloRoutesExhaustedFor(organizationId);
  const keyServing = organizationKeyServing(policy, organizationId);
  await Promise.all(
    uniqueCandidates.map(async modelId => {
      const decision = await getEffectiveModelDecision(policy, modelId);
      if (decision.allowed) {
        if (
          !(await kiloRoutesExhausted(modelId, decision)) ||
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
    denied.length > 0
      ? await getAllowedDirectByokCatalogModelIds(policy.customLlmGrantee.organizationId, policy)
      : new Set<string>();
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

/** `zdr` also denies every custom LLM; see `isDeniedByProviderPrivacy`. */
async function dataCollectionRequiredCandidates(
  candidateIds: ReadonlyArray<string>,
  dataCollectionRequiredModelIds: ReadonlySet<string>,
  zdr: boolean
): Promise<string[]> {
  const privacy = zdr ? { zdr } : { data_collection: 'deny' as const };
  const requiresDataCollection = await Promise.all(
    candidateIds.map(
      async modelId =>
        dataCollectionRequiredModelIds.has(modelId) ||
        (await isDeniedByProviderPrivacy(modelId, privacy))
    )
  );
  return candidateIds.filter((_modelId, index) => requiresDataCollection[index]);
}

export async function dataCollectionRequiredAutoRoutingCandidates(
  candidateIds: ReadonlyArray<string>,
  { zdr = false }: { zdr?: boolean } = {}
): Promise<string[]> {
  return await dataCollectionRequiredCandidates(
    candidateIds,
    await getDataCollectionRequiredModelIds(),
    zdr
  );
}

export async function collectDataCollectionRequiredAutoRoutingModelIds(
  router: AutoRouter,
  { zdr = false }: { zdr?: boolean } = {}
): Promise<string[]> {
  const [table, dataCollectionRequiredModelIds] = await Promise.all([
    getCachedRoutingTable(router),
    getDataCollectionRequiredModelIds(),
  ]);
  return dataCollectionRequiredCandidates(
    candidateModelIdsFromTable(table),
    dataCollectionRequiredModelIds,
    zdr
  );
}

// The gateway evaluation for named candidates, served to the auto-routing worker's CLI path.
// A CLI request carries no provider privacy of its own, so only the organization's
// data-collection setting can deny data-collection-required models.
/** The wire request plus a local-only flag for the Gateway's organization bot principal. */
export type GatewayDeniedModelsRequest = AutoRoutingDeniedModelsRequest & {
  organizationBot?: boolean;
};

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
  const [deniedByPolicy, deniedByPrivacy, deniedByGatewaySettings] = await Promise.all([
    deniedAutoRoutingCandidates(policy, candidateIds),
    isDataCollectionExplicitlyDisallowed(
      getEffectiveProviderPrivacy(undefined, policy.dataCollection)
    )
      ? dataCollectionRequiredAutoRoutingCandidates(candidateIds)
      : [],
    gatewaySettingsDeniedCandidatesForMember(request, policy, candidateIds),
  ]);
  return [...new Set([...deniedByPolicy, ...deniedByPrivacy, ...deniedByGatewaySettings])];
}

async function gatewaySettingsDeniedCandidatesForMember(
  request: AutoRoutingDeniedModelsRequest,
  policy: EffectiveOrganizationModelPolicy,
  candidateIds: ReadonlyArray<string>
): Promise<string[]> {
  const [organization] = await readDb
    .select({ plan: organizations.plan, settings: organizations.settings })
    .from(organizations)
    .where(and(eq(organizations.id, request.organizationId), isNull(organizations.deleted_at)))
    .limit(1);
  if (!organization) return [];
  const { openRouterDisabled, dataRegion } = getOrganizationGatewaySettings(
    await getRuntimeOrganizationFeatures(),
    { id: request.organizationId, plan: organization.plan, settings: organization.settings }
  );
  // An inference region always turns OpenRouter off.
  if (!openRouterDisabled) return [];
  const owner = byokOwner(request.userId, request.organizationId);
  let storedKeys: Promise<StoredByokKeys> | undefined;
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
      caller: { userId: request.userId, organizationId: request.organizationId },
      loadStoredByokKeys: () => (storedKeys ??= getStoredByokKeys(readDb, owner)),
    },
    // An alias runs as its pin or stored target, which are candidates of their own.
    candidateIds.filter(id => !isLatestAliasId(id))
  );
}
