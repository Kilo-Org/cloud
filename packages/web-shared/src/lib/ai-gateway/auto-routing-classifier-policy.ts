import {
  selectRegionalClassifier,
  type AllowedClassifiers,
  type AutoRoutingClassifierModelResponse,
  type AutoRoutingDeniedModelsRequest,
  type AutoRoutingDeniedModelsResponse,
  type ClassifierPolicy,
  type ClassifierProvider,
  type RegionalClassifiers,
} from '@kilocode/auto-routing-contracts';
import { organizations } from '@kilocode/db/schema';
import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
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
import { getRegionalSystemOneRoute } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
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
  dataRegion: OrganizationDataRegion | null;
};

/**
 * The classifiers the caller's policies permit, empty when they restrict none. Only
 * the auto-routing Worker knows which classifier it is configured to use, so this answers for every
 * System One model instead of adding a lookup between the two on each request. A failed evaluation
 * permits none, so the request still gets a model without classification.
 */
export async function getPermittedClassifiers(
  input: ClassifierPolicyInput
): Promise<Pick<ClassifierPolicy, 'allowedClassifiers' | 'regionalClassifiers'>> {
  try {
    const { allowed, regional } = await evaluateClassifiers(input);
    return {
      ...(allowed && { allowedClassifiers: allowed }),
      ...(regional && { regionalClassifiers: regional }),
    };
  } catch (error) {
    warnExceptInTest('Auto routing classifier policy unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { allowedClassifiers: {} };
  }
}

export type ClassifierEvaluation = {
  allowed: AllowedClassifiers | undefined;
  /** Set when the organization has an inference region that serves a permitted classifier. */
  regional?: RegionalClassifiers;
  /**
   * Whether a classifier missing from both was refused by the policies. False when the catalog
   * was unavailable or an alias has no known target, which leave classifiers out as well.
   */
  conclusive: boolean;
};

/** `getPermittedClassifiers` for callers that must tell a policy refusal from a failed evaluation. */
export async function evaluateClassifiers({
  policy,
  privacy,
  openRouterDisabled,
  dataRegion,
}: ClassifierPolicyInput): Promise<ClassifierEvaluation> {
  const modelPolicy = policy && policyNeedsCandidateEvaluation(policy) ? policy : null;
  if (dataRegion) return evaluateRegionalClassifiers(modelPolicy, privacy, dataRegion);
  // Without a region, every classifier runs on Kilo's OpenRouter account.
  if (openRouterDisabled) return { allowed: {}, conclusive: true };
  if (!modelPolicy && !isDataCollectionExplicitlyDisallowed(privacy)) {
    return { allowed: undefined, conclusive: true };
  }
  return evaluateSystemOneModels(modelPolicy, privacy);
}

/**
 * `allowed` stays empty so that a worker without regional support classifies nothing, instead of
 * sending the prompt to OpenRouter, which cannot pin a region.
 */
async function evaluateRegionalClassifiers(
  modelPolicy: EffectiveOrganizationModelPolicy | null,
  privacy: ClassifierProvider | undefined,
  region: OrganizationDataRegion
): Promise<ClassifierEvaluation> {
  const permitted = await evaluateSystemOneModels(modelPolicy, privacy);
  const models: RegionalClassifiers['models'] = {};
  let { conclusive } = permitted;
  await Promise.all(
    Object.entries(permitted.allowed).map(async ([modelId, { model, only }]) => {
      const route = await getRegionalSystemOneRoute(model, { ...privacy, only }, region);
      if (route.coldDefault) conclusive = false;
      else if (route.providers.length > 0) {
        models[modelId] = { model: route.vercelModelId, only: route.providers };
      }
    })
  );
  return {
    allowed: {},
    ...(Object.keys(models).length > 0 && { regional: { region, models } }),
    conclusive,
  };
}

/** The System One models the policies permit, each with the providers that may serve it. */
async function evaluateSystemOneModels(
  modelPolicy: EffectiveOrganizationModelPolicy | null,
  privacy: ClassifierProvider | undefined
): Promise<{ allowed: AllowedClassifiers; conclusive: boolean }> {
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
  const input = await loadClassifierPolicyInput(request);
  const { policy, privacy } = input;
  const [deniedModelIds, { allowedClassifiers, regionalClassifiers }] = await Promise.all([
    deniedAutoRoutingModelIdsForMember(request, policy),
    getPermittedClassifiers(input),
  ]);
  return {
    deniedModelIds,
    allowedClassifiers: allowedClassifiers ?? null,
    ...(regionalClassifiers && { regionalClassifiers }),
    ...(privacy && { classifierProvider: privacy }),
  };
}

export type ClassifierBlock =
  | { reason: 'inference_region' }
  | { reason: 'openrouter_disabled' }
  | { reason: 'classifier_unavailable'; model: string }
  | { reason: 'model_access'; model: string };

/**
 * Why the organization's default access keeps Auto from classifying, or null when it does not.
 * Group policies can widen this for their own members.
 */
export async function getOrganizationClassifierBlock(
  organizationId: string,
  classifier: Pick<AutoRoutingClassifierModelResponse, 'model' | 'regional'>
): Promise<ClassifierBlock | null> {
  const input = await loadClassifierPolicyInput({
    organizationId,
    organizationBot: true,
    userId: organizationId,
    modelIds: [],
  });
  if (input.dataRegion) return regionalClassifierBlock(input, classifier);
  if (input.openRouterDisabled) return { reason: 'openrouter_disabled' };
  const { allowed, conclusive } = await evaluateClassifiers(input);
  if (!allowed || Object.hasOwn(allowed, classifier.model)) return null;
  if (!conclusive) throw new Error('Classifier catalog unavailable');
  // The policies only cover listed models, so one that OpenRouter dropped is missing as well.
  const listed = await getOpenRouterSystemOneModelIdsFromDatabase();
  return {
    reason: listed.has(classifier.model) ? 'model_access' : 'classifier_unavailable',
    model: classifier.model,
  };
}

async function regionalClassifierBlock(
  input: ClassifierPolicyInput,
  { model, regional }: Pick<AutoRoutingClassifierModelResponse, 'model' | 'regional'>
): Promise<ClassifierBlock | null> {
  // An older worker, or one without its Vercel key, classifies nothing in a region.
  if (!regional || regional.keyConfigured === false) return { reason: 'inference_region' };
  if (regional.keyConfigured === null)
    throw new Error('Regional classifier key status unavailable');
  const select = (evaluation: ClassifierEvaluation) =>
    evaluation.regional && selectRegionalClassifier(evaluation.regional, model, regional.model);
  const evaluation = await evaluateClassifiers(input);
  if (select(evaluation)) return null;
  if (!evaluation.conclusive) throw new Error('Classifier catalog unavailable');
  const unrestricted = await evaluateClassifiers({ ...input, policy: null, privacy: undefined });
  const servedInRegion = select(unrestricted);
  if (servedInRegion) {
    return { reason: 'model_access', model: servedInRegion };
  }
  if (!unrestricted.conclusive) throw new Error('Classifier catalog unavailable');
  return { reason: 'inference_region' };
}
