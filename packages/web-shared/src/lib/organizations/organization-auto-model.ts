import type { Organization } from '@kilocode/db/schema';
import { KILO_AUTO_MODEL_NAMESPACE_PREFIX } from '@kilocode/app-shared/organizations/model-access';
import type { OrganizationAutoModelSettings } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { GatewayChatApiKind } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import {
  createAllowPredicateFromRestrictions,
  type ModelRestrictions,
  type ProviderLookup,
} from '@kilocode/web-shared/lib/model-allow.server';
import {
  getAllowedDirectByokCatalogModelIds,
  modelsServedByOrganizationInferenceProviderUserByok,
} from '@kilocode/web-shared/lib/ai-gateway/byok/organization-inference-provider-user-byok';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { isCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import {
  formatDirectByokModelId,
  getByokPrivateProviders,
  getDirectByokCatalogModelId,
  getDirectByokKeyLabel,
  getDirectByokModel,
  getDirectByokModelChatApis,
  servesModelInCatalogMode,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import {
  getEnabledByokProviders,
  type EnabledByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { isByokPrivateModelId } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider';
import { readDb, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  KILO_AUTO_BALANCED_MODEL,
  ORG_AUTO_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { isReleaseToggleEnabled } from '@kilocode/web-shared/lib/posthog-feature-flags';
import { TRPCError } from '@trpc/server';
import {
  getOrganizationGroupPolicyContext,
  type OrganizationGroupPolicyContext,
} from '@kilocode/web-shared/lib/organizations/organization-group-policy-context.server';
import {
  getEnforcedModelAllowList,
  hasEnforcedModelRestrictions,
} from '@kilocode/web-shared/lib/organizations/organization-model-allow-list';
import {
  evaluateEffectiveModelAccessPolicy,
  getEffectiveModelDecision,
  type EffectiveOrganizationModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
export {
  getOrganizationAutoRoute,
  hasOrganizationAutoRoute,
  isOrganizationAutoTargetModel,
  MAX_ORGANIZATION_AUTO_ROUTES,
} from '@kilocode/web-shared/lib/organizations/organization-auto-model-shared';
import {
  hasActiveOrganizationModelPolicy,
  isOrganizationAutoTargetModel,
  organizationCustomRouterTargetReference,
} from '@kilocode/web-shared/lib/organizations/organization-auto-model-shared';
import { ORGANIZATION_AUTO_MODEL_FLAG } from '@kilocode/app-shared/feature-flags';
import {
  isCustomRouterModelId,
  ORG_CUSTOM_ROUTER_MODEL_PREFIX,
} from '@kilocode/auto-routing-contracts';
import {
  findCustomRouter,
  listCustomRouters,
} from '@kilocode/web-shared/lib/ai-gateway/custom-routers';
import {
  getProviderSlugsForModel,
  getProviderSlugsForModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';

type OrganizationAutoPolicyOrganization = Pick<Organization, 'id' | 'plan' | 'settings'>;

/** The connection the auto-target checks read through: an open transaction, or a replica read. */
export type OrganizationAutoRead = { tx: DrizzleTransaction } | { fromDb: typeof readDb };

type Preloaded<T> = { ok: true; value: T } | { ok: false };

type OrganizationAutoCatalog = Awaited<ReturnType<typeof getEnhancedOpenRouterModels>>;

export type OrganizationAutoTargetValidationContext = {
  organizationId: string;
  catalog: Preloaded<OrganizationAutoCatalog>;
  catalogById: Map<string, string>;
  enabledKeys: Preloaded<EnabledByokProvider[]>;
  customRouterSlugs: Preloaded<ReadonlySet<string>>;
  policyContext: Preloaded<OrganizationGroupPolicyContext>;
  providerSlugs: Map<string, ReadonlySet<string>>;
  providerSlugsQueried: Set<string>;
  inferenceProviderByokModels: Map<string, boolean>;
  fallbackCatalog?: Promise<Preloaded<OrganizationAutoCatalog>>;
  fallbackEnabledKeys?: Promise<EnabledByokProvider[]>;
  fallbackCustomRouters: Map<string, Promise<boolean>>;
  fallbackProviderSlugs: Map<string, Promise<ReadonlySet<string>>>;
  fallbackInferenceProviderByokModels: Map<string, Promise<boolean>>;
  resolvedPolicies: WeakMap<object, Map<string, Promise<EffectiveOrganizationModelPolicy>>>;
  allowedDirectByokCatalogModelIds: WeakMap<
    EffectiveOrganizationModelPolicy,
    Promise<ReadonlySet<string>>
  >;
  txFresh?: {
    tx: DrizzleTransaction;
    enabledKeys?: Promise<EnabledByokProvider[]>;
    customRouterSlugs?: Promise<ReadonlySet<string>>;
    policyContext?: Promise<OrganizationGroupPolicyContext>;
  };
};

function connectionOf(read: OrganizationAutoRead) {
  return 'tx' in read ? read.tx : read.fromDb;
}

function modelCacheKeys(modelId: string): string[] {
  const trimmed = modelId.trim();
  if (!trimmed) return [];
  // Keep variant suffixes intact: a cached base model must never answer a lookup for a variant
  // such as `openai/gpt-4o:free`, which can have a different provider set and BYOK coverage.
  return [...new Set([modelId, trimmed, trimmed.toLowerCase()])];
}

function freshTxState(
  context: OrganizationAutoTargetValidationContext | undefined,
  read: OrganizationAutoRead | undefined
) {
  if (!context || !read || !('tx' in read)) return undefined;
  if (context.txFresh?.tx !== read.tx) {
    context.txFresh = { tx: read.tx };
  }
  return context.txFresh;
}

function scopedContext(
  context: OrganizationAutoTargetValidationContext | undefined,
  organizationId: string
): OrganizationAutoTargetValidationContext | undefined {
  return context && context.organizationId === organizationId ? context : undefined;
}

async function preloadResult<T>(promise: Promise<T>): Promise<Preloaded<T>> {
  try {
    return { ok: true, value: await promise };
  } catch {
    return { ok: false };
  }
}

/**
 * Preloads the read-only lookups an auto-target validation needs so callers can validate many
 * targets against one request-scoped snapshot. Lookups for targets absent from the preloaded
 * snapshot fall back to the caller's connection and are memoized on this context.
 */
export async function preloadOrganizationAutoTargetValidationContext(params: {
  organizationId: string;
  read?: OrganizationAutoRead;
  targetModelIds?: readonly string[];
  /**
   * When false, only provider-slug lookups are preloaded. Callers that only validate a default
   * model through `getOrganizationAutoTargetProviderLookup` avoid the catalog, BYOK, custom router,
   * policy, and inference-provider BYOK queries.
   */
  includeAutoTargetLookups?: boolean;
}): Promise<OrganizationAutoTargetValidationContext> {
  const read = params.read ?? { fromDb: readDb };
  const connection = connectionOf(read);
  const includeAutoTargetLookups = params.includeAutoTargetLookups ?? true;
  const [catalog, enabledKeys, routers, policyContext] = includeAutoTargetLookups
    ? await Promise.all([
        preloadResult(
          getEnhancedOpenRouterModels({
            countryCode: null,
            fromDb: params.read && 'fromDb' in params.read ? params.read.fromDb : undefined,
          })
        ),
        preloadResult(
          getEnabledByokProviders(connection, {
            type: 'organization',
            id: params.organizationId,
          })
        ),
        preloadResult(listCustomRouters([{ type: 'org', id: params.organizationId }], connection)),
        preloadResult(
          getOrganizationGroupPolicyContext({
            organizationId: params.organizationId,
            subject: { type: 'defaultAccess' },
            ...read,
          })
        ),
      ])
    : [
        { ok: false } as Preloaded<OrganizationAutoCatalog>,
        { ok: false } as Preloaded<EnabledByokProvider[]>,
        { ok: false } as Preloaded<Awaited<ReturnType<typeof listCustomRouters>>>,
        { ok: false } as Preloaded<OrganizationGroupPolicyContext>,
      ];

  const catalogById = new Map<string, string>();
  if (catalog.ok) {
    for (const model of catalog.value.data) {
      catalogById.set(model.id.toLowerCase(), model.id);
    }
  }

  const candidateKeys = new Set<string>();
  for (const target of params.targetModelIds ?? []) {
    if (!target.trim()) continue;
    for (const key of modelCacheKeys(target)) candidateKeys.add(key);
    const canonical = catalogById.get(target.trim().toLowerCase());
    if (canonical) {
      for (const key of modelCacheKeys(canonical)) candidateKeys.add(key);
    }
  }
  const candidateIds = [...candidateKeys];
  const [providerSlugsById, servedModels] = await Promise.all([
    candidateIds.length === 0
      ? Promise.resolve<Preloaded<ReadonlyMap<string, ReadonlySet<string>>>>({
          ok: true,
          value: new Map<string, ReadonlySet<string>>(),
        })
      : preloadResult(getProviderSlugsForModels(candidateIds)),
    candidateIds.length === 0 || !includeAutoTargetLookups
      ? Promise.resolve<Preloaded<string[]>>({ ok: false })
      : preloadResult(
          modelsServedByOrganizationInferenceProviderUserByok(params.organizationId, candidateIds)
        ),
  ]);

  const context: OrganizationAutoTargetValidationContext = {
    organizationId: params.organizationId,
    catalog,
    catalogById,
    enabledKeys,
    customRouterSlugs: routers.ok
      ? { ok: true, value: new Set(routers.value.map(router => router.slug)) }
      : { ok: false },
    policyContext,
    providerSlugs: new Map(),
    providerSlugsQueried: new Set(),
    inferenceProviderByokModels: new Map(),
    fallbackCustomRouters: new Map(),
    fallbackProviderSlugs: new Map(),
    fallbackInferenceProviderByokModels: new Map(),
    resolvedPolicies: new WeakMap(),
    allowedDirectByokCatalogModelIds: new WeakMap(),
  };

  if (providerSlugsById.ok) {
    for (const key of candidateIds) {
      context.providerSlugsQueried.add(key);
      context.providerSlugs.set(key, providerSlugsById.value.get(key) ?? new Set());
    }
  }
  if (servedModels.ok) {
    const served = new Set(servedModels.value);
    for (const key of candidateIds) {
      context.inferenceProviderByokModels.set(key, served.has(key));
    }
  }
  return context;
}

export function getOrganizationAutoTargetProviderLookup(
  organizationId: string,
  context: OrganizationAutoTargetValidationContext | undefined
): ProviderLookup {
  const scoped = scopedContext(context, organizationId);
  if (!scoped) return getProviderSlugsForModel;
  return async modelId => {
    for (const key of modelCacheKeys(modelId)) {
      if (scoped.providerSlugsQueried.has(key)) {
        return scoped.providerSlugs.get(key) ?? new Set();
      }
    }
    let pending = scoped.fallbackProviderSlugs.get(modelId);
    if (!pending) {
      pending = getProviderSlugsForModel(modelId);
      scoped.fallbackProviderSlugs.set(modelId, pending);
    }
    return pending;
  };
}

export const DEFAULT_ORGANIZATION_AUTO_MODEL_SETTINGS: OrganizationAutoModelSettings = {
  routes: {},
  fallback_model: KILO_AUTO_BALANCED_MODEL.id,
};

export function isOrganizationAutoEligible(organization: Pick<Organization, 'plan'>): boolean {
  return hasEnforcedModelRestrictions(organization);
}

// The rollout is actor-scoped so flagged admins can configure eligible organizations early.
export async function assertOrganizationAutoWriteEnabled(userId: string): Promise<void> {
  if (
    process.env.NODE_ENV !== 'development' &&
    !(await isReleaseToggleEnabled(ORGANIZATION_AUTO_MODEL_FLAG, userId))
  ) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Organization Auto configuration is not available',
    });
  }
}

export function assertOrganizationAutoEligible(organization: Pick<Organization, 'plan'>): void {
  if (!isOrganizationAutoEligible(organization)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Organization Auto is only available for Enterprise organizations.',
    });
  }
}

export function isOrganizationAutoConfigured(organization: Organization): boolean {
  return isOrganizationAutoEligible(organization) && !!organization.settings.org_auto_model;
}

export function isOrganizationAutoEnabled(organization: Organization): boolean {
  return (
    isOrganizationAutoConfigured(organization) &&
    organization.settings.default_model === ORG_AUTO_MODEL.id
  );
}

export function getOrganizationAutoSettings(
  organization: Organization
): OrganizationAutoModelSettings | undefined {
  return organization.settings.org_auto_model;
}

async function loadDefaultModelPolicy(
  organization: OrganizationAutoPolicyOrganization,
  read: OrganizationAutoRead,
  context?: OrganizationAutoTargetValidationContext,
  fresh?: { policyContext?: Promise<OrganizationGroupPolicyContext> }
): Promise<EffectiveOrganizationModelPolicy> {
  let policyContext: OrganizationGroupPolicyContext;
  if (fresh) {
    fresh.policyContext ??= getOrganizationGroupPolicyContext({
      organizationId: organization.id,
      subject: { type: 'defaultAccess' },
      ...read,
    });
    policyContext = await fresh.policyContext;
  } else if (context?.policyContext.ok === true) {
    policyContext = context.policyContext.value;
  } else {
    policyContext = await getOrganizationGroupPolicyContext({
      organizationId: organization.id,
      subject: { type: 'defaultAccess' },
      ...read,
    });
  }
  return evaluateEffectiveModelAccessPolicy({
    ...policyContext,
    organization: {
      ...policyContext.organization,
      plan: organization.plan,
      settings: organization.settings,
    },
  });
}

/** The organization's default model access policy, using the organization settings being validated. */
async function resolveDefaultModelPolicy(
  organization: OrganizationAutoPolicyOrganization,
  read: OrganizationAutoRead,
  context?: OrganizationAutoTargetValidationContext
): Promise<EffectiveOrganizationModelPolicy> {
  const scoped = scopedContext(context, organization.id);
  if (!scoped || !organization.settings || typeof organization.settings !== 'object') {
    return loadDefaultModelPolicy(organization, read, scoped);
  }
  let byPlan = scoped.resolvedPolicies.get(organization.settings);
  if (!byPlan) {
    byPlan = new Map();
    scoped.resolvedPolicies.set(organization.settings, byPlan);
  }
  let pending = byPlan.get(organization.plan);
  if (!pending) {
    pending = loadDefaultModelPolicy(organization, read, scoped, freshTxState(scoped, read));
    byPlan.set(organization.plan, pending);
  }
  return pending;
}

async function loadEnabledKeysForValidation(
  organizationId: string,
  read: OrganizationAutoRead,
  context?: OrganizationAutoTargetValidationContext
): Promise<EnabledByokProvider[]> {
  const connection = connectionOf(read);
  if (!context) {
    return getEnabledByokProviders(connection, { type: 'organization', id: organizationId });
  }
  const fresh = freshTxState(context, read);
  if (fresh) {
    fresh.enabledKeys ??= getEnabledByokProviders(connection, {
      type: 'organization',
      id: organizationId,
    });
    return fresh.enabledKeys;
  }
  if (context.enabledKeys.ok) return context.enabledKeys.value;
  context.fallbackEnabledKeys ??= getEnabledByokProviders(connection, {
    type: 'organization',
    id: organizationId,
  });
  return context.fallbackEnabledKeys;
}

async function loadFreshEnabledKeys(
  organizationId: string,
  read: OrganizationAutoRead,
  context?: OrganizationAutoTargetValidationContext
): Promise<EnabledByokProvider[]> {
  const connection = connectionOf(read);
  if (!context) {
    return getEnabledByokProviders(connection, { type: 'organization', id: organizationId });
  }
  const fresh = freshTxState(context, read);
  if (fresh) {
    fresh.enabledKeys ??= getEnabledByokProviders(connection, {
      type: 'organization',
      id: organizationId,
    });
    return fresh.enabledKeys;
  }
  context.fallbackEnabledKeys ??= getEnabledByokProviders(connection, {
    type: 'organization',
    id: organizationId,
  });
  return context.fallbackEnabledKeys;
}

async function hasOrganizationCustomRouter(
  organizationId: string,
  slug: string,
  read: OrganizationAutoRead,
  context?: OrganizationAutoTargetValidationContext
): Promise<boolean> {
  const connection = connectionOf(read);
  if (!context) {
    return (await findCustomRouter({ type: 'org', id: organizationId }, slug, connection)) !== null;
  }
  const preloadedHit = context.customRouterSlugs.ok && context.customRouterSlugs.value.has(slug);
  if (!preloadedHit) {
    let pending = context.fallbackCustomRouters.get(slug);
    if (!pending) {
      pending = findCustomRouter({ type: 'org', id: organizationId }, slug, connection).then(
        router => router !== null
      );
      context.fallbackCustomRouters.set(slug, pending);
    }
    return pending;
  }
  const fresh = freshTxState(context, read);
  if (fresh) {
    fresh.customRouterSlugs ??= listCustomRouters(
      [{ type: 'org', id: organizationId }],
      fresh.tx
    ).then(routers => new Set(routers.map(router => router.slug)));
    return (await fresh.customRouterSlugs).has(slug);
  }
  return true;
}

async function getAllowedDirectByokCatalogModelIdsForValidation(
  organizationId: string,
  policy: EffectiveOrganizationModelPolicy,
  context?: OrganizationAutoTargetValidationContext
): Promise<ReadonlySet<string>> {
  if (!context) return getAllowedDirectByokCatalogModelIds(organizationId, policy);
  let pending = context.allowedDirectByokCatalogModelIds.get(policy);
  if (!pending) {
    pending = getAllowedDirectByokCatalogModelIds(organizationId, policy);
    context.allowedDirectByokCatalogModelIds.set(policy, pending);
  }
  return pending;
}

async function isServedByInferenceProviderUserByok(
  organizationId: string,
  modelId: string,
  context?: OrganizationAutoTargetValidationContext
): Promise<boolean> {
  if (!context) {
    return (
      (await modelsServedByOrganizationInferenceProviderUserByok(organizationId, [modelId]))
        .length > 0
    );
  }
  for (const key of modelCacheKeys(modelId)) {
    const preloaded = context.inferenceProviderByokModels.get(key);
    if (preloaded !== undefined) return preloaded;
  }
  let pending = context.fallbackInferenceProviderByokModels.get(modelId);
  if (!pending) {
    pending = modelsServedByOrganizationInferenceProviderUserByok(organizationId, [modelId]).then(
      served => served.length > 0
    );
    context.fallbackInferenceProviderByokModels.set(modelId, pending);
  }
  return pending;
}

async function loadCatalogForValidation(optionsRead?: OrganizationAutoRead) {
  return preloadResult(
    getEnhancedOpenRouterModels({
      countryCode: null,
      fromDb: optionsRead && 'fromDb' in optionsRead ? optionsRead.fromDb : undefined,
    })
  );
}

type CatalogModelLookup = { ok: true; modelId: string | null } | { ok: false };

async function findCatalogModelId(
  rawModelId: string,
  read: OrganizationAutoRead | undefined,
  context?: OrganizationAutoTargetValidationContext
): Promise<CatalogModelLookup> {
  if (context) {
    if (context.catalog.ok) {
      return { ok: true, modelId: context.catalogById.get(rawModelId) ?? null };
    }
    context.fallbackCatalog ??= loadCatalogForValidation(read);
    const fallback = await context.fallbackCatalog;
    if (!fallback.ok) return { ok: false };
    return {
      ok: true,
      modelId: fallback.value.data.find(model => model.id.toLowerCase() === rawModelId)?.id ?? null,
    };
  }
  const loaded = await loadCatalogForValidation(read);
  if (!loaded.ok) return { ok: false };
  return {
    ok: true,
    modelId: loaded.value.data.find(model => model.id.toLowerCase() === rawModelId)?.id ?? null,
  };
}

/**
 * Like requests and the organization model list, the provider allow-list does not exclude a model
 * that the default model access policy explicitly grants, that a catalog-mode direct BYOK key
 * serves when the policy admits the key's provider (see `getAllowedDirectByokCatalogModelIds`), or
 * that a provider key exempt from the allow-list serves (see `allowsInferenceProviderUserByok`).
 */
async function isAllowedAutoTarget(
  organization: OrganizationAutoPolicyOrganization,
  restrictions: ModelRestrictions,
  modelId: string,
  read: OrganizationAutoRead,
  context?: OrganizationAutoTargetValidationContext
): Promise<boolean> {
  const scoped = scopedContext(context, organization.id);
  const providerLookup = scoped
    ? getOrganizationAutoTargetProviderLookup(organization.id, scoped)
    : undefined;
  if (await createAllowPredicateFromRestrictions(restrictions, providerLookup)(modelId))
    return true;
  if (!restrictions.providerAllowList) return false;
  const policy = await resolveDefaultModelPolicy(organization, read, scoped);
  if ((await getEffectiveModelDecision(policy, modelId, providerLookup)).allowed) return true;
  if (
    (await getAllowedDirectByokCatalogModelIdsForValidation(organization.id, policy, scoped)).has(
      modelId
    )
  )
    return true;
  const isAllowedWithoutProviderAllowList = createAllowPredicateFromRestrictions(
    {
      ...restrictions,
      providerAllowList: undefined,
    },
    providerLookup
  );
  return (
    (await isAllowedWithoutProviderAllowList(modelId)) &&
    (await isServedByInferenceProviderUserByok(organization.id, modelId, scoped))
  );
}

export type OrganizationAutoTargetValidationResult =
  | { kind: 'ok'; modelId: string }
  | { kind: 'error'; message: string };

export async function validateOrganizationAutoTarget(
  organization: OrganizationAutoPolicyOrganization,
  targetModelId: string,
  options: {
    apiKind?: GatewayChatApiKind;
    read?: OrganizationAutoRead;
    context?: OrganizationAutoTargetValidationContext;
  } = {}
): Promise<OrganizationAutoTargetValidationResult> {
  const read = options.read ?? { fromDb: readDb };
  const context = scopedContext(options.context, organization.id);
  const rawModelId = targetModelId.trim().toLowerCase();
  const normalizedModelId = normalizeModelId(rawModelId);

  if (!rawModelId) {
    return { kind: 'error', message: 'Organization Auto route target is required.' };
  }

  if (normalizedModelId.endsWith('/*')) {
    return {
      kind: 'error',
      message: `Organization Auto route target '${targetModelId}' is not a concrete model identifier.`,
    };
  }

  if (normalizedModelId === ORG_AUTO_MODEL.id) {
    return { kind: 'error', message: 'Organization Auto cannot target itself.' };
  }

  if (await isCustomLlm(rawModelId)) {
    return {
      kind: 'error',
      message: `Organization Auto route target '${targetModelId}' must be a Kilo-hosted model, supported auto tier, or organization-owned BYOK model.`,
    };
  }

  if (isCustomRouterModelId(rawModelId)) {
    const reference = organizationCustomRouterTargetReference(rawModelId);
    if (!reference) {
      return {
        kind: 'error',
        message: `Organization Auto route target '${targetModelId}' must be one of this organization's custom routers (${ORG_CUSTOM_ROUTER_MODEL_PREFIX}<slug>).`,
      };
    }
    if (!(await hasOrganizationCustomRouter(organization.id, reference.slug, read, context))) {
      return {
        kind: 'error',
        message: `Organization Auto route target '${targetModelId}' is not a custom router of this organization.`,
      };
    }
    return { kind: 'ok', modelId: rawModelId };
  }

  const fresh = freshTxState(context, read);
  const usesPreloadedEnabledKeys = !!context && !fresh && context.enabledKeys.ok;
  let enabledKeys: Promise<EnabledByokProvider[]> | undefined;
  const loadEnabledKeys = () =>
    (enabledKeys ??= loadEnabledKeysForValidation(organization.id, read, context));
  const isPrivateProviderTarget = isByokPrivateModelId(rawModelId);
  // Only the organization's keys know its private providers, whose model ids nobody else can use.
  let directByokTarget = await getDirectByokModel(
    rawModelId,
    isPrivateProviderTarget ? getByokPrivateProviders(await loadEnabledKeys()) : undefined
  );
  if (!directByokTarget && isPrivateProviderTarget && usesPreloadedEnabledKeys) {
    directByokTarget = await getDirectByokModel(
      rawModelId,
      getByokPrivateProviders(await loadFreshEnabledKeys(organization.id, read, context))
    );
  }
  if (directByokTarget) {
    let keys = await loadEnabledKeys();
    let key = keys.find(candidate => candidate.providerId === directByokTarget.provider.id);
    if (!key && usesPreloadedEnabledKeys) {
      keys = await loadFreshEnabledKeys(organization.id, read, context);
      key = keys.find(candidate => candidate.providerId === directByokTarget.provider.id);
    }
    if (!key) {
      return {
        kind: 'error',
        message: `Organization Auto route target '${targetModelId}' is unavailable because this organization does not have an enabled BYOK credential for ${directByokTarget.provider.id}.`,
      };
    }
    if (
      options.apiKind &&
      !getDirectByokModelChatApis(directByokTarget.provider, directByokTarget.model).includes(
        options.apiKind
      )
    ) {
      return {
        kind: 'error',
        message: `Organization Auto route target '${targetModelId}' does not support the ${options.apiKind} API.`,
      };
    }
    // A catalog-mode key serves the model only under its catalog id, which organization model and
    // provider policies cover, so a stored bespoke target resolves to that id.
    if (servesModelInCatalogMode(key, directByokTarget.provider, directByokTarget.model)) {
      const catalogModelId = await getDirectByokCatalogModelId(directByokTarget.model);
      if (!catalogModelId) {
        return {
          kind: 'error',
          message: `Organization Auto route target '${targetModelId}' is unavailable because this organization's ${getDirectByokKeyLabel(directByokTarget.provider)} uses Kilo catalog model IDs and this model has no catalog ID.`,
        };
      }
      return validateOrganizationAutoTarget(organization, catalogModelId, options);
    }
    return {
      kind: 'ok',
      modelId: formatDirectByokModelId(directByokTarget.provider, directByokTarget.model),
    };
  }
  if (isPrivateProviderTarget) {
    return {
      kind: 'error',
      message: `Organization Auto route target '${targetModelId}' is unavailable because no enabled private provider of this organization serves it.`,
    };
  }

  const restrictionsEnabled = hasEnforcedModelRestrictions(organization);
  const restrictions = {
    requireModelInCurrentSnapshot: restrictionsEnabled,
    providerAllowList: restrictionsEnabled ? organization.settings.provider_allow_list : undefined,
    modelDenyList: restrictionsEnabled ? (organization.settings.model_deny_list ?? []) : [],
    modelAllowList: getEnforcedModelAllowList(organization),
  };

  if (normalizedModelId.startsWith(KILO_AUTO_MODEL_NAMESPACE_PREFIX)) {
    if (!isOrganizationAutoTargetModel(normalizedModelId)) {
      return {
        kind: 'error',
        message: `Organization Auto route target '${targetModelId}' is not a supported auto tier.`,
      };
    }

    if (restrictionsEnabled && hasActiveOrganizationModelPolicy(organization.settings)) {
      return {
        kind: 'error',
        message: `Organization Auto route target '${targetModelId}' cannot use an auto tier while the organization has an active model policy. Choose a concrete allowed model instead.`,
      };
    }

    return { kind: 'ok', modelId: normalizedModelId };
  }

  // The catalog's model-stats snapshot follows the seam only when the caller names one: a
  // transaction caller reads the primary, and a replica read sends the snapshot to that replica.
  // A caller that names no seam keeps the catalog's documented primary default.
  const catalogLookup = await findCatalogModelId(rawModelId, options.read, context);
  if (!catalogLookup.ok) {
    return {
      kind: 'error',
      message:
        'Organization Auto could not validate this route target against the current model catalog.',
    };
  }
  const catalogModelId = catalogLookup.modelId;
  if (!catalogModelId) {
    return {
      kind: 'error',
      message: `Organization Auto route target '${targetModelId}' is unavailable.`,
    };
  }

  if (!(await isAllowedAutoTarget(organization, restrictions, catalogModelId, read, context))) {
    return {
      kind: 'error',
      message: `Organization Auto route target '${targetModelId}' is not allowed by the organization's model policy.`,
    };
  }

  return { kind: 'ok', modelId: catalogModelId };
}
