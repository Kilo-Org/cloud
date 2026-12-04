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
  }: {
    fromDb?: typeof db;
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

  const { filteredModels, allowedProvidersByModel } = await applyModelPolicyToCatalog(
    policy,
    restrictionCandidates,
    byokProviderIds,
    new Set(directByokCatalogServing.keys())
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

  // Which route makes each model BYOK-available, since a connection is policy-checked as the
  // provider it stands for (see `DELEGATED_ROUTE_POLICY_PROVIDER_ID`).
  const byokServingProviders = new Map<string, string | null>();
  const recordByokServing = (
    models: readonly OpenRouterCatalogModel[],
    provider: string | null
  ) => {
    for (const model of models) {
      if (model.hasUserByokAvailable === true && !byokServingProviders.has(model.id)) {
        byokServingProviders.set(model.id, provider);
      }
    }
  };
  recordByokServing(availableModels, null);
  const chatGptOwner = chatGptByokOwner(organizationId, subject, audience, organizationBot);
  if (chatGptOwner) {
    availableModels = await tagOpenAiChatGptByokModels(chatGptOwner, availableModels);
    recordByokServing(availableModels, 'openai');
  }
  availableModels = await tagClaudeBillingByokModels(
    { kind: 'organization', organizationId },
    availableModels
  );
  recordByokServing(availableModels, 'anthropic');
  availableModels = await withoutModelsOnlyKeysServe(availableModels, organization, modelId => {
    const allowedProviders = allowedProvidersByModel.get(modelId);
    if (!allowedProviders || !byokServingProviders.has(modelId)) return allowedProviders;
    const connectionProvider = byokServingProviders.get(modelId);
    // A key serves the model under the policy; a connection only through a provider it allows.
    return connectionProvider === null || allowedProviders.has(connectionProvider ?? '')
      ? undefined
      : allowedProviders;
  });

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
 * Leaves out a model whose policy-allowed providers are all providers Kilo does not route it to on
 * its own accounts (see `getByokOnlyProviders`), as auto routing does (see
 * `deniedAutoRoutingCandidates`). `kiloRestrictedProviders` returns those allowed providers, or
 * undefined when the policy does not restrict them or one of the caller's keys or connections
 * serves the model.
 */
async function withoutModelsOnlyKeysServe<T extends { id: string }>(
  models: T[],
  organization: Pick<Organization, 'id' | 'plan'>,
  kiloRestrictedProviders: (modelId: string) => ReadonlySet<string> | undefined
): Promise<T[]> {
  let isNonTrialEnterprise: Promise<boolean> | undefined;
  const kiloRoutesExhausted = kiloRoutesExhaustedFor(
    () =>
      (isNonTrialEnterprise ??=
        organization.plan === 'enterprise'
          ? isNonTrialEnterpriseOrganization(organization.id, readDb)
          : Promise.resolve(false))
  );
  const keep = await Promise.all(
    models.map(
      async model => !(await kiloRoutesExhausted(model.id, kiloRestrictedProviders(model.id)))
    )
  );
  return models.filter((_model, index) => keep[index]);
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
  directByokCatalogModelIds: ReadonlySet<string>
): Promise<{
  filteredModels: OpenRouterCatalogModel[];
  allowedProvidersByModel: Map<string, ReadonlySet<string>>;
}> {
  const filteredModels: OpenRouterCatalogModel[] = [];
  const allowedProvidersByModel = new Map<string, ReadonlySet<string>>();
  if (policy.memberGrant.mode === 'unrestricted') {
    filteredModels.push(...candidates);
    return { filteredModels, allowedProvidersByModel };
  }

  const inferenceCheck = { checked: 0, withoutProviders: 0 };
  for (const model of candidates) {
    const decision = await getEffectiveModelDecision(policy, model.id);
    if (!decision.allowed && !directByokCatalogModelIds.has(model.id)) {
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
    filteredModels.push(model);
    if (decision.eligibleProviderRoutes) {
      allowedProvidersByModel.set(model.id, decision.eligibleProviderRoutes);
    }
  }
  // One record per pass: this loop touches every catalog model, so a per-model
  // record would grow with the catalog rather than with the request.
  if (inferenceCheck.withoutProviders > 0) {
    console.debug(
      `[applyModelPolicyToCatalog] no user byok providers for ${inferenceCheck.withoutProviders} of ${inferenceCheck.checked} models`
    );
  }
  return { filteredModels, allowedProvidersByModel };
}
