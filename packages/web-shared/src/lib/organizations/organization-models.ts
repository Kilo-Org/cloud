import type {
  OpenRouterCatalogModel,
  OpenRouterModelsResponse,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import {
  buildAutoModelCatalogEntry,
  getEnhancedOpenRouterModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import {
  allowsInferenceProviderUserByok,
  getEffectiveModelDecision,
  evaluateEffectiveModelAccessPolicy,
  type EffectiveModelDecision,
  type EffectiveOrganizationModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import type { UserByokProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { listAvailableCustomLlms } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/listAvailableCustomLlms';
import { getDirectByokModels } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { getAllowedDirectByokCatalogServing } from '@kilocode/web-shared/lib/ai-gateway/byok/organization-inference-provider-user-byok';
import { ORG_AUTO_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { isOrganizationAutoEnabled } from '@kilocode/web-shared/lib/organizations/organization-auto-model';
import {
  addDirectByokCatalogAvailability,
  addUserByokAvailability,
  type DirectByokCatalogServing,
  getEnabledByokProviders,
  hasInferenceProviderUserByokForModel,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { appendLocalFakeDeterministicCatalogModels } from '@kilocode/web-shared/lib/ai-gateway/local-fake-llm';
import { tagOpenAiChatGptByokModels } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import { tagClaudeBillingByokModels } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models';
import {
  openAiChatGptSharedServicesOwner,
  type OpenAiChatGptOwner,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import type { OrganizationModelAudience } from '@kilocode/app-shared/organizations';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import type { Organization } from '@kilocode/db/schema';
import { kiloRoutesExhaustedFor } from '@kilocode/web-shared/lib/ai-gateway/kilo-routes-exhausted';
import { kiloRouteIneligibleCandidates } from '@kilocode/web-shared/lib/ai-gateway/gateway-settings-candidates';
import {
  getRuntimeOrganizationFeatures,
  isOrganizationFeatureEnabled,
  organizationFeaturesRefreshFailed,
  organizationFeaturesServedColdDefault,
  OrganizationFeaturesUnavailableError,
} from '@kilocode/web-shared/lib/ai-gateway/organization-features';
import { getOrganizationGatewaySettings } from '@kilocode/web-shared/lib/ai-gateway/providers/organization-gateway-settings';
import { getEffectiveProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import { getVercelLanguageModelIdsFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { isNonTrialEnterpriseOrganization } from '@kilocode/web-shared/lib/organizations/non-trial-enterprise';
import {
  getEnkryptBenchmarks,
  publishEnkryptModels,
} from '@kilocode/web-shared/lib/model-stats/enkrypt';
import {
  getOrganizationGroupPolicyContext,
  type OrganizationPolicySubject,
} from '@kilocode/web-shared/lib/organizations/organization-group-policy-context.server';

/**
 * The ChatGPT connection whose models the list marks BYOK-available. A
 * shared-services run is served only from the organization's shared-services
 * connection, never from a member's own, so a member's connection marks models
 * only in that member's own list.
 */
function chatGptByokOwner(
  organizationId: string,
  subject: OrganizationPolicySubject,
  audience: OrganizationModelAudience,
  organizationBot = false
): OpenAiChatGptOwner | null {
  // A bot key has no ChatGPT plan of its own and must never borrow a member's: only the
  // organization's shared-services connection may mark models for it.
  if (organizationBot) return openAiChatGptSharedServicesOwner(organizationId);
  if (audience === 'shared_services') return openAiChatGptSharedServicesOwner(organizationId);
  if (subject.type === 'member') return { kiloUserId: subject.kiloUserId, organizationId };
  return null;
}

export async function getAvailableModelsForOrganization(
  organizationId: string,
  subject: OrganizationPolicySubject,
  audience: OrganizationModelAudience = 'member',
  {
    fromDb = db,
    countryCode,
    organizationBot = false,
    scopeProvidersToMember = false,
  }: {
    fromDb?: typeof db;
    /** Scope inference_provider_ids to the member's policy for the dashboard summary. */
    scopeProvidersToMember?: boolean;
    /** An organization bot key: shared-services connections only, never a member's. */
    organizationBot?: boolean;
    /** The requester's Vercel IP country; custom LLMs denied there are left out.
     * Null lists every custom LLM, for callers that do not serve a request. */
    countryCode: string | null;
  }
): Promise<OpenRouterModelsResponse> {
  const context = await getOrganizationGroupPolicyContext({ organizationId, subject, fromDb });
  const organization = context.organization;
  const policy = evaluateEffectiveModelAccessPolicy(context);

  // `getEnabledByokProviders` and `getAllowedDirectByokCatalogServing` read the
  // replica on purpose even when the caller injects `fromDb`, so the returned catalog mixes
  // connections: in the web app, where `fromDb` is the primary, a key that was just disabled
  // can keep its model listed until the replica catches up. Both values only shape this list,
  // and inference re-resolves the policy and the keys per request, so the lag cannot change
  // what a request may use. Threading `fromDb` would instead put both reads on the primary for
  // list data alone.
  const [responseData, byokKeys, directByokCatalogServing] = await Promise.all([
    getEnhancedOpenRouterModels({ countryCode, fromDb }),
    getEnabledByokProviders(readDb, { type: 'organization', id: organizationId }),
    getAllowedDirectByokCatalogServing(organizationId, policy),
  ]);
  const byokProviderIds = byokKeys.map(key => key.providerId);
  const restrictionCandidates = [...responseData.data];

  const { filteredModels, allowedProvidersByModel, keyOnlyModelIds } =
    await applyModelPolicyToCatalog(
      policy,
      restrictionCandidates,
      byokProviderIds,
      directByokCatalogServing,
      organization,
      scopeProvidersToMember
    );

  let availableModels = addDirectByokCatalogAvailability(
    await addUserByokAvailability(filteredModels, byokProviderIds, modelId =>
      allowedProvidersByModel.get(modelId)
    ),
    directByokCatalogServing
  );

  if (organization.plan === 'teams' && organization.settings.data_collection === 'deny') {
    availableModels = availableModels.filter(model => model.mayTrainOnYourPrompts !== true);
  }

  if (isOrganizationAutoEnabled(organization)) {
    availableModels.push(buildAutoModelCatalogEntry(ORG_AUTO_MODEL));
  }

  availableModels.push(...(await getDirectByokModels(byokKeys)));
  availableModels.push(
    ...(await listAvailableCustomLlms(
      organizationId,
      context.groups.map(group => group.id),
      countryCode
    ))
  );

  const chatGptOwner = chatGptByokOwner(organizationId, subject, audience, organizationBot);
  if (chatGptOwner) {
    availableModels = await tagOpenAiChatGptByokModels(chatGptOwner, availableModels);
  }
  availableModels = await tagClaudeBillingByokModels(
    { kind: 'organization', organizationId },
    availableModels
  );
  availableModels = availableModels.filter(
    model => !keyOnlyModelIds.has(model.id) || model.hasUserByokAvailable === true
  );
  availableModels = await withoutModelsGatewaySettingsRefuse(organization, policy, availableModels);

  const snapshot = await getEnkryptBenchmarks({ fromDb });
  return {
    ...responseData,
    data: publishEnkryptModels(
      appendLocalFakeDeterministicCatalogModels(availableModels),
      snapshot
    ),
  };
}

/**
 * Leaves out the models the organization's gateway settings refuse: with OpenRouter off, directly
 * or through an inference region, those no route Kilo pays for serves (through Vercel, pinned to the
 * region when set), unless the caller's own key or connection serves them, since the settings
 * exempt those (see `getGatewaySettingsRefusal`).
 */
async function withoutModelsGatewaySettingsRefuse(
  organization: Pick<Organization, 'id' | 'plan' | 'settings'>,
  policy: EffectiveOrganizationModelPolicy,
  models: OpenRouterCatalogModel[]
): Promise<OpenRouterCatalogModel[]> {
  // Skips the feature lookup for the organizations the settings could never apply to.
  if (
    organization.plan !== 'enterprise' ||
    !(organization.settings.disable_openrouter || organization.settings.data_region)
  ) {
    return models;
  }
  const features = await getRuntimeOrganizationFeatures();
  if (
    organizationFeaturesServedColdDefault() ||
    (organizationFeaturesRefreshFailed() &&
      !isOrganizationFeatureEnabled(features, 'gateway_settings', organization.id))
  ) {
    throw new OrganizationFeaturesUnavailableError();
  }
  const { openRouterDisabled, dataRegion } = getOrganizationGatewaySettings(features, organization);
  if (!openRouterDisabled) return models;
  // Without Vercel's catalog every model would look unservable; list them all rather than none.
  if ((await getVercelLanguageModelIdsFromDatabase()).size === 0) return models;
  let isNonTrialEnterprise: Promise<boolean> | undefined;
  const ineligible = new Set(
    await kiloRouteIneligibleCandidates(
      {
        region: dataRegion,
        // The list is not tied to one chat API.
        apiKind: null,
        policy,
        settings: organization.settings,
        requestProvider: undefined,
        effectivePrivacy: getEffectiveProviderPrivacy(undefined, policy.dataCollection),
        isNonTrialEnterprise: () =>
          (isNonTrialEnterprise ??= isNonTrialEnterpriseOrganization(organization.id, readDb)),
      },
      models.filter(model => model.hasUserByokAvailable !== true).map(model => model.id)
    )
  );
  return models.filter(model => !ineligible.has(model.id));
}

/**
 * A model may survive a route denial solely because a key serves it. Only add back
 * public providers whose catalog-mode keys separately passed the member's policy.
 */
function withMemberProviders(
  model: OpenRouterCatalogModel,
  decision: EffectiveModelDecision,
  directByokCatalogServing: DirectByokCatalogServing
): OpenRouterCatalogModel {
  const keys = directByokCatalogServing.get(model.id);
  if (decision.allowed && !decision.eligibleProviderRoutes && !keys) return model;

  const providers = new Set(
    decision.allowed
      ? model.inference_provider_ids?.filter(
          slug => decision.eligibleProviderRoutes?.has(slug) ?? true
        )
      : []
  );
  for (const key of keys ?? []) {
    if (key.providerSlug) providers.add(key.providerSlug);
  }
  return { ...model, inference_provider_ids: [...providers] };
}

/**
 * Applies the effective model policy to the catalog. An unrestricted grant admits
 * every catalog model and records no provider routes, so a per-model decision would
 * only discard its own result: skip the walk and keep the request independent of the
 * catalog width.
 */
async function applyModelPolicyToCatalog(
  policy: EffectiveOrganizationModelPolicy,
  candidates: readonly OpenRouterCatalogModel[],
  byokProviderIds: readonly UserByokProviderId[],
  directByokCatalogServing: DirectByokCatalogServing,
  organization: Pick<Organization, 'id' | 'plan'>,
  scopeProvidersToMember: boolean
): Promise<{
  filteredModels: OpenRouterCatalogModel[];
  allowedProvidersByModel: Map<string, ReadonlySet<string>>;
  /** Allowed models whose allowed providers are all BYOK-only, so only a key can serve them. */
  keyOnlyModelIds: Set<string>;
}> {
  const filteredModels: OpenRouterCatalogModel[] = [];
  const allowedProvidersByModel = new Map<string, ReadonlySet<string>>();
  const keyOnlyModelIds = new Set<string>();
  if (policy.memberGrant.mode === 'unrestricted') {
    if (scopeProvidersToMember && directByokCatalogServing.size > 0) {
      for (const model of candidates) {
        filteredModels.push(
          withMemberProviders(model, { allowed: true }, directByokCatalogServing)
        );
      }
    } else {
      filteredModels.push(...candidates);
    }
    return { filteredModels, allowedProvidersByModel, keyOnlyModelIds };
  }

  let isNonTrialEnterprise: Promise<boolean> | undefined;
  const kiloRoutesExhausted = kiloRoutesExhaustedFor(
    () =>
      (isNonTrialEnterprise ??=
        organization.plan === 'enterprise'
          ? isNonTrialEnterpriseOrganization(organization.id, readDb)
          : Promise.resolve(false))
  );

  const inferenceCheck = { checked: 0, withoutProviders: 0 };
  for (const model of candidates) {
    const decision = await getEffectiveModelDecision(policy, model.id);
    if (!decision.allowed && !directByokCatalogServing.has(model.id)) {
      if (!allowsInferenceProviderUserByok(decision)) {
        continue;
      }
      inferenceCheck.checked += 1;
      const hasInferenceProviderByok = await hasInferenceProviderUserByokForModel(
        model.id,
        byokProviderIds
      );
      if (!hasInferenceProviderByok) {
        inferenceCheck.withoutProviders += 1;
        continue;
      }
    }
    filteredModels.push(
      scopeProvidersToMember
        ? withMemberProviders(model, decision, directByokCatalogServing)
        : model
    );
    if (decision.eligibleProviderRoutes) {
      allowedProvidersByModel.set(model.id, decision.eligibleProviderRoutes);
      if (
        decision.allowed &&
        (await kiloRoutesExhausted(model.id, decision.eligibleProviderRoutes))
      ) {
        keyOnlyModelIds.add(model.id);
      }
    }
  }
  // One record per pass: this loop touches every catalog model, so a per-model
  // record would grow with the catalog rather than with the request.
  if (inferenceCheck.withoutProviders > 0) {
    console.debug(
      `[applyModelPolicyToCatalog] no user byok providers for ${inferenceCheck.withoutProviders} of ${inferenceCheck.checked} models`
    );
  }
  return { filteredModels, allowedProvidersByModel, keyOnlyModelIds };
}
