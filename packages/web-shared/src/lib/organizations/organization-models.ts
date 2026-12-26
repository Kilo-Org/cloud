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
import {
  findAvailableCustomLlm,
  listAvailableCustomLlms,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/listAvailableCustomLlms';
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
  type DirectByokCatalogServing,
  getEnabledByokProviders,
  hasInferenceProviderUserByokForModel,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import {
  appendLocalFakeDeterministicCatalogModels,
  getLocalFakeDeterministicCatalogEntry,
} from '@kilocode/web-shared/lib/ai-gateway/local-fake-llm';
import { prepareOpenAiChatGptByokEligibility } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import { prepareClaudeBillingByokEligibility } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models';
import {
  openAiChatGptSharedServicesOwner,
  type OpenAiChatGptOwner,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import type { OrganizationModelAudience } from '@kilocode/app-shared/organizations';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import type { Organization } from '@kilocode/db/schema';
import { withoutUnservableByokOnlyModels } from '@kilocode/web-shared/lib/ai-gateway/catalog-visibility';
import { kiloRouteIneligibleCandidates } from '@kilocode/web-shared/lib/ai-gateway/gateway-settings-candidates';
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
  }: {
    fromDb?: typeof db;
    /** Fold Enkrypt benchmarks into the returned models. Callers that publish
     * Enkrypt at a later composition boundary, or never need it, pass false. */
    includeEnkrypt?: boolean;
    /** Already loaded base catalog without Enkrypt publication, reused instead of reloading. */
    preloadedCatalog?: OpenRouterModelsResponse;
    /** Already loaded organization keys and bespoke models, reused instead of reloading. */
    preloadedDirectByok?: DirectByokOwnerSnapshot;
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
        : await getEnabledByokProviders(readDb, { type: 'organization', id: organizationId });
      const [directByokCatalogServing, directByokModels] = await Promise.all([
        getAllowedDirectByokCatalogServing(organizationId, policy, byokKeys),
        preloadedDirectByok ? preloadedDirectByok.models : getDirectByokModels(byokKeys),
      ]);
      return { byokKeys, directByokCatalogServing, directByokModels };
    })(),
    listAvailableCustomLlms(
      organizationId,
      context.groups.map(group => group.id),
      countryCode
    ),
    chatGptOwner ? prepareOpenAiChatGptByokEligibility(chatGptOwner) : Promise.resolve(null),
    prepareClaudeBillingByokEligibility({ kind: 'organization', organizationId }),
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
 * The subset of `candidateModelIds` that `getAvailableModelsForOrganization` lists for the same
 * organization, subject, audience, country, read client and provider scoping. It narrows the
 * catalog and lazily loads provider keys, connections and catalog lookups only when a candidate
 * needs them.
 */
