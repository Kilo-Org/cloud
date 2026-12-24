import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import {
  getOrganizationById,
  mutateOrganizationSettings,
  setOrganizationRecommendationsDigestEnabled,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { organizations, type Organization } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-types';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationBillingMutationProcedure,
  organizationAdminMutationProcedure,
  organizationMemberProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  listAvailableModelsProcedure,
  loadAvailableModelsForOrganization,
} from '@kilocode/web-shared/routers/organizations/organization-available-models-procedure';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import type { AuditDataCollectionTag } from '@kilocode/app-shared/organizations';
import {
  modelAllowListChanges,
  modelSelectionFromSettings,
} from '@kilocode/app-shared/organizations/model-access';
import {
  KILO_ORGANIZATION_ID,
  MODE_SLUG_MAX_LENGTH,
  MODE_SLUG_PATTERN,
} from '@kilocode/app-shared/organizations';
import { createAllowPredicateFromRestrictions } from '@kilocode/web-shared/lib/model-allow.server';
import { getAvailableModelsForOrganization } from '@kilocode/web-shared/lib/organizations/organization-models';
import { readModelAllowList } from '@kilocode/web-shared/lib/organizations/organization-model-allow-list';
import { bumpOrganizationGroupPolicyRevision } from '@kilocode/web-shared/lib/organizations/organization-groups';
import { getEffectiveModelRestrictions } from '@/lib/organizations/model-restrictions';
import {
  computeModelAllowList,
  inheritedModelSettings,
  modelAccessListsForUpdate,
  modelDenyListForUpdateWithoutCatalog,
  pinnedModelLists,
  settingsWithModelLists,
  type ModelAccessRequest,
  readModelCatalogForEdit,
} from '@/lib/organizations/model-allow-list';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { getModelsByProviderSnapshot } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server';
import { computeProvidersAndModelsSummary } from '@/lib/organizations/providers-and-models-summary';
import { normalizeInferenceProviderIds } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { invalidateOrganizationEntitlementCache } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import {
  MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS,
  OrganizationBrowserAllowedOriginSchema,
  OrganizationBrowserControlSchema,
  OrganizationDataRegionSchema,
  OrganizationLocalSessionSyncSchema,
  normalizeOrganizationBrowserOrigin,
} from '@kilocode/db/schema-types';
import {
  resolveOrganizationBrowserPolicy,
  type OrganizationBrowserPolicy,
} from '@/lib/organizations/browser-policy';
import { isLocalSessionSyncPolicyAvailable } from '@/lib/organizations/local-session-sync-policy';
import { toClientOrganizationSettings } from '@/lib/organizations/client-organization';
import { ORGANIZATION_DATA_REGION_NAMES } from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import { ORG_AUTO_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { getModelGateways } from '@kilocode/web-shared/lib/ai-gateway/providers/model-gateway-availability';
import { byokOnlyProviderRulesFor } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';
import { getByokOnlyProvidersConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';
import { isNonTrialEnterpriseOrganization } from '@kilocode/web-shared/lib/organizations/non-trial-enterprise';
import {
  DEFAULT_ORGANIZATION_AUTO_MODEL_SETTINGS,
  MAX_ORGANIZATION_AUTO_ROUTES,
  assertOrganizationAutoEligible,
  assertOrganizationAutoWriteEnabled,
  getOrganizationAutoTargetProviderLookup,
  isOrganizationAutoTargetModel,
  preloadOrganizationAutoTargetValidationContext,
  validateOrganizationAutoTarget,
  type OrganizationAutoTargetValidationContext,
} from '@kilocode/web-shared/lib/organizations/organization-auto-model';

/**
 * Allowlist of organization IDs that are allowed to modify experimental settings
 */
const PRIVILEGED_ORGANIZATION_IDS = [
  KILO_ORGANIZATION_ID, // production kilo code org
  '03366a2a-b498-498a-8560-98bffe4a0997', // john's local test org
] as const;

function manualModelAccessDiff(
  old: OrganizationSettings,
  next: OrganizationSettings,
  request: ModelAccessRequest,
  catalog: ReadonlySet<string> | undefined
) {
  if (!catalog) {
    // Without a snapshot the writer can only update the deny list.
    const before = new Set(old.model_deny_list?.map(normalizeModelId));
    const after = new Set(next.model_deny_list?.map(normalizeModelId));
    return {
      denied: [...after].filter(id => !before.has(id)),
      allowed: [...before].filter(id => !after.has(id)),
    };
  }

  // Use the writer's catalog for first initialization and for pending models. An explicit
  // disable of a pending model prevents auto-enabling it even though it was already off.
  const before = modelSelectionFromSettings({ ...old, model_allow_list: readModelAllowList(old) }, [
    ...catalog,
  ]);
  const diff = modelAllowListChanges(before, modelSelectionFromSettings(next, [...catalog]));
  if (!diff) return { denied: [], allowed: [] };

  // Form deltas audit only the models the admin changed, not automatic catalog changes.
  if (request.kind === 'changes') {
    const enabled = new Set(request.enable.map(normalizeModelId));
    const disabled = new Set(request.disable.map(normalizeModelId));
    return {
      // An explicit disable also keeps a retired model off if it returns.
      denied: diff.disable.filter(id => disabled.has(id)),
      allowed: diff.enable.filter(id => enabled.has(id)),
    };
  }
  const pending = new Set(before.pendingAutoEnable);
  return {
    // Pinned approvals survive catalog gaps, so removing one is an explicit revocation.
    denied: old.disable_new_models ? diff.disable : diff.disable.filter(id => catalog.has(id)),
    allowed: diff.enable.filter(id => !pending.has(id)),
  };
}

function createAccessListsDiffMessage(
  oldSettings: OrganizationSettings | undefined,
  newSettings: OrganizationSettings,
  modelRequest: ModelAccessRequest | undefined,
  catalog: ReadonlySet<string> | undefined
): string {
  const changes: string[] = [];
  const old = oldSettings || {};

  if (modelRequest) {
    const { denied, allowed } = manualModelAccessDiff(old, newSettings, modelRequest, catalog);
    if (denied.length > 0) {
      changes.push(`Denied models: ${denied.join(', ')}`);
    }
    if (allowed.length > 0) {
      changes.push(`Allowed models: ${allowed.join(', ')}`);
    }
  }

  if (old.provider_allow_list !== newSettings.provider_allow_list) {
    const oldProviders = new Set(normalizeInferenceProviderIds(old.provider_allow_list || []));
    const newProviders = new Set(
      normalizeInferenceProviderIds(newSettings.provider_allow_list || [])
    );

    const added = [...newProviders].filter(provider => !oldProviders.has(provider));
    const removed = [...oldProviders].filter(provider => !newProviders.has(provider));

    if (added.length > 0) {
      changes.push(`Allowed providers: ${added.join(', ')}`);
    }
    if (removed.length > 0) {
      changes.push(`Disallowed providers: ${removed.join(', ')}`);
    }
  }

  return changes.length > 0 ? changes.join('; ') : 'Updated access lists';
}

/**
 * Creates a human-readable diff message for default model changes
 */
function createDefaultModelDiffMessage(
  oldSettings: OrganizationSettings | undefined,
  newSettings: OrganizationSettings
): string {
  const old = oldSettings || {};

  if (old.default_model !== newSettings.default_model) {
    if (old.default_model && newSettings.default_model) {
      return `Changed default model: ${old.default_model} → ${newSettings.default_model}`;
    } else if (newSettings.default_model) {
      return `Set default model: ${newSettings.default_model}`;
    } else {
      return `Removed default model: ${old.default_model}`;
    }
  }

  return 'Updated default model';
}

/**
 * Creates the audit message for a change to the organization data collection policy
 */
function createDataCollectionMessage(
  dataCollection: OrganizationSettings['data_collection']
): string {
  if (dataCollection === 'allow') {
    return 'Data collection: allowed';
  }
  if (dataCollection === 'deny') {
    return 'Data collection: denied';
  }
  return 'Data collection: Kilo default';
}

/** The stored `allow`/`deny`/unset becomes the audit reader's own tag; `followSetting` is unset. */
function dataCollectionAuditMode(
  dataCollection: OrganizationSettings['data_collection']
): AuditDataCollectionTag {
  if (dataCollection === 'allow') {
    return 'allowed';
  }
  if (dataCollection === 'deny') {
    return 'denied';
  }
  return 'followSetting';
}

function assertOrganizationAutoRouteCount(routes: Record<string, string>): void {
  if (Object.keys(routes).length > MAX_ORGANIZATION_AUTO_ROUTES) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Organization Auto supports at most ${MAX_ORGANIZATION_AUTO_ROUTES} routes`,
    });
  }
}

function organizationAutoTargetIds(settings: OrganizationSettings | undefined): string[] {
  const auto = settings?.org_auto_model;
  if (!auto) return [];
  return [...Object.values(auto.routes), auto.fallback_model];
}

// Preserves the serial loop's first-invalid-target contract: callers unwrap settled results
// in input order so an earlier validation error or rejection wins over later ones.
function settledValidation<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}

async function assertActiveOrganizationAutoTargetsAllowed(
  organization: Pick<NonNullable<Awaited<ReturnType<typeof getOrganizationById>>>, 'id' | 'plan'>,
  settings: OrganizationSettings,
  tx: DrizzleTransaction,
  context?: OrganizationAutoTargetValidationContext
): Promise<void> {
  if (settings.default_model !== ORG_AUTO_MODEL.id || !settings.org_auto_model) {
    return;
  }

  assertOrganizationAutoRouteCount(settings.org_auto_model.routes);
  const validationOrganization = {
    id: organization.id,
    plan: organization.plan,
    settings,
  };
  const routeEntries = Object.entries(settings.org_auto_model.routes);
  const validations = await Promise.allSettled([
    ...routeEntries.map(([, targetModelId]) =>
      validateOrganizationAutoTarget(validationOrganization, targetModelId, {
        read: { tx },
        context,
      })
    ),
    validateOrganizationAutoTarget(validationOrganization, settings.org_auto_model.fallback_model, {
      read: { tx },
      context,
    }),
  ]);

  routeEntries.forEach(([slug], index) => {
    const validation = settledValidation(validations[index]);
    if (validation.kind === 'error') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Cannot update model policy because active Organization Auto route "${slug}" is invalid: ${validation.message}`,
      });
    }
  });

  const fallbackValidation = settledValidation(validations[validations.length - 1]);
  if (fallbackValidation.kind === 'error') {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Cannot update model policy because active Organization Auto fallback is invalid: ${fallbackValidation.message}`,
    });
  }
}

// At most one model input applies, in this order: `model_changes` (the web and mobile forms),
// `model_allow_list` (API callers), `model_deny_list` (obsolete, sent by older mobile builds). A
// client may send a lower one too, for servers that predate the higher one. See
// `modelAccessListsForUpdate` for how each is applied.
const UpdateAllowListsInputSchema = OrganizationIdInputSchema.extend({
  provider_allow_list: z.array(z.string()).optional(),
  model_changes: z.object({ enable: z.array(z.string()), disable: z.array(z.string()) }).optional(),
  model_allow_list: z.array(z.string()).optional(),
  model_deny_list: z.array(z.string()).optional(),
});

function modelAccessRequest(
  input: z.infer<typeof UpdateAllowListsInputSchema>
): ModelAccessRequest | undefined {
  if (input.model_changes) return { kind: 'changes', ...input.model_changes };
  if (input.model_allow_list) return { kind: 'allow', modelAllowList: input.model_allow_list };
  if (input.model_deny_list) return { kind: 'deny', modelDenyList: input.model_deny_list };
  return undefined;
}

function missingModelCatalogError() {
  return new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'Model and provider catalog has not been synchronized.',
  });
}

type AutoTargetValidationOptions = {
  context?: OrganizationAutoTargetValidationContext;
};

type PreloadedAvailableModels = {
  plan: Organization['plan'];
  settings: OrganizationSettings;
  result:
    | { ok: true; models: Awaited<ReturnType<typeof getAvailableModelsForOrganization>> }
    | { ok: false };
};

async function validateOrganizationDefaultModel(
  organization: NonNullable<Awaited<ReturnType<typeof getOrganizationById>>>,
  defaultModel: string,
  validation: AutoTargetValidationOptions = {}
): Promise<string> {
  const requestedDefaultModel = defaultModel.trim().toLowerCase();
  const normalizedDefaultModel = normalizeModelId(requestedDefaultModel);
  if (!normalizedDefaultModel || normalizedDefaultModel.endsWith('/*')) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Default model '${defaultModel}' is not a concrete model identifier`,
    });
  }

  if (normalizedDefaultModel === ORG_AUTO_MODEL.id) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Configure Organization Auto through the default model behavior flow.',
    });
  }

  const providerLookup = validation.context
    ? getOrganizationAutoTargetProviderLookup(organization.id, validation.context)
    : undefined;
  const isAllowed = createAllowPredicateFromRestrictions(
    getEffectiveModelRestrictions(organization),
    providerLookup
  );
  if (!(await isAllowed(requestedDefaultModel))) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Default model '${defaultModel}' is not in the organization's allowed models list`,
    });
  }

  return defaultModel.trim();
}

