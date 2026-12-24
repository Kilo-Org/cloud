import type {
  AllowedClassifiers,
  AutoRoutingDeniedModelsRequest,
  AutoRoutingDeniedModelsResponse,
  ClassifierProvider,
} from '@kilocode/auto-routing-contracts';
import { organizations } from '@kilocode/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import {
  autoRoutingPolicyForCaller,
  deniedAutoRoutingModelIdsForMember,
  policyNeedsCandidateEvaluation,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-denied-models';
import { isDeniedByProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { createBatchedProviderLookup } from '@kilocode/web-shared/lib/ai-gateway/model-provider-access';
import {
  getOpenRouterSystemOneModelIdsFromDatabase,
  resolveOpenRouterModelAlias,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { isLatestAliasId } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { isDataCollectionExplicitlyDisallowed } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { withoutVirtualProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';
import { getOrganizationGatewaySettings } from '@kilocode/web-shared/lib/ai-gateway/providers/organization-gateway-settings';
import { getModelIdToProviderSlugsIndex } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { readCachedWithSource } from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  getEffectiveModelDecision,
  type EffectiveModelDecision,
  type EffectiveOrganizationModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';

const UNRESTRICTED: EffectiveModelDecision = { allowed: true };

type ClassifierPolicyInput = {
  policy: EffectiveOrganizationModelPolicy | null;
  /** The data policy the classifier request will carry. */
  privacy: ClassifierProvider | undefined;
  openRouterDisabled: boolean;
};

/**
 * The classifiers the caller's policies permit, or undefined when they restrict none. Only
 * the auto-routing Worker knows which classifier it is configured to use, so this answers for every
 * System One model instead of adding a lookup between the two on each request. A failed evaluation
 * permits none, so the request still gets a model without classification.
 */
export async function getAllowedClassifiers(
  input: ClassifierPolicyInput
): Promise<AllowedClassifiers | undefined> {
  try {
    return (await evaluateClassifiers(input)).allowed;
  } catch (error) {
    warnExceptInTest('Auto routing classifier policy unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

export type ClassifierEvaluation = {
  allowed: AllowedClassifiers | undefined;
  /**
   * Whether a classifier missing from `allowed` was refused by the policies. False when the catalog
   * was unavailable or an alias has no known target, which leave classifiers out as well.
   */
  conclusive: boolean;
};

/** `getAllowedClassifiers` for callers that must tell a policy refusal from a failed evaluation. */
export async function evaluateClassifiers({
  policy,
  privacy,
  openRouterDisabled,
}: ClassifierPolicyInput): Promise<ClassifierEvaluation> {
  // Every classifier runs on Kilo's OpenRouter account, which cannot pin a region either.
  if (openRouterDisabled) return { allowed: {}, conclusive: true };
  const modelPolicy = policy && policyNeedsCandidateEvaluation(policy) ? policy : null;
  if (!modelPolicy && !isDataCollectionExplicitlyDisallowed(privacy)) {
    return { allowed: undefined, conclusive: true };
  }
  const [catalog, providerIndex] = await Promise.all([
    readCachedWithSource(getOpenRouterSystemOneModelIdsFromDatabase),
    getModelIdToProviderSlugsIndex(),
  ]);
  const modelIds = [...catalog.value];
  const targets = await Promise.all(modelIds.map(resolveOpenRouterModelAlias));
  const providerLookup = createBatchedProviderLookup(modelIds);
  const allowed: AllowedClassifiers = {};
  await Promise.all(
    modelIds.map(async (modelId, index) => {
      const model = targets[index];
      if (isLatestAliasId(model)) return;
      if (await isDeniedByProviderPrivacy(model, privacy)) return;
      // Model access applies to the configured id, so an alias has its own setting.
      const decision = modelPolicy
        ? await getEffectiveModelDecision(modelPolicy, modelId, providerLookup)
        : UNRESTRICTED;
      if (!decision.allowed) return;
      if (!decision.eligibleProviderRoutes) {
        allowed[modelId] = { model };
        return;
      }
      const only = withoutVirtualProvider([...decision.eligibleProviderRoutes]);
      if (only.length > 0) allowed[modelId] = { model, only };
    })
  );
  const conclusive =
    !catalog.coldDefault &&
    modelIds.length > 0 &&
    providerIndex.size > 0 &&
    !targets.some(isLatestAliasId);
  return { allowed, conclusive };
}

/** Reads the organization's settings beside the policy that applies to the caller. */
async function loadClassifierPolicyInput(
  request: AutoRoutingDeniedModelsRequest & { organizationBot?: boolean }
) {
  const [policy, [organization]] = await Promise.all([
    autoRoutingPolicyForCaller(request),
    readDb
      .select({ id: organizations.id, plan: organizations.plan, settings: organizations.settings })
      .from(organizations)
      .where(and(eq(organizations.id, request.organizationId), isNull(organizations.deleted_at)))
      .limit(1),
  ]);
  const { openRouterDisabled, dataRegion } = getOrganizationGatewaySettings({
    id: organization?.id,
    plan: organization?.plan,
    settings: organization?.settings,
  });
  const privacy: ClassifierProvider | undefined = policy?.dataCollection
    ? { data_collection: policy.dataCollection }
    : undefined;
  return { policy, privacy, openRouterDisabled, dataRegion };
}

/** The policy the auto-routing Worker applies to custom router requests it receives directly. */
export async function autoRoutingPolicyForMember(
  request: AutoRoutingDeniedModelsRequest
): Promise<AutoRoutingDeniedModelsResponse> {
  const { policy, privacy, openRouterDisabled } = await loadClassifierPolicyInput(request);
  const [deniedModelIds, allowedClassifiers] = await Promise.all([
    deniedAutoRoutingModelIdsForMember(request, policy),
    getAllowedClassifiers({ policy, privacy, openRouterDisabled }),
  ]);
  return {
    deniedModelIds,
    allowedClassifiers: allowedClassifiers ?? null,
    ...(privacy && { classifierProvider: privacy }),
  };
}

export type ClassifierBlock =
  | { reason: 'inference_region' }
  | { reason: 'openrouter_disabled' }
  | { reason: 'model_access'; model: string };

/**
 * Why the organization's default access keeps Auto from classifying, or null when it does not.
 * Group policies can widen this for their own members.
 */
export async function getOrganizationClassifierBlock(
  organizationId: string,
  classifierModel: string
): Promise<ClassifierBlock | null> {
  const { dataRegion, ...input } = await loadClassifierPolicyInput({
    organizationId,
    organizationBot: true,
    userId: organizationId,
    modelIds: [],
  });
  if (dataRegion) return { reason: 'inference_region' };
  if (input.openRouterDisabled) return { reason: 'openrouter_disabled' };
  const { allowed, conclusive } = await evaluateClassifiers(input);
  if (!allowed || Object.hasOwn(allowed, classifierModel)) return null;
  if (!conclusive) throw new Error('Classifier catalog unavailable');
  return { reason: 'model_access', model: classifierModel };
}