export async function filterAvailableModelIdsForOrganization(
  organizationId: string,
  subject: OrganizationPolicySubject,
  candidateModelIds: readonly string[],
  {
    fromDb = db,
    countryCode,
    audience = 'member',
    organizationBot = false,
    scopeProvidersToMember = false,
  }: {
    fromDb?: typeof db;
    countryCode: string | null;
    audience?: OrganizationModelAudience;
    organizationBot?: boolean;
    /** Scope inference_provider_ids to the member's policy, as the catalog reader does. */
    scopeProvidersToMember?: boolean;
  }
): Promise<Set<string>> {
  const candidateIds = Array.from(new Set(candidateModelIds));
  const candidateSet = new Set(candidateIds);
  const context = await getOrganizationGroupPolicyContext({ organizationId, subject, fromDb });
  if (candidateIds.length === 0) return new Set();

  const organization = context.organization;
  const policy = evaluateEffectiveModelAccessPolicy(context);
  const chatGptOwner = chatGptByokOwner(organizationId, subject, audience, organizationBot);
  let enterprise: Promise<boolean> | undefined;
  const isNonTrialEnterprise = () =>
    (enterprise ??=
      organization.plan === 'enterprise'
        ? isNonTrialEnterpriseOrganization(organization.id, readDb)
        : Promise.resolve(false));

  let byokKeysPromise: Promise<Awaited<ReturnType<typeof getEnabledByokProviders>>> | undefined;
  const getByokKeys = () =>
    (byokKeysPromise ??= getEnabledByokProviders(readDb, {
      type: 'organization',
      id: organizationId,
    }));
  let byokProviderIdsPromise: Promise<UserByokProviderId[]> | undefined;
  const getByokProviderIds = () =>
    (byokProviderIdsPromise ??= getByokKeys().then(keys => keys.map(key => key.providerId)));
  let directByokCatalogServingPromise: Promise<DirectByokCatalogServing> | undefined;
  const getDirectByokCatalogServing = () =>
    (directByokCatalogServingPromise ??= getByokKeys().then(keys =>
      getAllowedDirectByokCatalogServing(organizationId, policy, keys)
    ));
  let directByokModelsPromise: Promise<OpenRouterCatalogModel[]> | undefined;
  const getDirectByokModelsForOrganization = () =>
    (directByokModelsPromise ??= getByokKeys().then(keys => getDirectByokModels(keys)));
  let scopedDirectByokCatalogServingPromise: Promise<DirectByokCatalogServing> | undefined;
  const getScopedDirectByokCatalogServing = () =>
    (scopedDirectByokCatalogServingPromise ??= getDirectByokCatalogServing());

  const responseData = await getEnhancedOpenRouterModels({
    countryCode,
    fromDb,
    includeEnkrypt: false,
  });
  const catalogCandidates: OpenRouterCatalogModel[] = [];
  for (const model of responseData.data) {
    if (!candidateSet.has(model.id)) continue;
    catalogCandidates.push(
      model.hasUserByokAvailable === undefined ? model : { ...model, hasUserByokAvailable: false }
    );
  }

  const filteredCatalog: OpenRouterCatalogModel[] = [];
  const allowedProvidersByModel = new Map<string, ReadonlySet<string>>();
  const scopedServingPromise =
    scopeProvidersToMember && catalogCandidates.length > 0
      ? getScopedDirectByokCatalogServing()
      : undefined;
  if (policy.memberGrant.mode === 'unrestricted') {
    // Parity with `applyModelPolicyToCatalog`: an unrestricted grant admits
    // every catalog model and records no provider routes, so skip the walk.
    const scopedServing = scopedServingPromise ? await scopedServingPromise : undefined;
    const serving = scopedServing && scopedServing.size > 0 ? scopedServing : undefined;
    for (const model of catalogCandidates) {
      filteredCatalog.push(
        serving ? withMemberProviders(model, { allowed: true }, serving) : model
      );
    }
  } else {
    const scopedServing = scopedServingPromise ? await scopedServingPromise : undefined;
    for (const model of catalogCandidates) {
      const decision: EffectiveModelDecision = await getEffectiveModelDecision(policy, model.id);
      if (!decision.allowed) {
        const serving = await getDirectByokCatalogServing();
        if (!serving.has(model.id)) {
          if (!allowsInferenceProviderUserByok(decision)) continue;
          const byokProviderIds = await getByokProviderIds();
          if (!(await hasInferenceProviderUserByokForModel(model.id, byokProviderIds))) continue;
        }
      }
      filteredCatalog.push(
        scopedServing ? withMemberProviders(model, decision, scopedServing) : model
      );
      if (decision.eligibleProviderRoutes) {
        allowedProvidersByModel.set(model.id, decision.eligibleProviderRoutes);
      }
    }
  }

  let survivingCatalog = filteredCatalog;
  const needsDataCollectionDenyReview =
    organization.settings.data_collection === 'deny' &&
    (
      await Promise.all(
        survivingCatalog.map(async model =>
          model.mayTrainOnYourPrompts === true
            ? true
            : await isDeniedByProviderPrivacy(model.alias_target ?? model.id, {
                data_collection: 'deny',
              })
        )
      )
    ).some(Boolean);
  if (needsDataCollectionDenyReview) {
    const [directByokCatalogServing, byokProviderIds] = await Promise.all([
      getDirectByokCatalogServing(),
      getByokProviderIds(),
    ]);
    survivingCatalog = await withoutModelsDataCollectionDenyRefuses(
      survivingCatalog,
      byokProviderIds,
      directByokCatalogServing,
      allowedProvidersByModel
    );
  }

  const admittedCatalogIds = new Set(survivingCatalog.map(model => model.id));
  const autoModelEntry = isOrganizationAutoEnabled(organization)
    ? buildAutoModelCatalogEntry(ORG_AUTO_MODEL)
    : null;
  const localFakeEntry = getLocalFakeDeterministicCatalogEntry();
  const syntheticModels: OpenRouterCatalogModel[] = [];
  const unresolvedIds: string[] = [];
  for (const id of candidateIds) {
    if (admittedCatalogIds.has(id)) continue;
    if (localFakeEntry?.id === id) continue;
    let resolved = false;
    if (autoModelEntry?.id === id) {
      syntheticModels.push(autoModelEntry);
      resolved = true;
    }
    if (!resolved) {
      const customModel = await findAvailableCustomLlm(
        organizationId,
        context.groups.map(group => group.id),
        countryCode,
        id
      );
      if (customModel?.id === id) {
        syntheticModels.push(customModel);
        resolved = true;
      }
    }
    if (!resolved) unresolvedIds.push(id);
  }
  if (unresolvedIds.length > 0) {
    const directByokModels = await getDirectByokModelsForOrganization();
    const unresolved = new Set(unresolvedIds);
    for (const model of directByokModels) {
      if (unresolved.has(model.id)) syntheticModels.push(model);
    }
  }

  const applyVisibilityFilters = async (models: OpenRouterCatalogModel[]) => {
    const visibleByokOnly = await withoutUnservableByokOnlyModels(models, {
      allowedProvidersByModel,
      isNonTrialEnterprise,
    });
    return await withoutModelsGatewaySettingsRefuse(
      organization,
      policy,
      visibleByokOnly,
      isNonTrialEnterprise
    );
  };

  const assembled = [...survivingCatalog, ...syntheticModels];
  let visible = await applyVisibilityFilters(assembled);
  const visibleIds = new Set(visible.map(model => model.id));
  const blockedByVisibility = assembled.some(model => !visibleIds.has(model.id));
  if (blockedByVisibility) {
    const byokProviderIds = await getByokProviderIds();
    let taggedCatalog = await addUserByokAvailability(survivingCatalog, byokProviderIds, modelId =>
      allowedProvidersByModel.get(modelId)
    );
    if (needsDataCollectionDenyReview) {
      const directByokCatalogServing = await getDirectByokCatalogServing();
      taggedCatalog = await withoutModelsDataCollectionDenyRefuses(
        taggedCatalog,
        byokProviderIds,
        directByokCatalogServing,
        allowedProvidersByModel
      );
    }
    taggedCatalog = addDirectByokCatalogAvailability(
      taggedCatalog,
      await getDirectByokCatalogServing()
    );
    const [chatGptEligibility, claudeEligibility] = await Promise.all([
      chatGptOwner ? prepareOpenAiChatGptByokEligibility(chatGptOwner) : Promise.resolve(null),
      prepareClaudeBillingByokEligibility({ kind: 'organization', organizationId }),
    ]);
    const allTagged = [...taggedCatalog, ...syntheticModels];
    const [withChatGpt, withClaude] = await Promise.all([
      chatGptEligibility?.kind === 'active'
        ? chatGptEligibility.tagModels(allTagged)
        : Promise.resolve(allTagged),
      claudeEligibility.kind === 'active'
        ? claudeEligibility.tagModels(allTagged)
        : Promise.resolve(allTagged),
    ]);
    const merged = mergeConnectionTaggedModels(allTagged, withChatGpt, withClaude);
    visible = await applyVisibilityFilters(merged);
  }

  const result = new Set<string>();
  for (const model of visible) {
    if (candidateSet.has(model.id)) result.add(model.id);
  }
  if (localFakeEntry && candidateSet.has(localFakeEntry.id)) {
    result.add(localFakeEntry.id);
  }
  return result;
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