async function validateOrganizationDefaultReplacement(
  organization: NonNullable<Awaited<ReturnType<typeof getOrganizationById>>>,
  replacementModel: string,
  validation: AutoTargetValidationOptions = {},
  preloadedAvailableModels?: PreloadedAvailableModels
): Promise<string> {
  const normalizedReplacementModel = normalizeModelId(replacementModel.trim().toLowerCase());
  if (normalizedReplacementModel === ORG_AUTO_MODEL.id) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Choose a replacement model other than Organization Auto.',
    });
  }

  const validatedReplacementModel = await validateOrganizationDefaultModel(
    organization,
    replacementModel,
    validation
  );
  let availableModels: Awaited<ReturnType<typeof getAvailableModelsForOrganization>>;
  try {
    const canUsePreloaded =
      preloadedAvailableModels &&
      preloadedAvailableModels.plan === organization.plan &&
      JSON.stringify(preloadedAvailableModels.settings) === JSON.stringify(organization.settings);
    if (preloadedAvailableModels && canUsePreloaded) {
      if (!preloadedAvailableModels.result.ok) {
        throw new Error('Preloaded available models failed');
      }
      availableModels = preloadedAvailableModels.result.models;
    } else {
      availableModels = await getAvailableModelsForOrganization(
        organization.id,
        { type: 'defaultAccess' },
        'member',
        { countryCode: null }
      );
    }
  } catch {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        'Replacement default model could not be validated against the current model catalog.',
    });
  }
  const availableModel = availableModels.data.find(
    model => model.id.trim().toLowerCase() === validatedReplacementModel.toLowerCase()
  );
  if (!availableModel) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Default model '${replacementModel}' is unavailable for this organization.`,
    });
  }

  return availableModel.id;
}

const UpdateDefaultModelInputSchema = OrganizationIdInputSchema.extend({
  default_model: z.string().or(z.null()),
});

const SetOrganizationAutoRouteInputSchema = OrganizationIdInputSchema.extend({
  mode_slug: z
    .string()
    .min(1)
    .max(MODE_SLUG_MAX_LENGTH)
    .regex(
      MODE_SLUG_PATTERN,
      'Mode slug must contain only lowercase letters, numbers, and hyphens'
    ),
  model_id: z.string().min(1).max(200),
});

const ClearOrganizationAutoRouteInputSchema = OrganizationIdInputSchema.extend({
  mode_slug: z
    .string()
    .min(1)
    .max(MODE_SLUG_MAX_LENGTH)
    .regex(
      MODE_SLUG_PATTERN,
      'Mode slug must contain only lowercase letters, numbers, and hyphens'
    ),
});

const ConfigureOrganizationDefaultBehaviorInputSchema = OrganizationIdInputSchema.extend({
  behavior: z.enum(['auto', 'specific', 'global']),
  fallback_model: z.string().min(1).max(200).optional(),
  specific_model: z.string().min(1).max(200).optional(),
});

const UpdateDataCollectionInputSchema = OrganizationIdInputSchema.extend({
  dataCollection: z.enum(['allow', 'deny']).nullable(),
});

const UpdateProjectsUIEnabledInputSchema = OrganizationIdInputSchema.extend({
  projects_ui_enabled: z.boolean(),
});

const UpdateMinimumBalanceAlertInputSchema = OrganizationIdInputSchema.extend({
  enabled: z.boolean(),
  minimum_balance: z.number().positive().optional(),
  minimum_balance_alert_email: z.array(z.string().email()).optional(),
}).refine(
  data => {
    if (data.enabled) {
      return (
        data.minimum_balance !== undefined &&
        data.minimum_balance_alert_email !== undefined &&
        data.minimum_balance_alert_email.length > 0
      );
    }
    return true;
  },
  {
    message:
      'When enabled is true, minimum_balance must be a positive number and minimum_balance_alert_email must have at least one email',
  }
);

const UpdateRecommendationsDigestInputSchema = OrganizationIdInputSchema.extend({
  // The digest is a simple on/off toggle; when on it emails the org's owners.
  enabled: z.boolean(),
});

const SettingsResponseSchema = z.object({
  settings: z.custom<OrganizationSettings>(),
});

const UpdateBrowserControlInputSchema = OrganizationIdInputSchema.extend({
  browserControl: OrganizationBrowserControlSchema,
  browserAllowedOrigins: z
    .array(OrganizationBrowserAllowedOriginSchema)
    .max(MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS),
});

const BrowserControlResponseSchema = z.object({
  browserControl: OrganizationBrowserControlSchema,
  browserAllowedOrigins: z.array(OrganizationBrowserAllowedOriginSchema),
});

function normalizeBrowserOrigins(values: readonly string[]): string[] {
  const origins = new Set<string>();
  for (const value of values) {
    const origin = normalizeOrganizationBrowserOrigin(value);
    if (origin !== null) {
      origins.add(origin);
    }
  }
  return [...origins];
}

function createBrowserControlMessage(policy: OrganizationBrowserPolicy): string {
  const origins =
    policy.browserAllowedOrigins.length > 0 ? policy.browserAllowedOrigins.join(', ') : 'none';
  return `Browser control: ${policy.browserControl} (allowed origins: ${origins})`;
}

const UpdateGatewaySettingsInputSchema = OrganizationIdInputSchema.extend({
  disable_openrouter: z.boolean().optional(),
  data_region: OrganizationDataRegionSchema.nullable().optional(),
});

const KiloByokOnlyProviderRulesResponseSchema = z.object({
  rules: z.array(
    z.object({
      includes: z.array(z.string()),
      excludes: z.array(z.string()).optional(),
      providers: z.array(z.string()),
    })
  ),
});

const GatewaySettingsResponseSchema = z.object({
  /** Existing web and mobile clients check this before showing the gateway controls. */
  available: z.boolean(),
  disable_openrouter: z.boolean(),
  data_region: OrganizationDataRegionSchema.nullable(),
  disable_new_models: z.boolean(),
});

const UpdateNewModelsPolicyInputSchema = OrganizationIdInputSchema.extend({
  disable_new_models: z.boolean(),
});

const ModelGatewayAvailabilityResponseSchema = z.object({
  gateways: z.array(z.enum(['vercel', 'openrouter', 'direct'])),
});

const ProvidersAndModelsSummaryResponseSchema = z.object({
  modelCount: z.number(),
  providersUnavailable: z.boolean(),
  providers: z.array(
    z.object({
      slug: z.string(),
      displayName: z.string(),
      modelCount: z.number(),
    })
  ),
});

function requireAdvancedPolicies(organization: Organization | null) {
  if (!organization || organization.deleted_at) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
  }
  if (organization.plan !== 'enterprise') {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Advanced policies are not available for this organization.',
    });
  }
  return organization.settings;
}

function createGatewaySettingsDiffMessage(
  oldSettings: OrganizationSettings,
  newSettings: OrganizationSettings
): string {
  const changes: string[] = [];
  if (!!oldSettings.disable_openrouter !== !!newSettings.disable_openrouter) {
    changes.push(`OpenRouter ${newSettings.disable_openrouter ? 'disabled' : 'enabled'}`);
  }
  if ((oldSettings.data_region ?? null) !== (newSettings.data_region ?? null)) {
    changes.push(
      `Inference region: ${newSettings.data_region ? ORGANIZATION_DATA_REGION_NAMES[newSettings.data_region] : 'Global'}`
    );
  }
  return changes.length > 0
    ? `Updated advanced policies: ${changes.join('; ')}`
    : 'Updated advanced policies: no changes';
}

async function withOrganizationSettingsWrite<T>(
  organizationId: string,
  run: (tx: DrizzleTransaction) => Promise<T>
): Promise<T> {
  const result = await db.transaction(run);
  invalidateOrganizationEntitlementCache(organizationId);
  return result;
}

export const organizationsSettingsRouter = createTRPCRouter({
  listAvailableModels: listAvailableModelsProcedure,

  getProvidersAndModelsSummary: organizationMemberProcedure
    .input(OrganizationIdInputSchema)
    .output(ProvidersAndModelsSummaryResponseSchema)
    .query(async ({ input, ctx }) => {
      const [availableModels, snapshot] = await Promise.all([
        loadAvailableModelsForOrganization({
          userId: ctx.user.id,
          organizationId: input.organizationId,
          audience: 'member',
          scopeProvidersToMember: true,
          headersList: ctx.headersList,
          fromDb: ctx.fromDb,
        }),
        getModelsByProviderSnapshot(),
      ]);
      return computeProvidersAndModelsSummary({
        snapshot,
        availableModels: availableModels.data,
      });
    }),

  /** The BYOK-only provider rules that apply to the organization, by whether it is a non-trial enterprise. */
  getKiloByokOnlyProviderRules: organizationMemberProcedure
    .output(KiloByokOnlyProviderRulesResponseSchema)
    .query(async ({ input }) => {
      const [config, isNonTrialEnterprise] = await Promise.all([
        getByokOnlyProvidersConfig(),
        isNonTrialEnterpriseOrganization(input.organizationId),
      ]);
      return { rules: byokOnlyProviderRulesFor(config, isNonTrialEnterprise) };
    }),

  getGatewaySettings: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead })
    .output(GatewaySettingsResponseSchema)
    .query(async ({ input }) => {
      const organization = await getOrganizationById(input.organizationId);
      if (!organization) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }
      const settings = toClientOrganizationSettings(organization.plan, organization.settings);
      return {
        available: organization.plan === 'enterprise',
        disable_openrouter: settings.disable_openrouter ?? false,
        data_region: settings.data_region ?? null,
        disable_new_models: settings.disable_new_models ?? false,
      };
    }),

  getModelGatewayAvailability: organizationMemberProcedure
    .input(OrganizationIdInputSchema.extend({ modelId: z.string().min(1) }))
    .output(ModelGatewayAvailabilityResponseSchema)
    .query(async ({ input }) => {
      requireAdvancedPolicies(await getOrganizationById(input.organizationId));
      return { gateways: await getModelGateways(input.modelId) };
    }),

  updateGatewaySettings: organizationAdminMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsWrite, utsOrganizationBound: true })
    .input(UpdateGatewaySettingsInputSchema)
    .output(SettingsResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, disable_openrouter, data_region } = input;
      const updatedSettings = await withOrganizationSettingsWrite(organizationId, async tx => {
        let previousSettings: OrganizationSettings = {};
        const settings = await mutateOrganizationSettings(
          organizationId,
          async organization => {
            previousSettings = requireAdvancedPolicies(organization);
            const settingsUpdate: OrganizationSettings = { ...previousSettings };
            if (disable_openrouter !== undefined) {
              settingsUpdate.disable_openrouter = disable_openrouter;
            }
            if (data_region !== undefined) {
              settingsUpdate.data_region = data_region;
            }
            return settingsUpdate;
          },
          tx
        );
        // One row records both advanced gateway policies, so the detail names
        // whichever of them changed. A region-only save leaves `openRouter`
        // out, and an OpenRouter-only save leaves `region` out. Clearing the
        // region back to global has no `RegionTag`, so that save carries no detail.
        const openRouterChanged =
          !!previousSettings.disable_openrouter !== !!settings.disable_openrouter;
        const regionChanged =
          (previousSettings.data_region ?? null) !== (settings.data_region ?? null);
        await createAuditLog({
          action: 'organization.settings.change',
          actor_email: ctx.user.google_user_email,
          actor_id: ctx.user.id,
          actor_name: ctx.user.google_user_name,
          details:
            openRouterChanged || (regionChanged && settings.data_region)
              ? {
                  id: 'setting.advancedPolicies',
                  ...(openRouterChanged ? { openRouter: !settings.disable_openrouter } : {}),
                  ...(regionChanged && settings.data_region
                    ? { region: settings.data_region }
                    : {}),
                }
              : undefined,
          message: createGatewaySettingsDiffMessage(previousSettings, settings),
          organization_id: organizationId,
          tx,
        });
        return settings;
      });
      return { settings: updatedSettings };
    }),

  updateNewModelsPolicy: organizationAdminMutationProcedure
    .input(UpdateNewModelsPolicyInputSchema)
    .output(SettingsResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, disable_new_models } = input;
      const updatedSettings = await withOrganizationSettingsWrite(organizationId, async tx => {
        const catalog = await readModelCatalogForEdit(tx);
        await bumpOrganizationGroupPolicyRevision(tx, organizationId, ctx.user.id);
        let previousSettings: OrganizationSettings = {};
        const settings = await mutateOrganizationSettings(
          organizationId,
          async organization => {
            previousSettings = requireAdvancedPolicies(organization);
            const auto =
              previousSettings.default_model === ORG_AUTO_MODEL.id &&
              previousSettings.org_auto_model;
            if (
              disable_new_models &&
              !previousSettings.disable_new_models &&
              auto &&
              [auto.fallback_model, ...Object.values(auto.routes)].some(id =>
                isOrganizationAutoTargetModel(normalizeModelId(id.trim().toLowerCase()))
              )
            ) {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message:
                  'Replace any Organization Auto tier used as a route or fallback before disabling new models by default.',
              });
            }
            const next = { ...previousSettings, disable_new_models };
            const allowed = readModelAllowList(previousSettings);
            if (!disable_new_models) {
              if (!previousSettings.disable_new_models || !allowed) return next;
              if (!catalog?.size) throw missingModelCatalogError();
              return inheritedModelSettings(next, catalog, allowed);
            }
            if (previousSettings.disable_new_models && allowed) return next;
            // An old restricted baseline may still exclude pending additions. Never grant
            // them by switching to a more restrictive policy.
            const restricted = allowed && (allowed.length === 0 || next.model_deny_list?.length);
            if (!catalog?.size) {
              if (restricted) return next;
              throw missingModelCatalogError();
            }
            const approvals = restricted
              ? allowed
              : computeModelAllowList(catalog, next.model_deny_list);
            return settingsWithModelLists(
              next,
              pinnedModelLists(catalog, approvals, next.model_deny_list ?? [])
            );
          },
          tx
        );
        const changed = !!previousSettings.disable_new_models !== disable_new_models;
        await createAuditLog({
          action: 'organization.settings.change',
          actor_email: ctx.user.google_user_email,
          actor_id: ctx.user.id,
          actor_name: ctx.user.google_user_name,
          message: changed
            ? `Updated advanced policies: New models ${disable_new_models ? 'disabled' : 'enabled'} by default`
            : 'Updated advanced policies: no changes',
          organization_id: organizationId,
          tx,
        });
        return settings;
      });
      return { settings: updatedSettings };
    }),

  updateAllowLists: organizationAdminMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsWrite, utsOrganizationBound: true })
    .input(UpdateAllowListsInputSchema)
    .output(SettingsResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, provider_allow_list } = input;
      const modelRequest = modelAccessRequest(input);
      const existingOrg = await getOrganizationById(organizationId);
      if (!existingOrg) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }
      if (existingOrg.plan !== 'enterprise') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Model access configuration is not available for this organization.',
        });
      }

      const hasActiveAutoDefault =
        existingOrg.settings.default_model === ORG_AUTO_MODEL.id &&
        !!existingOrg.settings.org_auto_model;
      const validationContext = await preloadOrganizationAutoTargetValidationContext({
        organizationId,
        read: { fromDb: db },
        targetModelIds: hasActiveAutoDefault
          ? organizationAutoTargetIds(existingOrg.settings)
          : existingOrg.settings.default_model
            ? [existingOrg.settings.default_model]
            : [],
        includeAutoTargetLookups: hasActiveAutoDefault,
      });

      let previousSettings: OrganizationSettings | undefined;
      const updatedSettings = await withOrganizationSettingsWrite(organizationId, async tx => {
        const catalog = modelRequest ? await readModelCatalogForEdit(tx) : null;
        await bumpOrganizationGroupPolicyRevision(tx, organizationId, ctx.user.id);
        const settings = await mutateOrganizationSettings(
          organizationId,
          async organization => {
            if (organization.plan !== 'enterprise') {
              throw new TRPCError({
                code: 'FORBIDDEN',
                message: 'Model access configuration is not available for this organization.',
              });
            }
            previousSettings = organization.settings;
            const currentSettings = organization.settings || {};
            let settingsUpdate: OrganizationSettings = { ...currentSettings };
            if (provider_allow_list !== undefined) {
              settingsUpdate.provider_allow_list =
                normalizeInferenceProviderIds(provider_allow_list);
            }
            if (modelRequest) {
              if (catalog) {
                // An empty snapshot would turn a model edit into an explicit deny-all.
                if (catalog.size === 0) throw missingModelCatalogError();
                const lists = modelAccessListsForUpdate({
                  settings: currentSettings,
                  catalog,
                  request: modelRequest,
                });
                settingsUpdate = settingsWithModelLists(settingsUpdate, lists);
              } else {
                // Only a deny-only baseline can be edited without a catalog. Dropping an
                // initialized list would grant access to models that were never on it.
                if (currentSettings.disable_new_models || readModelAllowList(currentSettings)) {
                  throw missingModelCatalogError();
                }
                const denied = modelDenyListForUpdateWithoutCatalog(currentSettings, modelRequest);
                if (!denied) throw missingModelCatalogError();
                settingsUpdate.model_deny_list = denied;
              }
            }
            if (
              (provider_allow_list !== undefined || modelRequest) &&
              currentSettings.default_model &&
              currentSettings.default_model !== ORG_AUTO_MODEL.id
            ) {
              const isAllowed = createAllowPredicateFromRestrictions(
                getEffectiveModelRestrictions({ ...organization, settings: settingsUpdate }),
                getOrganizationAutoTargetProviderLookup(organization.id, validationContext)
              );
              if (!(await isAllowed(currentSettings.default_model))) {
                settingsUpdate.default_model = undefined;
              }
            }
            await assertActiveOrganizationAutoTargetsAllowed(
              organization,
              settingsUpdate,
              tx,
              validationContext
            );
            return settingsUpdate;
          },
          tx
        );
        await createAuditLog({
          action: 'organization.settings.change',
          actor_email: ctx.user.google_user_email,
          actor_id: ctx.user.id,
          actor_name: ctx.user.google_user_name,
          details: { id: 'setting.accessLists' },
          message: createAccessListsDiffMessage(
            previousSettings,
            settings,
            modelRequest,
            catalog ?? undefined
          ),
          organization_id: organizationId,
          tx,
        });
        return settings;
      });
      return { settings: updatedSettings };
    }),

  updateDefaultModel: organizationAdminMutationProcedure
    .input(UpdateDefaultModelInputSchema)
    .output(SettingsResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, default_model } = input;
      const existingOrg = await getOrganizationById(organizationId);
      if (!existingOrg) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }
      if (existingOrg.plan !== 'enterprise') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Model access configuration is not available for this organization.',
        });
      }
      if (existingOrg.settings.default_model === ORG_AUTO_MODEL.id) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Configure Organization Auto through the default model behavior flow.',
        });
      }

      const validationContext = default_model
        ? await preloadOrganizationAutoTargetValidationContext({
            organizationId,
            read: { fromDb: db },
            targetModelIds: [default_model],
            includeAutoTargetLookups: false,
          })
        : undefined;

      let validatedDefaultModel: string | undefined;
      let previousSettings: OrganizationSettings | undefined;
      const updatedSettings = await withOrganizationSettingsWrite(organizationId, async tx => {
        const settings = await mutateOrganizationSettings(
          organizationId,
          async organization => {
            if (organization.plan !== 'enterprise') {
              throw new TRPCError({
                code: 'FORBIDDEN',
                message: 'Model access configuration is not available for this organization.',
              });
            }
            if (organization.settings.default_model === ORG_AUTO_MODEL.id) {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: 'Configure Organization Auto through the default model behavior flow.',
              });
            }
            if (default_model) {
              validatedDefaultModel = await validateOrganizationDefaultModel(
                organization,
                default_model,
                { context: validationContext }
              );
            } else {
              validatedDefaultModel = undefined;
            }
            previousSettings = organization.settings;
            return {
              ...organization.settings,
              default_model: validatedDefaultModel || undefined,
            };
          },
          tx
        );
        await createAuditLog({
          action: 'organization.settings.change',
          actor_email: ctx.user.google_user_email,
          actor_id: ctx.user.id,
          actor_name: ctx.user.google_user_name,
          details: {
            id: 'setting.defaultModel',
            previous: previousSettings?.default_model,
            next: settings.default_model,
          },
          message: createDefaultModelDiffMessage(previousSettings, settings),
          organization_id: organizationId,
          tx,
        });
        return settings;
      });
      return { settings: updatedSettings };
    }),

  setOrganizationAutoRoute: organizationAdminMutationProcedure
    .input(SetOrganizationAutoRouteInputSchema)
    .output(SettingsResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, mode_slug, model_id } = input;
      await assertOrganizationAutoWriteEnabled(ctx.user.id);

      const existingOrg = await getOrganizationById(organizationId);
      if (!existingOrg) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }
      assertOrganizationAutoEligible(existingOrg);
      const validationContext = await preloadOrganizationAutoTargetValidationContext({
        organizationId,
        read: { fromDb: db },
        targetModelIds: [model_id],
      });

      let validatedModelId: string | undefined;
      let previousRoute: string | undefined;
      const updatedSettings = await withOrganizationSettingsWrite(organizationId, async tx => {
        const settings = await mutateOrganizationSettings(
          organizationId,
          async organization => {
            assertOrganizationAutoEligible(organization);
            const validation = await validateOrganizationAutoTarget(organization, model_id, {
              read: { tx },
              context: validationContext,
            });
            if (validation.kind === 'error') {
              throw new TRPCError({ code: 'BAD_REQUEST', message: validation.message });
            }
            validatedModelId = validation.modelId;
            const orgAutoModel =
              organization.settings.org_auto_model ?? DEFAULT_ORGANIZATION_AUTO_MODEL_SETTINGS;
            previousRoute = orgAutoModel.routes[mode_slug];
            if (previousRoute === validation.modelId) {
              return organization.settings;
            }
            const routes = {
              ...orgAutoModel.routes,
              [mode_slug]: validation.modelId,
            };
            assertOrganizationAutoRouteCount(routes);
            return {
              ...organization.settings,
              org_auto_model: {
                ...orgAutoModel,
                routes,
              },
            };
          },
          tx
        );
        if (previousRoute !== validatedModelId) {
          await createAuditLog({
            action: 'organization.settings.change',
            actor_email: ctx.user.google_user_email,
            actor_id: ctx.user.id,
            actor_name: ctx.user.google_user_name,
            details: {
              id: 'setting.autoRoute',
              mode: mode_slug,
              previous: previousRoute,
              next: validatedModelId,
            },
            message:
              previousRoute === undefined
                ? `Set Organization Auto route for mode "${mode_slug}" to "${validatedModelId}"`
                : `Updated Organization Auto route for mode "${mode_slug}": "${previousRoute}" → "${validatedModelId}"`,
            organization_id: organizationId,
            tx,
          });
        }
        return settings;
      });

      return { settings: updatedSettings };
    }),

  clearOrganizationAutoRoute: organizationAdminMutationProcedure
    .input(ClearOrganizationAutoRouteInputSchema)
    .output(SettingsResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, mode_slug } = input;
      await assertOrganizationAutoWriteEnabled(ctx.user.id);

      const existingOrg = await getOrganizationById(organizationId);
      if (!existingOrg) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }
      assertOrganizationAutoEligible(existingOrg);

      let removedRoute: string | undefined;
      const updatedSettings = await withOrganizationSettingsWrite(organizationId, async tx => {
        const settings = await mutateOrganizationSettings(
          organizationId,
          organization => {
            assertOrganizationAutoEligible(organization);
            const orgAutoModel =
              organization.settings.org_auto_model ?? DEFAULT_ORGANIZATION_AUTO_MODEL_SETTINGS;
            removedRoute = orgAutoModel.routes[mode_slug];
            if (removedRoute === undefined) {
              return organization.settings;
            }
            const routes = { ...orgAutoModel.routes };
            delete routes[mode_slug];
            return {
              ...organization.settings,
              org_auto_model: {
                ...orgAutoModel,
                routes,
              },
            };
          },
          tx
        );
        if (removedRoute !== undefined) {
          await createAuditLog({
            action: 'organization.settings.change',
            actor_email: ctx.user.google_user_email,
            actor_id: ctx.user.id,
            actor_name: ctx.user.google_user_name,
            details: { id: 'setting.autoRoute', mode: mode_slug, previous: removedRoute },
            message: `Cleared Organization Auto route for mode "${mode_slug}" (was "${removedRoute}")`,
            organization_id: organizationId,
            tx,
          });
        }
        return settings;
      });

      return { settings: updatedSettings };
    }),

  configureOrganizationDefaultBehavior: organizationAdminMutationProcedure
    .input(ConfigureOrganizationDefaultBehaviorInputSchema)
    .output(SettingsResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, behavior, fallback_model, specific_model } = input;
      if (behavior === 'auto') {
        await assertOrganizationAutoWriteEnabled(ctx.user.id);
      }

      const existingOrg = await getOrganizationById(organizationId);
      if (!existingOrg) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }
      assertOrganizationAutoEligible(existingOrg);

      const needsReplacementModels =
        behavior === 'specific' &&
        !!specific_model &&
        existingOrg.settings.default_model === ORG_AUTO_MODEL.id;
      let validationContext: OrganizationAutoTargetValidationContext | undefined;
      let preloadedReplacementModels: PreloadedAvailableModels | undefined;
      if (behavior === 'auto') {
        validationContext = await preloadOrganizationAutoTargetValidationContext({
          organizationId,
          read: { fromDb: db },
          targetModelIds: [
            ...organizationAutoTargetIds(existingOrg.settings),
            ...(fallback_model ? [fallback_model] : []),
          ],
        });
      } else if (behavior === 'specific' && specific_model) {
        const [context, replacementResult] = await Promise.all([
          preloadOrganizationAutoTargetValidationContext({
            organizationId,
            read: { fromDb: db },
            targetModelIds: [specific_model],
            includeAutoTargetLookups: false,
          }),
          needsReplacementModels
            ? getAvailableModelsForOrganization(
                existingOrg.id,
                { type: 'defaultAccess' },
                'member',
                { countryCode: null }
              ).then(
                models => ({ ok: true as const, models }),
                () => ({ ok: false as const })
              )
            : Promise.resolve(undefined),
        ]);
        validationContext = context;
        if (replacementResult) {
          preloadedReplacementModels = {
            plan: existingOrg.plan,
            settings: existingOrg.settings,
            result: replacementResult,
          };
        }
      }

      let previousDefaultModel: string | undefined;
      let didChange = false;
      const updatedSettings = await withOrganizationSettingsWrite(organizationId, async tx => {
        const settings = await mutateOrganizationSettings(
          organizationId,
          async organization => {
            previousDefaultModel = organization.settings.default_model;
            const returnChangedSettings = (nextSettings: typeof organization.settings) => {
              if (
                organization.settings.default_model === nextSettings.default_model &&
                JSON.stringify(organization.settings.org_auto_model) ===
                  JSON.stringify(nextSettings.org_auto_model)
              ) {
                return organization.settings;
              }
              didChange = true;
              return nextSettings;
            };
            assertOrganizationAutoEligible(organization);
            if (behavior === 'global') {
              return returnChangedSettings({ ...organization.settings, default_model: undefined });
            }

            if (behavior === 'specific') {
              if (!specific_model) {
                throw new TRPCError({
                  code: 'BAD_REQUEST',
                  message: 'Specific model is required.',
                });
              }
              const validationOptions = { context: validationContext };
              const modelId =
                organization.settings.default_model === ORG_AUTO_MODEL.id
                  ? await validateOrganizationDefaultReplacement(
                      organization,
                      specific_model,
                      validationOptions,
                      preloadedReplacementModels
                    )
                  : await validateOrganizationDefaultModel(
                      organization,
                      specific_model,
                      validationOptions
                    );
              return returnChangedSettings({ ...organization.settings, default_model: modelId });
            }

            const orgAutoModel =
              organization.settings.org_auto_model ?? DEFAULT_ORGANIZATION_AUTO_MODEL_SETTINGS;
            const isEnablingOrganizationAuto =
              organization.settings.default_model !== ORG_AUTO_MODEL.id;
            const routes = { ...orgAutoModel.routes };
            const routeEntries = isEnablingOrganizationAuto ? Object.entries(routes) : [];
            if (isEnablingOrganizationAuto) {
              assertOrganizationAutoRouteCount(routes);
            }

            const requestedFallback = fallback_model ?? orgAutoModel.fallback_model;
            const validations = await Promise.allSettled([
              ...routeEntries.map(([, targetModelId]) =>
                validateOrganizationAutoTarget(organization, targetModelId, {
                  read: { tx },
                  context: validationContext,
                })
              ),
              validateOrganizationAutoTarget(organization, requestedFallback, {
                read: { tx },
                context: validationContext,
              }),
            ]);

            routeEntries.forEach(([slug], index) => {
              const routeValidation = settledValidation(validations[index]);
              if (routeValidation.kind === 'error') {
                throw new TRPCError({
                  code: 'BAD_REQUEST',
                  message: `Cannot enable Organization Auto because route "${slug}" is invalid: ${routeValidation.message}`,
                });
              }
              routes[slug] = routeValidation.modelId;
            });

            const validation = settledValidation(validations[validations.length - 1]);
            if (validation.kind === 'error') {
              throw new TRPCError({ code: 'BAD_REQUEST', message: validation.message });
            }
            return returnChangedSettings({
              ...organization.settings,
              default_model: ORG_AUTO_MODEL.id,
              org_auto_model: {
                ...orgAutoModel,
                routes,
                fallback_model: validation.modelId,
              },
            });
          },
          tx
        );
        if (didChange) {
          await createAuditLog({
            action: 'organization.settings.change',
            actor_email: ctx.user.google_user_email,
            actor_id: ctx.user.id,
            actor_name: ctx.user.google_user_name,
            details:
              behavior === 'specific'
                ? { id: 'setting.defaultBehavior', behavior, model: settings.default_model }
                : { id: 'setting.defaultBehavior', behavior },
            message:
              behavior === 'auto'
                ? 'Configured Organization Auto default behavior.'
                : behavior === 'specific'
                  ? `Configured specific organization default model: ${settings.default_model}`
                  : previousDefaultModel === ORG_AUTO_MODEL.id
                    ? 'Disabled Organization Auto and reset organization default model to global default.'
                    : 'Reset organization default model to global default.',
            organization_id: organizationId,
            tx,
          });
        }
        return settings;
      });

      return { settings: updatedSettings };
    }),

  updateDataCollection: organizationAdminMutationProcedure
    .input(UpdateDataCollectionInputSchema)
    .output(SettingsResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, dataCollection } = input;

      const existingOrg = await getOrganizationById(organizationId);
      if (!existingOrg) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      const updatedSettings = await withOrganizationSettingsWrite(organizationId, async tx => {
        let previousDataCollection: OrganizationSettings['data_collection'];
        const settings = await mutateOrganizationSettings(
          organizationId,
          organization => {
            previousDataCollection = organization.settings?.data_collection ?? null;
            return { ...organization.settings, data_collection: dataCollection };
          },
          tx
        );
        // An unset value and an explicit null both mean the Kilo default.
        if ((dataCollection ?? null) !== previousDataCollection) {
          await createAuditLog({
            action: 'organization.settings.change',
            actor_email: ctx.user.google_user_email,
            actor_id: ctx.user.id,
            actor_name: ctx.user.google_user_name,
            details: {
              id: 'setting.dataCollection',
              mode: dataCollectionAuditMode(dataCollection),
            },
            message: createDataCollectionMessage(dataCollection),
            organization_id: organizationId,
            tx,
          });
        }
        return settings;
      });

      return {
        settings: toClientOrganizationSettings(existingOrg.plan, updatedSettings),
      };
    }),

  updateProjectsUIEnabled: organizationAdminMutationProcedure
    .input(UpdateProjectsUIEnabledInputSchema)
    .output(SettingsResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, projects_ui_enabled } = input;

      // Check if organization is in the privileged list
      if (
        !PRIVILEGED_ORGANIZATION_IDS.includes(
          organizationId as (typeof PRIVILEGED_ORGANIZATION_IDS)[number]
        )
      ) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'This organization is not authorized to modify experimental features',
        });
      }

      const existingOrg = await getOrganizationById(organizationId);
      if (!existingOrg) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      const updatedSettings = await withOrganizationSettingsWrite(organizationId, async tx => {
        let previousValue: boolean | undefined;
        const settings = await mutateOrganizationSettings(
          organizationId,
          organization => {
            previousValue = organization.settings?.projects_ui_enabled;
            return { ...organization.settings, projects_ui_enabled };
          },
          tx
        );

        if (previousValue !== projects_ui_enabled) {
          await createAuditLog({
            action: 'organization.settings.change',
            actor_email: ctx.user.google_user_email,
            actor_id: ctx.user.id,
            actor_name: ctx.user.google_user_name,
            details: { id: 'setting.projectsUi', enabled: projects_ui_enabled },
            message: `Projects UI: ${projects_ui_enabled ? 'enabled' : 'disabled'}`,
            organization_id: organizationId,
            tx,
          });
        }

        return settings;
      });

      return {
        settings: toClientOrganizationSettings(existingOrg.plan, updatedSettings),
      };
    }),

  updateMinimumBalanceAlert: organizationBillingMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsWrite, utsOrganizationBound: true })
    .input(UpdateMinimumBalanceAlertInputSchema)
    .output(SettingsResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, enabled, minimum_balance, minimum_balance_alert_email } = input;

      const existingOrg = await getOrganizationById(organizationId);
      if (!existingOrg) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      const updatedSettings = await withOrganizationSettingsWrite(organizationId, async tx => {
        let previousSettings: OrganizationSettings = {};
        const settings = await mutateOrganizationSettings(
          organizationId,
          organization => {
            previousSettings = organization.settings || {};
            if (!enabled) {
              // Remove the fields when disabled
              const {
                minimum_balance: _mb,
                minimum_balance_alert_email: _mbae,
                ...rest
              } = previousSettings;
              return rest;
            }
            return {
              ...previousSettings,
              minimum_balance,
              minimum_balance_alert_email,
            };
          },
          tx
        );

        const wasEnabled =
          previousSettings.minimum_balance !== undefined &&
          previousSettings.minimum_balance_alert_email !== undefined;
        if (enabled !== wasEnabled || enabled) {
          await createAuditLog({
            action: 'organization.settings.change',
            actor_email: ctx.user.google_user_email,
            actor_id: ctx.user.id,
            actor_name: ctx.user.google_user_name,
            details: enabled
              ? {
                  id: 'setting.minimumBalanceAlert',
                  enabled,
                  threshold: minimum_balance,
                  emails: minimum_balance_alert_email,
                }
              : { id: 'setting.minimumBalanceAlert', enabled },
            message: enabled
              ? `Minimum balance alert: enabled (threshold: $${minimum_balance}, emails: ${minimum_balance_alert_email?.join(', ')})`
              : 'Minimum balance alert: disabled',
            organization_id: organizationId,
            tx,
          });
        }

        return settings;
      });

      return {
        settings: toClientOrganizationSettings(existingOrg.plan, updatedSettings),
      };
    }),

  // Owners-only: toggle the weekly enterprise recommendations digest email.
  // Enterprise-gated and owner-only (matching the recommendations dismiss/restore
  // permission model). When on, the digest is emailed to the org's owners.
  updateRecommendationsDigest: organizationAdminMutationProcedure
    .input(UpdateRecommendationsDigestInputSchema)
    .output(SettingsResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, enabled } = input;

      const existingOrg = await getOrganizationById(organizationId);
      if (!existingOrg) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      // Enterprise-only feature.
      if (existingOrg.plan !== 'enterprise') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'The recommendations digest is not available for this organization.',
        });
      }

      const wasEnabled = existingOrg.settings?.recommendations_digest_enabled === true;

      // Atomic single-key JSONB update so a concurrent settings mutation can't be
      // clobbered by a stale read-modify-write of the whole settings object.
      const updatedSettings = await setOrganizationRecommendationsDigestEnabled(
        organizationId,
        enabled
      );

      if (enabled !== wasEnabled) {
        await createAuditLog({
          action: 'organization.settings.change',
          actor_email: ctx.user.google_user_email,
          actor_id: ctx.user.id,
          actor_name: ctx.user.google_user_name,
          details: { id: 'setting.recommendationsDigest', enabled },
          message: enabled ? 'Recommendations digest: enabled' : 'Recommendations digest: disabled',
          organization_id: organizationId,
        });
      }

      return {
        settings: updatedSettings,
      };
    }),

  updateMemberSpendLimits: organizationAdminMutationProcedure
    .input(
      OrganizationIdInputSchema.extend({
        enabled: z.boolean(),
        includeByok: z.boolean().optional(),
      })
    )
    .mutation(async ({ input: { organizationId, enabled, includeByok }, ctx }) => {
      await db.transaction(async tx => {
        const [organization] = await tx
          .select({
            deletedAt: organizations.deleted_at,
            requireSeats: organizations.require_seats,
            settings: organizations.settings,
          })
          .from(organizations)
          .where(eq(organizations.id, organizationId))
          .for('update');
        if (!organization || organization.deletedAt) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
        }
        if (!organization.requireSeats) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'This organization always enforces configured member limits.',
          });
        }
        const { settings } = organization;
        const changes: string[] = [];
        if ((settings.enable_usage_limits === true) !== enabled) {
          changes.push(`Member spending limits: ${enabled ? 'enabled' : 'disabled'}`);
        }
        if (includeByok !== undefined && settings.include_byok_in_usage_limits !== includeByok) {
          changes.push(`Count estimated BYOK usage: ${includeByok ? 'enabled' : 'disabled'}`);
        }
        if (changes.length === 0) return;

        // Keep unrelated keys from the locked JSONB value, including settings from newer builds.
        await tx
          .update(organizations)
          .set({
            settings: {
              ...settings,
              enable_usage_limits: enabled,
              ...(includeByok !== undefined && { include_byok_in_usage_limits: includeByok }),
            },
          })
          .where(eq(organizations.id, organizationId));
        await createAuditLog({
          action: 'organization.settings.change',
          actor_email: ctx.user.google_user_email,
          actor_id: ctx.user.id,
          actor_name: ctx.user.google_user_name,
          message: changes.join('; '),
          organization_id: organizationId,
          tx,
        });
      });
      return { enabled };
    }),

  updateLocalSessionSync: organizationAdminMutationProcedure
    .input(
      OrganizationIdInputSchema.extend({ localSessionSync: OrganizationLocalSessionSyncSchema })
    )
    .output(z.object({ localSessionSync: OrganizationLocalSessionSyncSchema }))
    .mutation(async ({ input, ctx }) => {
      if (!isLocalSessionSyncPolicyAvailable()) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Local session sync policy is unavailable.',
        });
      }

      const { organizationId, localSessionSync } = input;
      await withOrganizationSettingsWrite(organizationId, async tx => {
        await mutateOrganizationSettings(
          organizationId,
          async organization => {
            if (organization.deleted_at) {
              throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
            }
            const current =
              organization.settings.localSessionSync === undefined
                ? 'allow'
                : organization.settings.localSessionSync;
            if (current === localSessionSync) {
              return organization.settings;
            }
            await createAuditLog({
              action: 'organization.settings.change',
              actor_email: ctx.user.google_user_email,
              actor_id: ctx.user.id,
              actor_name: ctx.user.google_user_name,
              message: `Local v2 session sync: ${localSessionSync === 'allow' ? 'allowed' : 'denied'}`,
              organization_id: organizationId,
              tx,
            });
            return { ...organization.settings, localSessionSync };
          },
          tx
        );
      });
      return { localSessionSync };
    }),

  // Browser automation policy: owners and admins decide whether members get browser
  // tools, whether the bundled browser is the only backend, and which origins every
  // member's client treats as already granted.
  updateBrowserControl: organizationAdminMutationProcedure
    .input(UpdateBrowserControlInputSchema)
    .output(BrowserControlResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, browserControl, browserAllowedOrigins } = input;

      const existingOrg = await getOrganizationById(organizationId);
      if (!existingOrg) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }

      const nextPolicy: OrganizationBrowserPolicy = {
        browserControl,
        browserAllowedOrigins: normalizeBrowserOrigins(browserAllowedOrigins),
      };

      const updatedSettings = await withOrganizationSettingsWrite(organizationId, async tx => {
        let previousPolicy = resolveOrganizationBrowserPolicy(existingOrg);
        const settings = await mutateOrganizationSettings(
          organizationId,
          organization => {
            previousPolicy = resolveOrganizationBrowserPolicy(organization);
            if (
              previousPolicy.browserControl === nextPolicy.browserControl &&
              previousPolicy.browserAllowedOrigins.join('\n') ===
                nextPolicy.browserAllowedOrigins.join('\n')
            ) {
              return organization.settings;
            }
            return {
              ...organization.settings,
              browserControl: nextPolicy.browserControl,
              browserAllowedOrigins: nextPolicy.browserAllowedOrigins,
            };
          },
          tx
        );

        if (
          previousPolicy.browserControl !== nextPolicy.browserControl ||
          previousPolicy.browserAllowedOrigins.join('\n') !==
            nextPolicy.browserAllowedOrigins.join('\n')
        ) {
          await createAuditLog({
            action: 'organization.settings.change',
            actor_email: ctx.user.google_user_email,
            actor_id: ctx.user.id,
            actor_name: ctx.user.google_user_name,
            details: {
              id: 'setting.browserControl',
              policy: nextPolicy.browserControl,
              origins: nextPolicy.browserAllowedOrigins,
            },
            message: createBrowserControlMessage(nextPolicy),
            organization_id: organizationId,
            tx,
          });
        }

        return settings;
      });

      return resolveOrganizationBrowserPolicy({ settings: updatedSettings });
    }),
});
