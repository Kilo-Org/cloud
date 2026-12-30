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
import {
  isGatewayUserByokProviderId,
  type UserByokProviderId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { isDeniedByProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { listAvailableCustomLlms } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/listAvailableCustomLlms';
import {
  getDirectByokModels,
  type DirectByokOwnerSnapshot,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { getAllowedDirectByokCatalogServing } from '@kilocode/web-shared/lib/ai-gateway/byok/organization-inference-provider-user-byok';
import { ORG_AUTO_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { isOrganizationAutoEnabled } from '@kilocode/web-shared/lib/organizations/organization-auto-model';
import {
  addDirectByokCatalogAvailability,
  addUserByokAvailability,
  type ByokOwner,
  type DirectByokCatalogServing,
  type EnabledByokProvider,
  getEnabledByokProviders,
  hasInferenceProviderUserByokForModel,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { appendLocalFakeDeterministicCatalogModels } from '@kilocode/web-shared/lib/ai-gateway/local-fake-llm';
import { prepareOpenAiChatGptByokEligibility } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import { prepareClaudeBillingByokEligibility } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models';
import type { GrantedClaudeBillingConnectionLoader } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import {
  openAiChatGptSharedServicesOwner,
  type OpenAiChatGptOwner,
  type OpenAiChatGptStoredConnectionLoader,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import type { OrganizationModelAudience } from '@kilocode/app-shared/organizations';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import type { Organization } from '@kilocode/db/schema';
import { withoutUnservableByokOnlyModels } from '@kilocode/web-shared/lib/ai-gateway/catalog-visibility';
import {
  compileByokOnlyRules,
  hasNonVirtualProvider,
  isBlockedByByokOnlyRules,
  isExhaustedByByokOnlyRules,
} from '@kilocode/web-shared/lib/ai-gateway/kilo-routes-exhausted';
import { kiloRouteIneligibleCandidates } from '@kilocode/web-shared/lib/ai-gateway/gateway-settings-candidates';
import { getOrganizationGatewaySettings } from '@kilocode/web-shared/lib/ai-gateway/providers/organization-gateway-settings';
import { getByokOnlyProvidersConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';
import { isDirectByokModelId } from '@kilocode/app-shared/organizations/model-access-providers';
import { getEffectiveProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import { getVercelLanguageModelIdsFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { isNonTrialEnterpriseOrganization } from '@kilocode/web-shared/lib/organizations/non-trial-enterprise';
import {
  getEnkryptBenchmarks,
  publishEnkryptModels,
} from '@kilocode/web-shared/lib/model-stats/enkrypt';
import {
  getOrganizationGroupPolicyContext,
  type OrganizationGroupPolicyContext,
  type OrganizationPolicySubject,
} from '@kilocode/web-shared/lib/organizations/organization-group-policy-context.server';

/**
 * Lazy, request-scoped loaders an authorization check can share between the
 * organization catalog and the balance-check eligibility read. Every loader is
 * optional: callers that omit them keep the original reads and replica policies.
 */
export type OrganizationCatalogSharedReads = {
  loadPolicyContext?: () => Promise<OrganizationGroupPolicyContext>;
  loadEnabledByokProviders?: (owner: ByokOwner) => Promise<EnabledByokProvider[]>;
  loadDirectByokCatalogServing?: (
    keys: readonly EnabledByokProvider[],
    policy?: EffectiveOrganizationModelPolicy
  ) => Promise<DirectByokCatalogServing>;
  loadGrantedClaudeBillingConnection?: GrantedClaudeBillingConnectionLoader;
  loadOpenAiChatGptStoredConnection?: OpenAiChatGptStoredConnectionLoader;
};

type ConnectionTaggedModel = {
  hasUserByokAvailable?: boolean;
  isFree?: boolean;
};

function mergeConnectionTaggedModels<T extends ConnectionTaggedModel>(
  base: T[],
  chatGptTagged: T[],
  claudeTagged: T[]
): T[] {
  if (chatGptTagged === base) return claudeTagged;
  if (claudeTagged === base) return chatGptTagged;
  const merged = new Array<T>(base.length);
  for (let i = 0; i < base.length; i++) {
    const chatGptItem = chatGptTagged[i];
    const claudeItem = claudeTagged[i];
    if (chatGptItem === base[i]) {
      merged[i] = claudeItem;
      continue;
    }
    if (claudeItem === base[i]) {
      merged[i] = chatGptItem;
      continue;
    }
    const chatGptMarked = chatGptItem.hasUserByokAvailable === true;
    const claudeMarked = claudeItem.hasUserByokAvailable === true;
    if (chatGptMarked && !claudeMarked) {
      merged[i] = chatGptItem;
    } else if (claudeMarked && !chatGptMarked) {
      merged[i] = claudeItem;
    } else if (chatGptMarked && claudeMarked) {
      merged[i] = { ...chatGptItem, ...claudeItem, hasUserByokAvailable: true, isFree: false };
    } else {
      merged[i] = claudeItem;
    }
  }
  return merged;
}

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

/**
 * Candidate-scoped composition: evaluates only the requested model ids while
 * preserving membership parity with the full catalog. BYOK keys, direct BYOK
 * models and connection eligibility are loaded lazily only when a candidate
 * needs them for a policy denial, data-collection rescue, BYOK-only rule, or
 * gateway-settings eligibility check.
 */
async function getCandidateScopedAvailableModels({
  organizationId,
  context,
  organization,
  policy,
  subject,
  audience,
  organizationBot,
  fromDb,
  countryCode,
  includeEnkrypt,
  preloadedCatalog,
  preloadedDirectByok,
  scopeProvidersToMember,
  candidateModelIds,
  sharedReads,
}: {
  organizationId: string;
  context: OrganizationGroupPolicyContext;
  organization: Organization;
  policy: EffectiveOrganizationModelPolicy;
  subject: OrganizationPolicySubject;
  audience: OrganizationModelAudience;
  organizationBot: boolean;
  fromDb: typeof db;
  countryCode: string | null;
  includeEnkrypt: boolean;
  preloadedCatalog?: OpenRouterModelsResponse;
  preloadedDirectByok?: DirectByokOwnerSnapshot;
  scopeProvidersToMember: boolean;
  candidateModelIds: ReadonlySet<string>;
  sharedReads?: OrganizationCatalogSharedReads;
}): Promise<OpenRouterModelsResponse> {
  const chatGptOwner = chatGptByokOwner(organizationId, subject, audience, organizationBot);
  let enterprise: Promise<boolean> | undefined;
  const isNonTrialEnterprise = () =>
    (enterprise ??=
      organization.plan === 'enterprise'
        ? isNonTrialEnterpriseOrganization(organization.id, readDb)
        : Promise.resolve(false));

  let byokKeysPromise: Promise<DirectByokOwnerSnapshot['enabledKeys']> | undefined;
  const getByokKeys = () => {
    byokKeysPromise ??= preloadedDirectByok
      ? Promise.resolve(preloadedDirectByok.enabledKeys)
      : sharedReads?.loadEnabledByokProviders
        ? sharedReads.loadEnabledByokProviders({ type: 'organization', id: organizationId })
        : getEnabledByokProviders(readDb, { type: 'organization', id: organizationId });
    return byokKeysPromise;
  };
  let directByokCatalogServingPromise: Promise<DirectByokCatalogServing> | undefined;
  const getDirectByokCatalogServing = () => {
    directByokCatalogServingPromise ??= getByokKeys().then(byokKeys =>
      sharedReads?.loadDirectByokCatalogServing
        ? sharedReads.loadDirectByokCatalogServing(byokKeys, policy)
        : getAllowedDirectByokCatalogServing(organizationId, policy, byokKeys)
    );
    return directByokCatalogServingPromise;
  };
  let directByokModelsPromise: Promise<DirectByokOwnerSnapshot['models']> | undefined;
  const getBespokeDirectModels = () => {
    directByokModelsPromise ??= preloadedDirectByok
      ? Promise.resolve(preloadedDirectByok.models)
      : getByokKeys().then(byokKeys => getDirectByokModels(byokKeys));
    return directByokModelsPromise;
  };
  type ChatGptEligibility = Awaited<ReturnType<typeof prepareOpenAiChatGptByokEligibility>> | null;
  let chatGptEligibilityPromise: Promise<ChatGptEligibility> | undefined;
  const getChatGptEligibility = () => {
    chatGptEligibilityPromise ??= chatGptOwner
      ? sharedReads?.loadOpenAiChatGptStoredConnection
        ? prepareOpenAiChatGptByokEligibility(
            chatGptOwner,
            sharedReads.loadOpenAiChatGptStoredConnection.bind(sharedReads)
          )
        : prepareOpenAiChatGptByokEligibility(chatGptOwner)
      : Promise.resolve(null);
    return chatGptEligibilityPromise;
  };
  type ClaudeEligibility = Awaited<ReturnType<typeof prepareClaudeBillingByokEligibility>>;
  let claudeEligibilityPromise: Promise<ClaudeEligibility> | undefined;
  const getClaudeEligibility = () => {
    claudeEligibilityPromise ??= sharedReads?.loadGrantedClaudeBillingConnection
      ? prepareClaudeBillingByokEligibility(
          { kind: 'organization', organizationId },
          sharedReads.loadGrantedClaudeBillingConnection.bind(sharedReads)
        )
      : prepareClaudeBillingByokEligibility({
          kind: 'organization',
          organizationId,
        });
    return claudeEligibilityPromise;
  };

  const [responseData, customLlms] = await Promise.all([
    preloadedCatalog ?? getEnhancedOpenRouterModels({ countryCode, fromDb, includeEnkrypt: false }),
    listAvailableCustomLlms(
      organizationId,
      context.groups.map(group => group.id),
      countryCode,
      candidateModelIds
    ),
  ]);
  const candidateCatalogModels = responseData.data.filter(model => candidateModelIds.has(model.id));
  const candidateCustomLlms = customLlms.filter(model => candidateModelIds.has(model.id));

  const filteredModels: OpenRouterCatalogModel[] = [];
  const allowedProvidersByModel = new Map<string, ReadonlySet<string>>();
  if (policy.memberGrant.mode === 'unrestricted') {
    if (scopeProvidersToMember) {
      const directByokCatalogServing = await getDirectByokCatalogServing();
      if (directByokCatalogServing.size > 0) {
        for (const model of candidateCatalogModels) {
          filteredModels.push(
            withMemberProviders(model, { allowed: true }, directByokCatalogServing)
          );
        }
      } else {
        filteredModels.push(...candidateCatalogModels);
      }
    } else {
      filteredModels.push(...candidateCatalogModels);
    }
  } else {
    const inferenceCheck = { checked: 0, withoutProviders: 0 };
    for (const model of candidateCatalogModels) {
      const decision = await getEffectiveModelDecision(policy, model.id);
      if (!decision.allowed && !(await getDirectByokCatalogServing()).has(model.id)) {
        if (!allowsInferenceProviderUserByok(decision)) continue;
        inferenceCheck.checked += 1;
        const byokProviderIds = (await getByokKeys()).map(key => key.providerId);
        const hasInferenceProviderByok = await hasInferenceProviderUserByokForModel(
          model.id,
          byokProviderIds
        );
        if (!hasInferenceProviderByok) {
          inferenceCheck.withoutProviders += 1;
          continue;
        }
      }
      if (scopeProvidersToMember) {
        filteredModels.push(
          withMemberProviders(model, decision, await getDirectByokCatalogServing())
        );
      } else {
        filteredModels.push(model);
      }
      if (decision.eligibleProviderRoutes) {
        allowedProvidersByModel.set(model.id, decision.eligibleProviderRoutes);
      }
    }
    if (inferenceCheck.withoutProviders > 0) {
      console.debug(
        `[applyModelPolicyToCatalog] no user byok providers for ${inferenceCheck.withoutProviders} of ${inferenceCheck.checked} models`
      );
    }
  }

  let currentModels = filteredModels;
  if (
    organization.settings.data_collection === 'deny' &&
    currentModels.some(model => model.mayTrainOnYourPrompts === true)
  ) {
    const [byokKeys, directByokCatalogServing] = await Promise.all([
      getByokKeys(),
      getDirectByokCatalogServing(),
    ]);
    currentModels = await withoutModelsDataCollectionDenyRefuses(
      currentModels,
      byokKeys.map(key => key.providerId),
      directByokCatalogServing,
      allowedProvidersByModel
    );
  }

  if (isOrganizationAutoEnabled(organization) && candidateModelIds.has(ORG_AUTO_MODEL.id)) {
    currentModels.push(buildAutoModelCatalogEntry(ORG_AUTO_MODEL));
  }

  const customLlmIds = new Set(candidateCustomLlms.map(model => model.id));
  const presentIds = new Set([
    ...currentModels.map(model => model.id),
    ...candidateCustomLlms.map(model => model.id),
  ]);
  if ([...candidateModelIds].some(id => !presentIds.has(id) && isDirectByokModelId(id))) {
    const bespokeDirectModels = (await getBespokeDirectModels()).filter(model =>
      candidateModelIds.has(model.id)
    );
    currentModels.push(...bespokeDirectModels);
  }
  currentModels.push(...candidateCustomLlms);

  const providersFor = (model: OpenRouterCatalogModel) =>
    allowedProvidersByModel.get(model.id) ?? model.inference_provider_ids;

  const tagAvailabilityAt = async (
    models: OpenRouterCatalogModel[],
    indices: number[]
  ): Promise<OpenRouterCatalogModel[]> => {
    if (indices.length === 0) return models;
    const subset = indices.map(index => models[index]);
    const tagged = subset.slice();
    const basePositions: number[] = [];
    for (let j = 0; j < subset.length; j++) {
      if (!customLlmIds.has(subset[j].id)) basePositions.push(j);
    }
    if (basePositions.length > 0) {
      const [byokKeys, directByokCatalogServing] = await Promise.all([
        getByokKeys(),
        getDirectByokCatalogServing(),
      ]);
      const byokProviderIds = byokKeys.map(key => key.providerId);
      const baseModels = basePositions.map(j => tagged[j]);
      let available = await addUserByokAvailability(baseModels, byokProviderIds, id =>
        allowedProvidersByModel.get(id)
      );
      available = addDirectByokCatalogAvailability(available, directByokCatalogServing);
      basePositions.forEach((j, k) => {
        const previous = tagged[j];
        tagged[j] = previous.hasUserByokAvailable === true ? previous : available[k];
      });
    }
    const [chatGptEligibility, claudeEligibility] = await Promise.all([
      getChatGptEligibility(),
      getClaudeEligibility(),
    ]);
    const [withChatGpt, withClaude] = await Promise.all([
      chatGptEligibility?.kind === 'active'
        ? chatGptEligibility.tagModels(tagged)
        : Promise.resolve(tagged),
      claudeEligibility.kind === 'active'
        ? claudeEligibility.tagModels(tagged)
        : Promise.resolve(tagged),
    ]);
    const merged = mergeConnectionTaggedModels(tagged, withChatGpt, withClaude);
    const next = models.slice();
    indices.forEach((modelIndex, j) => {
      const previous = subset[j];
      next[modelIndex] =
        previous.hasUserByokAvailable === true && merged[j].hasUserByokAvailable !== true
          ? previous
          : merged[j];
    });
    return next;
  };

  const byokOnlyBlockedIndices = new Set<number>();
  if (
    currentModels.some(
      model => model.hasUserByokAvailable !== true && hasNonVirtualProvider(providersFor(model))
    )
  ) {
    const config = await getByokOnlyProvidersConfig();
    if (config.rules.length > 0) {
      const rules = compileByokOnlyRules(config);
      const enterpriseDependentIndices: number[] = [];
      for (let i = 0; i < currentModels.length; i++) {
        const model = currentModels[i];
        if (model.hasUserByokAvailable === true) continue;
        const routes = providersFor(model);
        if (!hasNonVirtualProvider(routes)) continue;
        if (
          !customLlmIds.has(model.id) &&
          model.isCustomLlm !== true &&
          isExhaustedByByokOnlyRules(rules.all, model.id, routes) &&
          !isExhaustedByByokOnlyRules(rules.nonTrialEnterprise, model.id, routes)
        ) {
          enterpriseDependentIndices.push(i);
        }
      }
      const availabilityTaggedIndices = new Set<number>();
      if (enterpriseDependentIndices.length > 0) {
        currentModels = await tagAvailabilityAt(currentModels, enterpriseDependentIndices);
        for (const index of enterpriseDependentIndices) availabilityTaggedIndices.add(index);
      }
      for (let i = 0; i < currentModels.length; i++) {
        const model = currentModels[i];
        if (model.hasUserByokAvailable === true) continue;
        const routes = providersFor(model);
        if (!hasNonVirtualProvider(routes)) continue;
        if (await isBlockedByByokOnlyRules(rules, model.id, routes, isNonTrialEnterprise)) {
          byokOnlyBlockedIndices.add(i);
        }
      }
      if (byokOnlyBlockedIndices.size > 0) {
        const untaggedBlockedIndices = [...byokOnlyBlockedIndices].filter(
          index => !availabilityTaggedIndices.has(index)
        );
        currentModels = await tagAvailabilityAt(currentModels, untaggedBlockedIndices);
        currentModels = currentModels.filter(
          (model, index) =>
            !byokOnlyBlockedIndices.has(index) || model.hasUserByokAvailable === true
        );
      }
    }
  }

  const { openRouterDisabled, dataRegion } = getOrganizationGatewaySettings(organization);
  if (openRouterDisabled) {
    const vercelLanguageModelIds = await getVercelLanguageModelIdsFromDatabase();
    if (vercelLanguageModelIds.size > 0) {
      const candidateIndices: number[] = [];
      for (let i = 0; i < currentModels.length; i++) {
        if (currentModels[i].hasUserByokAvailable !== true) candidateIndices.push(i);
      }
      if (candidateIndices.length > 0) {
        const ineligible = new Set(
          await kiloRouteIneligibleCandidates(
            {
              region: dataRegion,
              apiKind: null,
              policy,
              settings: organization.settings,
              requestProvider: undefined,
              effectivePrivacy: getEffectiveProviderPrivacy(undefined, policy.dataCollection),
              isNonTrialEnterprise,
            },
            candidateIndices.map(index => currentModels[index].id)
          )
        );
        const ineligibleIndices = candidateIndices.filter(index =>
          ineligible.has(currentModels[index].id)
        );
        if (ineligibleIndices.length > 0) {
          currentModels = await tagAvailabilityAt(currentModels, ineligibleIndices);
          const droppedIds = new Set(
            ineligibleIndices
              .filter(index => currentModels[index].hasUserByokAvailable !== true)
              .map(index => currentModels[index].id)
          );
          currentModels = currentModels.filter(model => !droppedIds.has(model.id));
        }
      }
    }
  }

  const data = appendLocalFakeDeterministicCatalogModels(currentModels).filter(model =>
    candidateModelIds.has(model.id)
  );
  if (!includeEnkrypt) {
    return { ...responseData, data };
  }
  const snapshot = await getEnkryptBenchmarks({ fromDb });
  return {
    ...responseData,
    data: publishEnkryptModels(data, snapshot),
  };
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
    includeEnkrypt = true,
    preloadedCatalog,
    preloadedDirectByok,
    candidateModelIds,
    sharedReads,
  }: {
    fromDb?: typeof db;
    /** Fold Enkrypt benchmarks into the returned models. Callers that publish
     * Enkrypt at a later composition boundary, or never need it, pass false. */
    includeEnkrypt?: boolean;
    /** Already loaded base catalog without Enkrypt publication, reused instead of reloading. */
    preloadedCatalog?: OpenRouterModelsResponse;
    /** Already loaded organization keys and bespoke models, reused instead of reloading. */
    preloadedDirectByok?: DirectByokOwnerSnapshot;
    /** Lazy loaders shared with other reads for the same authorization check. */
    sharedReads?: OrganizationCatalogSharedReads;
    /** Scope inference_provider_ids to the member's policy for the dashboard summary. */
    scopeProvidersToMember?: boolean;
    /** An organization bot key: shared-services connections only, never a member's. */
    organizationBot?: boolean;
    /** The requester's Vercel IP country; custom LLMs denied there are left out.
     * Null lists every custom LLM, for callers that do not serve a request. */
    countryCode: string | null;
    /** When provided, only these model ids are evaluated and composed. Callers
     * validating saved preferences use this to avoid composing the full catalog.
     * Omitting it keeps the full catalog behavior. */
    candidateModelIds?: ReadonlySet<string>;
  }
): Promise<OpenRouterModelsResponse> {
  const context = sharedReads?.loadPolicyContext
    ? await sharedReads.loadPolicyContext()
    : await getOrganizationGroupPolicyContext({ organizationId, subject, fromDb });
  const organization = context.organization;
  const policy = evaluateEffectiveModelAccessPolicy(context);
  if (candidateModelIds) {
    return getCandidateScopedAvailableModels({
      organizationId,
      context,
      organization,
      policy,
      subject,
      audience,
      organizationBot,
      fromDb,
      countryCode,
      includeEnkrypt,
      preloadedCatalog,
      preloadedDirectByok,
      scopeProvidersToMember,
      candidateModelIds,
      sharedReads,
    });
  }
  const chatGptOwner = chatGptByokOwner(organizationId, subject, audience, organizationBot);
  let enterprise: Promise<boolean> | undefined;
  const isNonTrialEnterprise = () =>
    (enterprise ??=
      organization.plan === 'enterprise'
        ? isNonTrialEnterpriseOrganization(organization.id, readDb)
        : Promise.resolve(false));

  // `getEnabledByokProviders` reads the replica on purpose even when the caller
  // injects `fromDb`, so the returned catalog mixes connections: in the web app,
  // where `fromDb` is the primary, a key that was just disabled can keep its model
  // listed until the replica catches up. That value only shapes this list, and
  // inference re-resolves the policy and the keys per request, so the lag cannot
  // change what a request may use. Threading `fromDb` would instead put the read on
  // the primary for list data alone.
  // The policy context above is the authorization gate, so no private
  // eligibility read starts before it succeeds. Once authorized, both
  // connection eligibility reads run in this same group as the catalog and
  // BYOK loads: they overlap that work, and the group observes every rejection
  // immediately instead of leaving one unhandled behind a slower branch. The
  // enterprise lookup starts alongside them but is awaited only by the filters
  // that need it. Both connection tagging passes run concurrently on the
  // composed list below and merge their badges.
  void isNonTrialEnterprise().catch(() => undefined);
  const [
    responseData,
    { byokKeys, directByokCatalogServing, directByokModels },
    customLlms,
    chatGptEligibility,
    claudeEligibility,
  ] = await Promise.all([
    preloadedCatalog ?? getEnhancedOpenRouterModels({ countryCode, fromDb, includeEnkrypt: false }),
    (async () => {
      const byokKeys = preloadedDirectByok
        ? preloadedDirectByok.enabledKeys
        : sharedReads?.loadEnabledByokProviders
          ? await sharedReads.loadEnabledByokProviders({
              type: 'organization',
              id: organizationId,
            })
          : await getEnabledByokProviders(readDb, { type: 'organization', id: organizationId });
      const [directByokCatalogServing, directByokModels] = await Promise.all([
        sharedReads?.loadDirectByokCatalogServing
          ? sharedReads.loadDirectByokCatalogServing(byokKeys, policy)
          : getAllowedDirectByokCatalogServing(organizationId, policy, byokKeys),
        preloadedDirectByok ? preloadedDirectByok.models : getDirectByokModels(byokKeys),
      ]);
      return { byokKeys, directByokCatalogServing, directByokModels };
    })(),
    listAvailableCustomLlms(
      organizationId,
      context.groups.map(group => group.id),
      countryCode
    ),
    chatGptOwner
      ? sharedReads?.loadOpenAiChatGptStoredConnection
        ? prepareOpenAiChatGptByokEligibility(
            chatGptOwner,
            sharedReads.loadOpenAiChatGptStoredConnection.bind(sharedReads)
          )
        : prepareOpenAiChatGptByokEligibility(chatGptOwner)
      : Promise.resolve(null),
    sharedReads?.loadGrantedClaudeBillingConnection
      ? prepareClaudeBillingByokEligibility(
          { kind: 'organization', organizationId },
          sharedReads.loadGrantedClaudeBillingConnection.bind(sharedReads)
        )
      : prepareClaudeBillingByokEligibility({ kind: 'organization', organizationId }),
  ]);
  const byokProviderIds = byokKeys.map(key => key.providerId);
  const { filteredModels, allowedProvidersByModel } = await applyModelPolicyToCatalog(
    policy,
    responseData.data,
    byokProviderIds,
    directByokCatalogServing,
    scopeProvidersToMember
  );

  let availableModels = await addUserByokAvailability(filteredModels, byokProviderIds, modelId =>
    allowedProvidersByModel.get(modelId)
  );
  if (organization.settings.data_collection === 'deny') {
    availableModels = await withoutModelsDataCollectionDenyRefuses(
      availableModels,
      byokProviderIds,
      directByokCatalogServing,
      allowedProvidersByModel
    );
  }
  // After the denial, so a gateway key that cannot serve a model does not decide its client API.
  availableModels = addDirectByokCatalogAvailability(availableModels, directByokCatalogServing);

  if (isOrganizationAutoEnabled(organization)) {
    availableModels.push(buildAutoModelCatalogEntry(ORG_AUTO_MODEL));
  }

  availableModels.push(...directByokModels);
  availableModels.push(...customLlms);

  const [withChatGpt, withClaude] = await Promise.all([
    chatGptEligibility?.kind === 'active'
      ? chatGptEligibility.tagModels(availableModels)
      : Promise.resolve(availableModels),
    claudeEligibility.kind === 'active'
      ? claudeEligibility.tagModels(availableModels)
      : Promise.resolve(availableModels),
  ]);
  availableModels = mergeConnectionTaggedModels(availableModels, withChatGpt, withClaude);
  availableModels = await withoutUnservableByokOnlyModels(availableModels, {
    allowedProvidersByModel,
    isNonTrialEnterprise,
  });
  availableModels = await withoutModelsGatewaySettingsRefuse(
    organization,
    policy,
    availableModels,
    isNonTrialEnterprise
  );

  const data = appendLocalFakeDeterministicCatalogModels(availableModels);
  if (!includeEnkrypt) {
    return { ...responseData, data };
  }
  const snapshot = await getEnkryptBenchmarks({ fromDb });
  return {
    ...responseData,
    data: publishEnkryptModels(data, snapshot),
  };
}

/**
 * Leaves out the models that may train on prompts, except those the organization's own provider key
 * serves: its agreement with that provider applies, and routing serves the request despite the
 * denial. An OpenRouter or Vercel AI Gateway key does not count, since those gateways enforce the
 * denial themselves, and no key exempts a model the gateway refuses before routing, such as a free one.
 * The models it keeps are marked available through provider keys only.
 */
async function withoutModelsDataCollectionDenyRefuses(
  models: OpenRouterCatalogModel[],
  byokProviderIds: readonly UserByokProviderId[],
  directByokCatalogServing: DirectByokCatalogServing,
  allowedProvidersByModel: ReadonlyMap<string, ReadonlySet<string>>
): Promise<OpenRouterCatalogModel[]> {
  const mayTrain = models.filter(model => model.mayTrainOnYourPrompts === true);
  const withProviderKeys = await addUserByokAvailability(
    mayTrain,
    byokProviderIds.filter(providerId => !isGatewayUserByokProviderId(providerId)),
    modelId => allowedProvidersByModel.get(modelId)
  );
  const kept = new Map<string, OpenRouterCatalogModel>();
  for (const model of withProviderKeys) {
    const servedByProviderKey =
      model.hasUserByokAvailable === true || directByokCatalogServing.has(model.id);
    if (
      servedByProviderKey &&
      !(await isDeniedByProviderPrivacy(model.alias_target ?? model.id, {
        data_collection: 'deny',
      }))
    ) {
      kept.set(model.id, model);
    }
  }
  return models.flatMap(model =>
    model.mayTrainOnYourPrompts === true ? (kept.get(model.id) ?? []) : [model]
  );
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
  models: OpenRouterCatalogModel[],
  isNonTrialEnterprise: () => Promise<boolean>
): Promise<OpenRouterCatalogModel[]> {
  const { openRouterDisabled, dataRegion } = getOrganizationGatewaySettings(organization);
  if (!openRouterDisabled) return models;
  // Without Vercel's catalog every model would look unservable; list them all rather than none.
  if ((await getVercelLanguageModelIdsFromDatabase()).size === 0) return models;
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
        isNonTrialEnterprise,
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
  scopeProvidersToMember: boolean
): Promise<{
  filteredModels: OpenRouterCatalogModel[];
  allowedProvidersByModel: Map<string, ReadonlySet<string>>;
}> {
  const filteredModels: OpenRouterCatalogModel[] = [];
  const allowedProvidersByModel = new Map<string, ReadonlySet<string>>();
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
    return { filteredModels, allowedProvidersByModel };
  }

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
