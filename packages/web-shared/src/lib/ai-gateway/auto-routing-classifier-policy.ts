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
    return await evaluateClassifiers(input);
  } catch (error) {
    warnExceptInTest('Auto routing classifier policy unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

async function evaluateClassifiers({
  policy,
  privacy,
  openRouterDisabled,
}: ClassifierPolicyInput): Promise<AllowedClassifiers | undefined> {
  // Every classifier runs on Kilo's OpenRouter account, which cannot pin a region either.
  if (openRouterDisabled) return {};
  const modelPolicy = policy && policyNeedsCandidateEvaluation(policy) ? policy : null;
  if (!modelPolicy && !isDataCollectionExplicitlyDisallowed(privacy)) return undefined;
  const modelIds = [...(await getOpenRouterSystemOneModelIdsFromDatabase())];
  const targets = await Promise.all(modelIds.map(resolveOpenRouterModelAlias));
  const providerLookup = createBatchedProviderLookup([...new Set(targets)]);
  const allowed: AllowedClassifiers = {};
  await Promise.all(
    modelIds.map(async (modelId, index) => {
      const model = targets[index];
      if (isLatestAliasId(model)) return;
      if (await isDeniedByProviderPrivacy(model, privacy)) return;
      const decision = modelPolicy
        ? await getEffectiveModelDecision(modelPolicy, model, providerLookup)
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
  return allowed;
}

/** The policy the auto-routing Worker applies to custom router requests it receives directly. */
export async function autoRoutingPolicyForMember(
  request: AutoRoutingDeniedModelsRequest
): Promise<AutoRoutingDeniedModelsResponse> {
  const [policy, [organization]] = await Promise.all([
    autoRoutingPolicyForCaller(request),
    readDb
      .select({ id: organizations.id, plan: organizations.plan, settings: organizations.settings })
      .from(organizations)
      .where(and(eq(organizations.id, request.organizationId), isNull(organizations.deleted_at)))
      .limit(1),
  ]);
  const { openRouterDisabled } = getOrganizationGatewaySettings({
    id: organization?.id,
    plan: organization?.plan,
    settings: organization?.settings,
  });
  const classifierProvider = policy?.dataCollection
    ? { data_collection: policy.dataCollection }
    : undefined;
  const [deniedModelIds, allowedClassifiers] = await Promise.all([
    deniedAutoRoutingModelIdsForMember(request, policy),
    getAllowedClassifiers({ policy, privacy: classifierProvider, openRouterDisabled }),
  ]);
  return {
    deniedModelIds,
    allowedClassifiers: allowedClassifiers ?? null,
    ...(classifierProvider && { classifierProvider }),
  };
}
