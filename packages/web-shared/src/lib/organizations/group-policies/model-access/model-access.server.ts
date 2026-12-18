import 'server-only';

import {
  ORGANIZATION_GROUPS_ENTERPRISE_ONLY_MESSAGE,
  type OrganizationGroupModelAccessPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies';
import { modelsByProvider, organizations } from '@kilocode/db/schema';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import {
  normalizeInferenceProviderId,
  normalizeInferenceProviderIds,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  getProviderSlugsForModel,
  getProviderSlugsForModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import {
  getEligibleProviderRoutes,
  getModelInferenceProviders,
  isModelRestrictionExempt,
  type CustomLlmGrantee,
  type ProviderLookup,
} from '@kilocode/web-shared/lib/model-allow.server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getEnforcedModelAllowList } from '@kilocode/web-shared/lib/organizations/organization-model-allow-list';
import {
  getOrganizationGroupPolicyContext,
  type OrganizationGroupPolicyContext,
} from '@kilocode/web-shared/lib/organizations/organization-group-policy-context.server';

export type EffectiveOrganizationModelPolicy = {
  requireModelInCurrentSnapshot: boolean;
  organizationModelDenyList: string[];
  /** The initialized baseline wins over denial history. Without it, the deny list decides. */
  organizationModelAllowList?: ReadonlySet<string>;
  organizationProviderCeiling?: string[];
  memberGrant:
    | { mode: 'unrestricted' }
    | { mode: 'organization_baseline' }
    | {
        mode: 'selected';
        includeOrganizationBaseline: boolean;
        modelAllowList: ReadonlySet<string>;
        providerAllowList: ReadonlySet<string>;
      };
  dataCollection?: OrganizationSettings['data_collection'];
  policyRevision: number;
  customLlmGrantee: CustomLlmGrantee;
};

export type EffectiveModelDecision = {
  allowed: boolean;
  eligibleProviderRoutes?: ReadonlySet<string>;
  denialSource?: 'organization_model' | 'organization_provider' | 'no_grant';
};

function isSelectedModelAccessPolicy(
  policy: OrganizationGroupModelAccessPolicy | undefined
): policy is OrganizationGroupModelAccessPolicy & { data: { mode: 'selected' } } {
  return policy?.data.mode === 'selected';
}

export function evaluateEffectiveModelAccessPolicy(
  context: OrganizationGroupPolicyContext
): EffectiveOrganizationModelPolicy {
  const organizationRestrictionsEnabled = context.organization.plan === 'enterprise';
  const organizationModelDenyList = organizationRestrictionsEnabled
    ? (context.organization.settings.model_deny_list ?? []).map(normalizeModelId)
    : [];
  // An absent list means no ceiling; a present one, empty or not, is enforced as
  // written. Both forms are compared in the catalog's canonical slug form.
  const configuredProviderAllowList = context.organization.settings.provider_allow_list;
  const organizationProviderCeiling =
    organizationRestrictionsEnabled && configuredProviderAllowList !== undefined
      ? normalizeInferenceProviderIds(configuredProviderAllowList)
      : undefined;
  // `organizationModelAllowList`, `organizationModelDenyList` and
  // `organizationProviderCeiling` set the default model and provider access for
  // organization members. Group policies set the access of their own members.
  // Organization admins manage both.
  const organizationFields = {
    organizationModelDenyList,
    organizationModelAllowList: getEnforcedModelAllowList(context.organization),
    organizationProviderCeiling,
    dataCollection: context.organization.settings.data_collection,
    policyRevision: context.policyRevision,
    customLlmGrantee: {
      organizationId: context.organization.id,
      groupIds: context.groups.map(group => group.id),
    },
  };
  if (!organizationRestrictionsEnabled) {
    return {
      ...organizationFields,
      requireModelInCurrentSnapshot: false,
      memberGrant: { mode: 'unrestricted' },
    };
  }

  const defaultPolicy = context.defaultPolicies.find(policy => policy.type === 'model_access');
  const groupPolicies = context.groups
    .flatMap(group => group.policies)
    .filter(policy => policy.type === 'model_access');
  const includeOrganizationBaseline =
    !defaultPolicy ||
    defaultPolicy.data.mode === 'all' ||
    groupPolicies.some(policy => policy.data.mode === 'all');
  const selectedPolicies = [defaultPolicy, ...groupPolicies].filter(isSelectedModelAccessPolicy);
  if (selectedPolicies.length === 0 && includeOrganizationBaseline) {
    return {
      ...organizationFields,
      requireModelInCurrentSnapshot: true,
      memberGrant: { mode: 'organization_baseline' },
    };
  }

  return {
    ...organizationFields,
    requireModelInCurrentSnapshot: true,
    memberGrant: {
      mode: 'selected',
      includeOrganizationBaseline,
      modelAllowList: new Set(
        selectedPolicies.flatMap(policy => policy.data.model_allow_list.map(normalizeModelId))
      ),
      providerAllowList: new Set(
        normalizeInferenceProviderIds(
          selectedPolicies.flatMap(policy => policy.data.provider_allow_list)
        )
      ),
    },
  };
}

export async function getEffectiveModelDecision(
  policy: EffectiveOrganizationModelPolicy,
  modelId: string,
  providerLookup: ProviderLookup = getProviderSlugsForModel
): Promise<EffectiveModelDecision> {
  const normalizedModelId = normalizeModelId(modelId);
  /** The refusal every organization-level rule returns, so its reason has one expression. */
  const organizationModelDenial = (): EffectiveModelDecision => ({
    allowed: false,
    denialSource: 'organization_model',
  });
  /**
   * The organization model list, checked before any provider is resolved and again in the
   * baseline. Only organizations with a stored allow list have to wait for a writer to add a new
   * model. Otherwise the baseline admits it unless explicitly denied.
   */
  const isOrganizationModelDenied = () =>
    policy.organizationModelAllowList
      ? !policy.organizationModelAllowList.has(normalizedModelId)
      : policy.organizationModelDenyList.includes(normalizedModelId);
  /** A model that no provider serves cannot be routed, whichever list admitted it. */
  const hasNoProvider = (providers: ReadonlySet<string> | undefined) => providers?.size === 0;
  // An unrestricted grant admits every model, and `evaluateEffectiveModelAccessPolicy`
  // only ever pairs it with `requireModelInCurrentSnapshot: false`. Neither the
  // exemption nor the pinned-provider lookup below can change that decision, because
  // the set the provider lookup pins is never empty: a public custom LLM declares at
  // least one inference provider. Resolving them per model is pure cost.
  if (policy.memberGrant.mode === 'unrestricted') {
    return { allowed: true };
  }
  if (await isModelRestrictionExempt(modelId, policy.customLlmGrantee)) {
    return { allowed: true };
  }
  if (policy.memberGrant.mode === 'organization_baseline' && isOrganizationModelDenied()) {
    return organizationModelDenial();
  }
  const pinnedProviders = await getModelInferenceProviders(modelId);
  const currentModelProviders =
    pinnedProviders ??
    (policy.requireModelInCurrentSnapshot ? await providerLookup(modelId) : undefined);
  if (hasNoProvider(currentModelProviders)) {
    return organizationModelDenial();
  }
  const organizationRoutes = policy.organizationProviderCeiling
    ? new Set(policy.organizationProviderCeiling)
    : undefined;

  const resolveModelProviders = async () =>
    currentModelProviders ?? (await providerLookup(modelId));

  async function decisionWithinOrganizationBaseline(): Promise<EffectiveModelDecision> {
    if (isOrganizationModelDenied()) {
      return organizationModelDenial();
    }
    if (!organizationRoutes) return { allowed: true };
    const modelProviders = await resolveModelProviders();
    if (hasNoProvider(modelProviders)) {
      return organizationModelDenial();
    }
    const eligibleProviderRoutes = getEligibleProviderRoutes(modelProviders, organizationRoutes);
    return eligibleProviderRoutes.size > 0
      ? { allowed: true, eligibleProviderRoutes }
      : { allowed: false, denialSource: 'organization_provider' };
  }

  if (policy.memberGrant.mode === 'organization_baseline') {
    return await decisionWithinOrganizationBaseline();
  }
  if (policy.memberGrant.modelAllowList.has(normalizedModelId)) {
    return { allowed: true };
  }
  if (policy.memberGrant.providerAllowList.size > 0) {
    // An empty provider set produces no eligible routes here, so the branch falls
    // through to the organization-baseline check or `no_grant` on purpose.
    const modelProviders = await resolveModelProviders();
    const memberProviders = policy.memberGrant.providerAllowList;
    const eligibleProviderRoutes = getEligibleProviderRoutes(modelProviders, memberProviders);
    if (eligibleProviderRoutes.size > 0) {
      if (policy.memberGrant.includeOrganizationBaseline) {
        const baselineDecision = await decisionWithinOrganizationBaseline();
        if (baselineDecision.allowed && !baselineDecision.eligibleProviderRoutes) {
          return baselineDecision;
        }
        baselineDecision.eligibleProviderRoutes?.forEach(provider =>
          eligibleProviderRoutes.add(provider)
        );
      }
      return { allowed: true, eligibleProviderRoutes };
    }
  }
  if (policy.memberGrant.includeOrganizationBaseline) {
    return await decisionWithinOrganizationBaseline();
  }
  return { allowed: false, denialSource: 'no_grant' };
}

/**
 * Whether `decision` admits a request served by one of the organization's provider keys sent
 * through Vercel that the provider allow-list cannot restrict, because the key's provider has no
 * OpenRouter slug. Such a key names a provider the organization configured itself, so only the
 * model restrictions and grants apply. Routing drops Vercel provider keys that the allow-list can
 * name but does not admit (see `isVercelUserByokProviderAllowed`). Catalog-mode direct BYOK keys
 * are decided per provider instead (see `isModelAllowedForProviderKey`).
 */
export function allowsInferenceProviderUserByok(decision: EffectiveModelDecision): boolean {
  return decision.allowed || decision.denialSource === 'organization_provider';
}

/**
 * Whether the policy admits `modelId` served by the organization's own key for `providerSlug`, as
 * a catalog-mode direct BYOK key serves it. The key's provider is the only route, whichever
 * providers the snapshot lists for the model, so provider allow-lists and grants are checked
 * against it alone. A policy that requires the model in the current snapshot still does.
 *
 * `providerSlug` may be the snapshot's own slug, which is stored verbatim, so it is
 * normalized here before it joins the canonical lookup set.
 */
export async function isModelAllowedForProviderKey(
  policy: EffectiveOrganizationModelPolicy,
  modelId: string,
  providerSlug: string,
  providerLookup: ProviderLookup = getProviderSlugsForModel
): Promise<boolean> {
  const canonicalProviderSlug = normalizeInferenceProviderId(providerSlug);
  const decision = await getEffectiveModelDecision(policy, modelId, async lookupModelId =>
    (await providerLookup(lookupModelId)).size > 0 ? new Set([canonicalProviderSlug]) : new Set()
  );
  return decision.allowed;
}

export async function isModelRouteAllowed(
  policy: EffectiveOrganizationModelPolicy,
  modelId: string,
  providerSlug: string,
  providerLookup: ProviderLookup = getProviderSlugsForModel
) {
  const decision = await getEffectiveModelDecision(policy, modelId, providerLookup);
  return (
    decision.allowed &&
    (!decision.eligibleProviderRoutes ||
      decision.eligibleProviderRoutes.has(normalizeInferenceProviderId(providerSlug)))
  );
}

/**
 * Resolve a member's effective model-access policy once. Callers that need to
 * evaluate many models for one member should call this a single time and then
 * loop with `getEffectiveModelDecision`, rather than re-resolving the policy
 * context (a read-only transaction plus several queries) per model.
 */
export async function resolveOrganizationMemberModelPolicy(params: {
  organizationId: string;
  kiloUserId: string;
  /** See `allowNonMember` on the member policy subject. */
  allowNonMember?: boolean;
  fromDb?: typeof db;
}): Promise<EffectiveOrganizationModelPolicy> {
  return evaluateEffectiveModelAccessPolicy(
    await getOrganizationGroupPolicyContext({
      organizationId: params.organizationId,
      subject: {
        type: 'member',
        kiloUserId: params.kiloUserId,
        allowNonMember: params.allowNonMember,
      },
      fromDb: params.fromDb,
    })
  );
}

/**
 * Resolve an organization's default (non-member-specific) effective
 * model-access policy once. See `resolveOrganizationMemberModelPolicy` for the
 * per-model looping guidance.
 */
export async function resolveOrganizationDefaultModelPolicy(params: {
  organizationId: string;
  fromDb?: typeof db;
}): Promise<EffectiveOrganizationModelPolicy> {
  return evaluateEffectiveModelAccessPolicy(
    await getOrganizationGroupPolicyContext({
      organizationId: params.organizationId,
      subject: { type: 'defaultAccess' },
      fromDb: params.fromDb,
    })
  );
}

/**
 * Resolve the providers of many models with one batched lookup, for callers that
 * evaluate the same policy across a catalog. The returned lookup matches
 * `getProviderSlugsForModel` for every requested id, including unknown ones.
 */
export async function getProviderLookupForModels(
  modelIds: readonly string[]
): Promise<ProviderLookup> {
  const providersByModel = await getProviderSlugsForModels(modelIds);
  const noProviders: ReadonlySet<string> = new Set();
  return async modelId => providersByModel.get(modelId) ?? noProviders;
}

export async function resolveOrganizationMemberModelDecision(params: {
  organizationId: string;
  kiloUserId: string;
  allowNonMember?: boolean;
  modelId: string;
  providerLookup?: ProviderLookup;
  fromDb?: typeof db;
}) {
  const policy = await resolveOrganizationMemberModelPolicy(params);
  return {
    policy,
    decision: await getEffectiveModelDecision(policy, params.modelId, params.providerLookup),
  };
}

export async function resolveOrganizationDefaultModelDecision(params: {
  organizationId: string;
  modelId: string;
  providerLookup?: ProviderLookup;
}) {
  const policy = await resolveOrganizationDefaultModelPolicy(params);
  return await getEffectiveModelDecision(policy, params.modelId, params.providerLookup);
}

/**
 * Whether an organization-owned integration may set `modelId` as its default,
 * per the organization's default model-access policy.
 *
 * A missing or soft-deleted organization is treated as allowed: the policy
 * context throws `NOT_FOUND` in that case, but integration model updates
 * historically skipped the policy check entirely when the organization row was
 * absent, and `updateModel` must return a `{ success }` result rather than
 * throwing.
 */
export async function isOrganizationModelUpdateAllowed(
  organizationId: string,
  modelId: string
): Promise<boolean> {
  try {
    const { allowed } = await resolveOrganizationDefaultModelDecision({ organizationId, modelId });
    return allowed;
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'NOT_FOUND') return true;
    throw error;
  }
}

export function normalizeModelAccessPolicy(
  policy: OrganizationGroupModelAccessPolicy
): OrganizationGroupModelAccessPolicy {
  if (policy.data.mode !== 'selected') return policy;
  return {
    type: 'model_access',
    data: {
      mode: 'selected',
      model_allow_list: [
        ...new Set(policy.data.model_allow_list.map(value => normalizeModelId(value.trim()))),
      ].sort(),
      provider_allow_list: normalizeInferenceProviderIds(policy.data.provider_allow_list).sort(),
    },
  };
}

export async function getModelAccessPolicyEditorData(organizationId: string) {
  const [[organization], [catalog]] = await Promise.all([
    db
      .select({ plan: organizations.plan })
      .from(organizations)
      .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
      .limit(1),
    db
      .select({ data: modelsByProvider.data })
      .from(modelsByProvider)
      .orderBy(desc(modelsByProvider.id))
      .limit(1),
  ]);
  if (!organization) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
  }
  if (organization.plan !== 'enterprise') {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: ORGANIZATION_GROUPS_ENTERPRISE_ONLY_MESSAGE,
    });
  }
  if (!catalog) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Model and provider catalog has not been synchronized.',
    });
  }
  return {
    policyType: 'model_access' as const,
    catalog: catalog.data,
  };
}

export async function inspectOrganizationMemberModelAccess(
  organizationId: string,
  kiloUserId: string
) {
  const policy = await resolveOrganizationMemberModelPolicy({ organizationId, kiloUserId });
  const { catalog } = await getModelAccessPolicyEditorData(organizationId);
  const names = new Map<string, string>();
  for (const provider of catalog.providers) {
    for (const model of provider.models) {
      if (model.endpoint && !names.has(model.slug)) names.set(model.slug, model.name);
    }
  }
  if (names.size === 0) return [];

  const providersByModel = await getProviderSlugsForModels([...names.keys()]);
  const noProviders: ReadonlySet<string> = new Set();
  const lookup: ProviderLookup = async modelId => providersByModel.get(modelId) ?? noProviders;
  const models = await Promise.all(
    [...names].map(async ([id, name]) => {
      const { allowed } = await getEffectiveModelDecision(policy, id, lookup);
      return { id, name, allowed };
    })
  );
  return models.sort(
    (a, b) =>
      Number(b.allowed) - Number(a.allowed) ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id)
  );
}
