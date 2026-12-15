import type { Organization } from '@kilocode/db/schema';
import type { OrganizationAutoModelSettings } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { GatewayChatApiKind } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import {
  createAllowPredicateFromRestrictions,
  type ModelRestrictions,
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
import { getOrganizationGroupPolicyContext } from '@kilocode/web-shared/lib/organizations/organization-group-policy-context.server';
import { getEnforcedModelAllowList } from '@kilocode/web-shared/lib/organizations/organization-model-allow-list';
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
import { findCustomRouter } from '@kilocode/web-shared/lib/ai-gateway/custom-routers';

type OrganizationAutoPolicyOrganization = Pick<Organization, 'id' | 'plan' | 'settings'>;

/** The connection the auto-target checks read through: an open transaction, or a replica read. */
export type OrganizationAutoRead = { tx: DrizzleTransaction } | { fromDb: typeof readDb };

export const DEFAULT_ORGANIZATION_AUTO_MODEL_SETTINGS: OrganizationAutoModelSettings = {
  routes: {},
  fallback_model: KILO_AUTO_BALANCED_MODEL.id,
};

export function isOrganizationAutoEligible(organization: Pick<Organization, 'plan'>): boolean {
  return organization.plan === 'enterprise';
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

/** The organization's default model access policy, using the organization settings being validated. */
async function resolveDefaultModelPolicy(
  organization: OrganizationAutoPolicyOrganization,
  read: OrganizationAutoRead
): Promise<EffectiveOrganizationModelPolicy> {
  const context = await getOrganizationGroupPolicyContext({
    organizationId: organization.id,
    subject: { type: 'defaultAccess' },
    ...read,
  });
  return evaluateEffectiveModelAccessPolicy({
    ...context,
    organization: {
      ...context.organization,
      plan: organization.plan,
      settings: organization.settings,
    },
  });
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
  read: OrganizationAutoRead
): Promise<boolean> {
  if (await createAllowPredicateFromRestrictions(restrictions)(modelId)) return true;
  if (!restrictions.providerAllowList) return false;
  const policy = await resolveDefaultModelPolicy(organization, read);
  if ((await getEffectiveModelDecision(policy, modelId)).allowed) return true;
  if ((await getAllowedDirectByokCatalogModelIds(organization.id, policy)).has(modelId))
    return true;
  const isAllowedWithoutProviderAllowList = createAllowPredicateFromRestrictions({
    ...restrictions,
    providerAllowList: undefined,
  });
  return (
    (await isAllowedWithoutProviderAllowList(modelId)) &&
    (await modelsServedByOrganizationInferenceProviderUserByok(organization.id, [modelId])).length >
      0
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
  } = {}
): Promise<OrganizationAutoTargetValidationResult> {
  const read = options.read ?? { fromDb: readDb };
  const connection = 'tx' in read ? read.tx : read.fromDb;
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
    const router = await findCustomRouter(
      { type: 'org', id: organization.id },
      reference.slug,
      connection
    );
    if (!router) {
      return {
        kind: 'error',
        message: `Organization Auto route target '${targetModelId}' is not a custom router of this organization.`,
      };
    }
    return { kind: 'ok', modelId: rawModelId };
  }

  let enabledKeys: Promise<EnabledByokProvider[]> | undefined;
  const loadEnabledKeys = () =>
    (enabledKeys ??= getEnabledByokProviders(connection, {
      type: 'organization',
      id: organization.id,
    }));
  const isPrivateProviderTarget = isByokPrivateModelId(rawModelId);
  // Only the organization's keys know its private providers, whose model ids nobody else can use.
  const directByokTarget = await getDirectByokModel(
    rawModelId,
    isPrivateProviderTarget ? getByokPrivateProviders(await loadEnabledKeys()) : undefined
  );
  if (directByokTarget) {
    const key = (await loadEnabledKeys()).find(
      candidate => candidate.providerId === directByokTarget.provider.id
    );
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

  if (normalizedModelId.startsWith('kilo-auto/')) {
    if (!isOrganizationAutoTargetModel(normalizedModelId)) {
      return {
        kind: 'error',
        message: `Organization Auto route target '${targetModelId}' is not a supported auto tier.`,
      };
    }

    if (
      organization.plan === 'enterprise' &&
      hasActiveOrganizationModelPolicy(organization.settings)
    ) {
      return {
        kind: 'error',
        message: `Organization Auto route target '${targetModelId}' cannot use an auto tier while the organization has an active model policy. Choose a concrete allowed model instead.`,
      };
    }

    return { kind: 'ok', modelId: normalizedModelId };
  }

  let models;
  try {
    // The catalog's model-stats snapshot follows the seam only when the caller names one: a
    // transaction caller reads the primary, and a replica read sends the snapshot to that replica.
    // A caller that names no seam keeps the catalog's documented primary default.
    models = await getEnhancedOpenRouterModels({
      countryCode: null,
      fromDb: options.read && 'fromDb' in options.read ? options.read.fromDb : undefined,
    });
  } catch {
    return {
      kind: 'error',
      message:
        'Organization Auto could not validate this route target against the current model catalog.',
    };
  }
  const catalogModel = models.data.find(model => model.id.toLowerCase() === rawModelId);
  if (!catalogModel) {
    return {
      kind: 'error',
      message: `Organization Auto route target '${targetModelId}' is unavailable.`,
    };
  }

  const enterprise = organization.plan === 'enterprise';
  const modelAllowList = getEnforcedModelAllowList(organization);
  const restrictions: ModelRestrictions = {
    requireModelInCurrentSnapshot: enterprise,
    providerAllowList: enterprise ? organization.settings.provider_allow_list : undefined,
    modelAllowList,
    modelDenyList:
      enterprise && !modelAllowList ? (organization.settings.model_deny_list ?? []) : [],
  };
  if (!(await isAllowedAutoTarget(organization, restrictions, catalogModel.id, read))) {
    return {
      kind: 'error',
      message: `Organization Auto route target '${targetModelId}' is not allowed by the organization's model policy.`,
    };
  }

  return { kind: 'ok', modelId: catalogModel.id };
}
