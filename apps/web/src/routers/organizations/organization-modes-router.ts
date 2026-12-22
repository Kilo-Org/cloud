import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationMemberProcedure,
  organizationMemberMutationProcedure,
  effectiveMembershipRole,
  assertOrganizationSso,
  resolveOrganizationAccessWithRoles,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  MODE_NAME_MAX_LENGTH,
  MODE_SLUG_MAX_LENGTH,
  MODE_SLUG_PATTERN,
  ORGANIZATION_MANAGE_ROLES,
} from '@kilocode/app-shared/organizations';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import {
  createOrganizationMode,
  deleteOrganizationMode,
  getAllOrganizationModes,
  getOrganizationModeById,
  getOrganizationModeBySlug,
  type OrganizationMode,
  updateOrganizationMode,
} from '@/lib/organizations/organization-modes';
import {
  OrganizationModeConfigSchema,
  type OrganizationModeConfig,
  type OrganizationSettings,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import {
  adminAuditErrorCode,
  organizationActionTarget,
  recordAdminAction,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import type { AuditModeFieldChange } from '@kilocode/app-shared/organizations';
import {
  getOrganizationById,
  mutateOrganizationSettings,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { successResult } from '@kilocode/web-shared/lib/maybe-result';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { invalidateOrganizationEntitlementCache } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import { loadEffectiveMembershipRows } from '@kilocode/web-shared/lib/organizations/effective-membership';
import {
  canonicalSettingsFrom,
  readOrganizationGroupPolicySettingsRow,
} from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies.server';
import { eq } from 'drizzle-orm';
import { organizations, type Organization } from '@kilocode/db/schema';
import {
  DEFAULT_ORGANIZATION_AUTO_MODEL_SETTINGS,
  MAX_ORGANIZATION_AUTO_ROUTES,
  assertOrganizationAutoEligible,
  assertOrganizationAutoWriteEnabled,
  hasOrganizationAutoRoute,
  validateOrganizationAutoTarget,
} from '@kilocode/web-shared/lib/organizations/organization-auto-model';

const ModeConfigInputSchema = OrganizationModeConfigSchema.partial();
const RouteModelInputSchema = z
  .string()
  .trim()
  .nullable()
  .transform(value => (value === '' ? null : value))
  .optional();

const CreateModeInputSchema = OrganizationIdInputSchema.extend({
  name: z
    .string()
    .min(1, 'Mode name is required')
    .max(MODE_NAME_MAX_LENGTH, `Mode name must be ${MODE_NAME_MAX_LENGTH} characters or fewer`),
  slug: z
    .string()
    .min(1, 'Mode slug is required')
    .max(MODE_SLUG_MAX_LENGTH, `Mode slug must be ${MODE_SLUG_MAX_LENGTH} characters or fewer`)
    .regex(
      MODE_SLUG_PATTERN,
      'Mode slug must contain only lowercase letters, numbers, and hyphens'
    ),
  config: ModeConfigInputSchema.optional(),
  route_model: RouteModelInputSchema,
});

const UpdateModeInputSchema = OrganizationIdInputSchema.extend({
  modeId: z.uuid(),
  name: z
    .string()
    .min(1, 'Mode name is required')
    .max(MODE_NAME_MAX_LENGTH, `Mode name must be ${MODE_NAME_MAX_LENGTH} characters or fewer`)
    .optional(),
  slug: z
    .string()
    .min(1, 'Mode slug is required')
    .max(MODE_SLUG_MAX_LENGTH, `Mode slug must be ${MODE_SLUG_MAX_LENGTH} characters or fewer`)
    .regex(MODE_SLUG_PATTERN, 'Mode slug must contain only lowercase letters, numbers, and hyphens')
    .optional(),
  config: ModeConfigInputSchema.optional(),
  route_model: RouteModelInputSchema,
});

const DeleteModeInputSchema = OrganizationIdInputSchema.extend({
  modeId: z.uuid(),
  preserve_route: z.boolean().optional(),
  route_model: RouteModelInputSchema,
});

const ModeIdInputSchema = OrganizationIdInputSchema.extend({
  modeId: z.uuid(),
});

const BUILT_IN_MODE_SLUGS = new Set(['architect', 'code', 'ask', 'debug', 'orchestrator']);

function getOrganizationAutoSettings(
  settings: OrganizationSettings
): typeof DEFAULT_ORGANIZATION_AUTO_MODEL_SETTINGS {
  return settings.org_auto_model ?? DEFAULT_ORGANIZATION_AUTO_MODEL_SETTINGS;
}

type OrganizationAccessContext = Parameters<typeof resolveOrganizationAccessWithRoles>[0];

/**
 * Records a resolver-level mode write that a staff or support admission
 * escalated past the member builder. recordAdminAction marks the enclosing
 * audit scope, so the middleware admission is never written twice. A real
 * member writes nothing.
 */
async function recordElevatedModeWrite(
  ctx: OrganizationAccessContext,
  organizationId: string,
  path: string,
  elevated: boolean,
  metadata: Record<string, unknown>,
  error?: unknown
): Promise<void> {
  if (!elevated) return;
  const entry = {
    action: 'organization.elevated_write' as const,
    target: organizationActionTarget(organizationId),
    message: `${path} (staff-elevated organization write)`,
    metadata: { path, ...metadata },
  };
  await recordAdminAction(
    ctx,
    error === undefined
      ? entry
      : { ...entry, outcome: 'failure', errorCode: adminAuditErrorCode(error) }
  );
}

const MAX_MODE_MUTATION_ATTEMPTS = 3;

class RetryModeMutationError extends Error {
  constructor() {
    super('Retry mode mutation after concurrent organization change');
    this.name = 'RetryModeMutationError';
  }
}

function modeMutationConflictError(): TRPCError {
  return new TRPCError({
    code: 'CONFLICT',
    message: 'Organization settings changed concurrently; please retry.',
  });
}

function requireModeMutationResult(
  mode: OrganizationMode | null | undefined,
  message: string
): OrganizationMode {
  if (!mode) {
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message });
  }
  return mode;
}

type OrganizationManageAccess = Awaited<ReturnType<typeof resolveOrganizationAccessWithRoles>>;

async function organizationAutoPolicyFingerprint(
  organization: Pick<Organization, 'id' | 'plan' | 'settings'>,
  client: typeof db | DrizzleTransaction = db
): Promise<string> {
  const { settings } = organization;
  const { defaultPolicies } = canonicalSettingsFrom(
    await readOrganizationGroupPolicySettingsRow(client, organization.id),
    organization.id
  );
  // Validation reads only the default model_access policy. Unrelated policy
  // revisions (membership, seat, plan, and named-policy edits) must not
  // invalidate preflight validation and trigger spurious retries.
  const defaultModelAccessPolicy =
    defaultPolicies.find(policy => policy.type === 'model_access') ?? null;
  return JSON.stringify({
    plan: organization.plan,
    provider_allow_list: settings.provider_allow_list ?? null,
    model_deny_list: settings.model_deny_list ?? null,
    model_allow_list: settings.model_allow_list ?? null,
    disable_new_models: settings.disable_new_models ?? null,
    data_collection: settings.data_collection ?? null,
    default_model_access_policy: defaultModelAccessPolicy,
  });
}

/**
 * Re-checks that the caller still holds the route-management admission while
 * holding the organizations row lock. Real members are verified against the
 * locked transaction's membership rows; staff and support admissions are
 * re-resolved so a revoked grant cannot reuse the preflight authorization.
 */
async function revalidateOrganizationManageAccess(
  ctx: OrganizationAccessContext,
  organizationId: string,
  prefetchedAccess: OrganizationManageAccess,
  tx: DrizzleTransaction
): Promise<OrganizationManageAccess> {
  if (prefetchedAccess.kind === 'member') {
    const membershipRows = await loadEffectiveMembershipRows(ctx.user.id, organizationId, tx);
    if (effectiveMembershipRole(membershipRows, ORGANIZATION_MANAGE_ROLES)) {
      await assertOrganizationSso(ctx, organizationId);
      return prefetchedAccess;
    }
  }
  return resolveOrganizationAccessWithRoles(ctx, organizationId, ORGANIZATION_MANAGE_ROLES);
}

async function assertModeSlugAvailable(
  organizationId: string,
  slug: string,
  excludeModeId?: string
): Promise<void> {
  const existing = await getOrganizationModeBySlug(organizationId, slug);
  if (existing && existing.id !== excludeModeId) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: `A mode with slug "${slug}" already exists in this organization`,
    });
  }
}

async function validateOrganizationAutoRouteModel(
  organization: Pick<Organization, 'id' | 'plan' | 'settings'>,
  routeModel: string | null
): Promise<string | null> {
  assertOrganizationAutoEligible(organization);
  if (routeModel === null) {
    return null;
  }
  const validation = await validateOrganizationAutoTarget(organization, routeModel, {
    read: { fromDb: db },
  });
  if (validation.kind === 'error') {
    throw new TRPCError({ code: 'BAD_REQUEST', message: validation.message });
  }
  return validation.modelId;
}

function applyOrganizationAutoRouteChange(
  organization: Pick<Organization, 'settings' | 'plan'>,
  modeSlug: string,
  validatedRouteModel: string | null
): OrganizationSettings {
  assertOrganizationAutoEligible(organization);
  const orgAutoModel = getOrganizationAutoSettings(organization.settings);
  const currentRoute = orgAutoModel.routes[modeSlug];
  if (validatedRouteModel === null && !currentRoute) {
    return organization.settings;
  }

  const routes = { ...orgAutoModel.routes };
  if (validatedRouteModel === null) {
    delete routes[modeSlug];
  } else {
    if (currentRoute === validatedRouteModel) {
      return organization.settings;
    }
    routes[modeSlug] = validatedRouteModel;
  }

  if (Object.keys(routes).length > MAX_ORGANIZATION_AUTO_ROUTES) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Organization Auto supports at most ${MAX_ORGANIZATION_AUTO_ROUTES} routes.`,
    });
  }

  return {
    ...organization.settings,
    org_auto_model: { ...orgAutoModel, routes },
  };
}

function createModeUpdateAuditMessage(
  existingMode: OrganizationMode,
  updates: { name?: string; slug?: string; config?: Partial<OrganizationModeConfig> }
): string {
  const changes: string[] = [];
  if (updates.name && updates.name !== existingMode.name) {
    changes.push(`name: "${existingMode.name}" → "${updates.name}"`);
  }
  if (updates.slug && updates.slug !== existingMode.slug) {
    changes.push(`slug: "${existingMode.slug}" → "${updates.slug}"`);
  }
  if (updates.config) {
    const auditConfig = updates.config;
    const configChanges: string[] = [];

    if (
      'roleDefinition' in auditConfig &&
      auditConfig.roleDefinition !== existingMode.config.roleDefinition
    ) {
      const oldValue = existingMode.config.roleDefinition || '(empty)';
      const newValue = auditConfig.roleDefinition || '(empty)';
      configChanges.push(
        `roleDefinition: "${oldValue.substring(0, 50)}${oldValue.length > 50 ? '...' : ''}" → "${newValue.substring(0, 50)}${newValue.length > 50 ? '...' : ''}"`
      );
    }
    if ('whenToUse' in auditConfig && auditConfig.whenToUse !== existingMode.config.whenToUse) {
      const oldValue = existingMode.config.whenToUse || '(empty)';
      const newValue = auditConfig.whenToUse || '(empty)';
      configChanges.push(
        `whenToUse: "${oldValue.substring(0, 50)}${oldValue.length > 50 ? '...' : ''}" → "${newValue.substring(0, 50)}${newValue.length > 50 ? '...' : ''}"`
      );
    }
    if (
      'description' in auditConfig &&
      auditConfig.description !== existingMode.config.description
    ) {
      const oldValue = existingMode.config.description || '(empty)';
      const newValue = auditConfig.description || '(empty)';
      configChanges.push(
        `description: "${oldValue.substring(0, 50)}${oldValue.length > 50 ? '...' : ''}" → "${newValue.substring(0, 50)}${newValue.length > 50 ? '...' : ''}"`
      );
    }
    if (
      'customInstructions' in auditConfig &&
      auditConfig.customInstructions !== existingMode.config.customInstructions
    ) {
      const oldValue = existingMode.config.customInstructions || '(empty)';
      const newValue = auditConfig.customInstructions || '(empty)';
      configChanges.push(
        `customInstructions: "${oldValue.substring(0, 50)}${oldValue.length > 50 ? '...' : ''}" → "${newValue.substring(0, 50)}${newValue.length > 50 ? '...' : ''}"`
      );
    }
    if (
      auditConfig.groups !== undefined &&
      existingMode.config.groups !== undefined &&
      JSON.stringify(auditConfig.groups) !== JSON.stringify(existingMode.config.groups)
    ) {
      const oldValue = JSON.stringify(existingMode.config.groups);
      const newValue = JSON.stringify(auditConfig.groups);
      configChanges.push(
        `groups: ${oldValue.substring(0, 50)}${oldValue.length > 50 ? '...' : ''} → ${newValue.substring(0, 50)}${newValue.length > 50 ? '...' : ''}`
      );
    }

    if (configChanges.length > 0) {
      changes.push(...configChanges);
    } else {
      changes.push('config updated (no property changes detected)');
    }
  }

  return `Updated mode "${existingMode.name}"${changes.length > 0 ? `: ${changes.join(', ')}` : ''}`;
}

/**
 * The fields one mode update actually changed, for the row's structured
 * `details`.
 *
 * The web `message` keeps its own builder unchanged. This list exists because
 * the message cannot be parsed reliably: it truncates prose to fifty characters
 * and prints `(empty)` for an absent value, so a stored `null` against an
 * incoming `''` reads there as `(empty) → (empty)` — a change the reader's
 * language cannot state, because nothing changed. Comparing the normalised text
 * drops that phantom pair, and prose fields travel as their label alone.
 */
function modeUpdateFields(
  existingMode: OrganizationMode,
  updates: { name?: string; slug?: string; config?: Partial<OrganizationModeConfig> }
): AuditModeFieldChange[] {
  const fields: AuditModeFieldChange[] = [];
  if (updates.name && updates.name !== existingMode.name) {
    fields.push({ field: 'name', previous: existingMode.name, next: updates.name });
  }
  if (updates.slug && updates.slug !== existingMode.slug) {
    fields.push({ field: 'slug', previous: existingMode.slug, next: updates.slug });
  }
  const auditConfig = updates.config;
  if (!auditConfig) {
    return fields;
  }
  const proseFields = ['roleDefinition', 'whenToUse', 'description', 'customInstructions'] as const;
  for (const field of proseFields) {
    const next = auditConfig[field];
    if (next === undefined) {
      continue;
    }
    // An absent value reads as empty on both sides: the stored column keeps
    // `null` where the incoming config carries `''`, and that is no change.
    if ((next ?? '') !== (existingMode.config[field] ?? '')) {
      fields.push({ field });
    }
  }
  if (
    auditConfig.groups !== undefined &&
    existingMode.config.groups !== undefined &&
    JSON.stringify(auditConfig.groups) !== JSON.stringify(existingMode.config.groups)
  ) {
    fields.push({ field: 'groups' });
  }
  return fields;
}

async function withOrganizationEntitlementInvalidation<T>(
  organizationId: string,
  run: (tx: DrizzleTransaction) => Promise<T>
): Promise<T> {
  const result = await db.transaction(run);
  invalidateOrganizationEntitlementCache(organizationId);
  return result;
}

export const organizationModesRouter = createTRPCRouter({
  create: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsWrite, utsOrganizationBound: true })
    .input(CreateModeInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, name, slug, config, route_model } = input;
      let elevated = false;
      let autoWriteEnabledChecked = false;

      const ensureAutoWriteEnabled = async () => {
        if (autoWriteEnabledChecked) return;
        await assertOrganizationAutoWriteEnabled(ctx.user.id);
        autoWriteEnabledChecked = true;
      };

      let createdMode: OrganizationMode | null | undefined;
      for (let attempt = 0; ; attempt++) {
        elevated = false;
        createdMode = undefined;
        let routeAuditMessage: string | undefined;
        let validatedRouteModel: string | null = null;
        let policyFingerprint: string | undefined;
        let manageAccess: OrganizationManageAccess | undefined;

        try {
          const organization = await getOrganizationById(organizationId);
          if (!organization) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Organization not found',
            });
          }

          if (route_model !== undefined) {
            await ensureAutoWriteEnabled();
            assertOrganizationAutoEligible(organization);
            manageAccess = await resolveOrganizationAccessWithRoles(
              ctx,
              organizationId,
              ORGANIZATION_MANAGE_ROLES
            );
            if (manageAccess.kind !== 'member') elevated = true;
            if (route_model !== null) {
              policyFingerprint = await organizationAutoPolicyFingerprint(organization);
            }
            try {
              validatedRouteModel = await validateOrganizationAutoRouteModel(
                organization,
                route_model
              );
            } catch (error) {
              if (error instanceof TRPCError && error.code === 'BAD_REQUEST') {
                await assertModeSlugAvailable(organizationId, slug);
              }
              throw error;
            }
          }

          await withOrganizationEntitlementInvalidation(organizationId, async tx => {
            if (route_model === undefined) {
              createdMode = await createOrganizationMode(
                organizationId,
                ctx.user.id,
                name,
                slug,
                config,
                tx
              );

              if (!createdMode) {
                throw new TRPCError({
                  code: 'CONFLICT',
                  message: `A mode with slug "${slug}" already exists in this organization`,
                });
              }
            } else {
              await mutateOrganizationSettings(
                organizationId,
                async lockedOrganization => {
                  if (
                    policyFingerprint !== undefined &&
                    (await organizationAutoPolicyFingerprint(lockedOrganization, tx)) !==
                      policyFingerprint
                  ) {
                    throw new RetryModeMutationError();
                  }

                  if (!manageAccess) {
                    throw new RetryModeMutationError();
                  }
                  const currentAccess = await revalidateOrganizationManageAccess(
                    ctx,
                    organizationId,
                    manageAccess,
                    tx
                  );
                  if (currentAccess.kind !== 'member') elevated = true;

                  createdMode = await createOrganizationMode(
                    organizationId,
                    ctx.user.id,
                    name,
                    slug,
                    config,
                    tx
                  );

                  if (!createdMode) {
                    throw new TRPCError({
                      code: 'CONFLICT',
                      message: `A mode with slug "${slug}" already exists in this organization`,
                    });
                  }

                  const previousRoute =
                    lockedOrganization.settings.org_auto_model?.routes[createdMode.slug];
                  const nextSettings = applyOrganizationAutoRouteChange(
                    lockedOrganization,
                    createdMode.slug,
                    validatedRouteModel
                  );

                  const nextRoute = nextSettings.org_auto_model?.routes[createdMode.slug];
                  if (previousRoute !== nextRoute) {
                    routeAuditMessage = nextRoute
                      ? `Organization Auto route set: "${createdMode.slug}" → "${nextRoute}"`
                      : `Organization Auto route cleared: "${createdMode.slug}"${previousRoute ? ` (was "${previousRoute}")` : ''}`;
                  }

                  return nextSettings;
                },
                tx
              );
            }

            if (!createdMode) {
              throw new TRPCError({
                code: 'INTERNAL_SERVER_ERROR',
                message: 'Mode creation failed',
              });
            }

            await createAuditLog({
              action: 'organization.mode.create',
              actor_email: ctx.user.google_user_email,
              actor_id: ctx.user.id,
              actor_name: ctx.user.google_user_name,
              details: { id: 'mode.identity', name, slug },
              message: `Created mode "${name}" with slug "${slug}": ${JSON.stringify(config)}${routeAuditMessage ? `, ${routeAuditMessage}` : ''}`,
              organization_id: organizationId,
              tx,
            });
          });
        } catch (error) {
          if (error instanceof RetryModeMutationError) {
            if (attempt + 1 >= MAX_MODE_MUTATION_ATTEMPTS) {
              const conflictError = modeMutationConflictError();
              await recordElevatedModeWrite(
                ctx,
                organizationId,
                'organizations.modes.create',
                elevated,
                { slug },
                conflictError
              );
              throw conflictError;
            }
            continue;
          }
          await recordElevatedModeWrite(
            ctx,
            organizationId,
            'organizations.modes.create',
            elevated,
            { slug },
            error
          );
          throw error;
        }
        break;
      }

      const created = requireModeMutationResult(createdMode, 'Mode creation failed');

      await recordElevatedModeWrite(ctx, organizationId, 'organizations.modes.create', elevated, {
        slug,
      });

      return { mode: created };
    }),

  list: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead })
    .input(OrganizationIdInputSchema)
    .query(async ({ input }) => {
      const { organizationId } = input;

      return { modes: await getAllOrganizationModes(organizationId) };
    }),

  getById: organizationMemberProcedure.input(ModeIdInputSchema).query(async ({ input }) => {
    const { modeId, organizationId } = input;

    const mode = await getOrganizationModeById(organizationId, modeId);

    if (!mode) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Mode not found',
      });
    }

    return { mode };
  }),

  update: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsWrite, utsOrganizationBound: true })
    .input(UpdateModeInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { modeId, organizationId, route_model, ...updates } = input;
      let elevated = false;
      let autoWriteEnabledChecked = false;

      const ensureAutoWriteEnabled = async () => {
        if (autoWriteEnabledChecked) return;
        await assertOrganizationAutoWriteEnabled(ctx.user.id);
        autoWriteEnabledChecked = true;
      };

      const hasModeUpdates =
        updates.name !== undefined || updates.slug !== undefined || updates.config !== undefined;
      let existingMode: OrganizationMode | undefined;
      let updatedMode: OrganizationMode | null | undefined;

      for (let attempt = 0; ; attempt++) {
        elevated = false;
        existingMode = undefined;
        updatedMode = undefined;
        const routeAuditChanges: string[] = [];
        let validatedRouteModel: string | null = null;
        let policyFingerprint: string | undefined;
        let useOrganizationLock: boolean;
        let manageAccess: OrganizationManageAccess | undefined;
        let pendingManageAccessError: TRPCError | undefined;
        let prefetchedRouteAccessRequested = false;

        try {
          const organization = await getOrganizationById(organizationId);
          if (!organization) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Organization not found',
            });
          }

          const prefetchRouteManageAccess = async () => {
            prefetchedRouteAccessRequested = true;
            try {
              manageAccess = await resolveOrganizationAccessWithRoles(
                ctx,
                organizationId,
                ORGANIZATION_MANAGE_ROLES
              );
            } catch (error) {
              if (error instanceof TRPCError && error.code === 'UNAUTHORIZED') {
                pendingManageAccessError = error;
                return;
              }
              throw error;
            }
          };

          if (route_model !== undefined) {
            await ensureAutoWriteEnabled();
            assertOrganizationAutoEligible(organization);
            manageAccess = await resolveOrganizationAccessWithRoles(
              ctx,
              organizationId,
              ORGANIZATION_MANAGE_ROLES
            );
            prefetchedRouteAccessRequested = true;
            if (manageAccess.kind !== 'member') elevated = true;
            const prefetchedMode = await getOrganizationModeById(organizationId, modeId);
            if (!prefetchedMode) {
              throw new TRPCError({ code: 'NOT_FOUND', message: 'Mode not found' });
            }
            if (route_model !== null) {
              policyFingerprint = await organizationAutoPolicyFingerprint(organization);
            }
            try {
              validatedRouteModel = await validateOrganizationAutoRouteModel(
                organization,
                route_model
              );
            } catch (error) {
              if (error instanceof TRPCError && error.code === 'BAD_REQUEST') {
                const prefetchedRoutes = getOrganizationAutoSettings(organization.settings).routes;
                const prefetchedSourceHasRoute = hasOrganizationAutoRoute(
                  prefetchedRoutes,
                  prefetchedMode.slug
                );
                if (
                  prefetchedSourceHasRoute &&
                  updates.slug !== undefined &&
                  updates.slug !== prefetchedMode.slug
                ) {
                  if (hasOrganizationAutoRoute(prefetchedRoutes, updates.slug)) {
                    throw new TRPCError({
                      code: 'CONFLICT',
                      message: `Organization Auto route already exists for mode "${updates.slug}"`,
                    });
                  }
                }
                if (updates.slug !== undefined && updates.slug !== prefetchedMode.slug) {
                  await assertModeSlugAvailable(organizationId, updates.slug, modeId);
                }
              }
              throw error;
            }
            useOrganizationLock = true;
          } else if (updates.slug === undefined) {
            useOrganizationLock = false;
          } else {
            const prefetchedMode = await getOrganizationModeById(organizationId, modeId);
            if (prefetchedMode !== null && updates.slug === prefetchedMode.slug) {
              useOrganizationLock = false;
            } else {
              useOrganizationLock = true;
              const prefetchedSourceHasRoute =
                prefetchedMode !== null &&
                hasOrganizationAutoRoute(
                  getOrganizationAutoSettings(organization.settings).routes,
                  prefetchedMode.slug
                );
              if (prefetchedSourceHasRoute && updates.slug !== prefetchedMode.slug) {
                await prefetchRouteManageAccess();
              }
            }
          }

          await withOrganizationEntitlementInvalidation(organizationId, async tx => {
            if (!useOrganizationLock) {
              const lockedMode = await getOrganizationModeById(organizationId, modeId, tx, true);
              if (!lockedMode) {
                throw new TRPCError({
                  code: 'NOT_FOUND',
                  message: 'Mode not found',
                });
              }
              existingMode = lockedMode;

              if (updates.slug !== undefined && lockedMode.slug !== updates.slug) {
                throw new RetryModeMutationError();
              }

              if (hasModeUpdates) {
                updatedMode = await updateOrganizationMode(organizationId, modeId, updates, tx);

                if (!updatedMode) {
                  throw new TRPCError({
                    code: 'CONFLICT',
                    message: `A mode with slug "${updates.slug}" already exists in this organization`,
                  });
                }
              } else {
                throw new TRPCError({ code: 'BAD_REQUEST', message: 'No mode updates provided' });
              }
            } else {
              await mutateOrganizationSettings(
                organizationId,
                async lockedOrganization => {
                  if (
                    policyFingerprint !== undefined &&
                    (await organizationAutoPolicyFingerprint(lockedOrganization, tx)) !==
                      policyFingerprint
                  ) {
                    throw new RetryModeMutationError();
                  }

                  const lockedMode = await getOrganizationModeById(
                    organizationId,
                    modeId,
                    tx,
                    true
                  );
                  if (!lockedMode) {
                    throw new TRPCError({
                      code: 'NOT_FOUND',
                      message: 'Mode not found',
                    });
                  }
                  existingMode = lockedMode;

                  const orgAutoModel = getOrganizationAutoSettings(lockedOrganization.settings);
                  const routes = { ...orgAutoModel.routes };
                  const nextSlug = updates.slug ?? lockedMode.slug;
                  const slugChanged = nextSlug !== lockedMode.slug;
                  const sourceHasRoute = hasOrganizationAutoRoute(routes, lockedMode.slug);
                  const initialRoute = routes[lockedMode.slug];

                  let nextSettings = lockedOrganization.settings;
                  let routeAccessChecked = false;
                  const ensureRouteAccess = async () => {
                    if (routeAccessChecked) return;
                    if (!prefetchedRouteAccessRequested) {
                      throw new RetryModeMutationError();
                    }
                    if (pendingManageAccessError) {
                      throw pendingManageAccessError;
                    }
                    if (!manageAccess) {
                      throw new RetryModeMutationError();
                    }
                    const currentAccess = await revalidateOrganizationManageAccess(
                      ctx,
                      organizationId,
                      manageAccess,
                      tx
                    );
                    if (currentAccess.kind !== 'member') elevated = true;
                    routeAccessChecked = true;
                  };

                  if (sourceHasRoute && slugChanged) {
                    await ensureRouteAccess();
                    if (hasOrganizationAutoRoute(routes, nextSlug)) {
                      throw new TRPCError({
                        code: 'CONFLICT',
                        message: `Organization Auto route already exists for mode "${nextSlug}"`,
                      });
                    }

                    const targetModelId = routes[lockedMode.slug];
                    delete routes[lockedMode.slug];
                    routes[nextSlug] = targetModelId;
                    routeAuditChanges.push(
                      `Organization Auto route migrated: "${lockedMode.slug}" → "${nextSlug}" (${targetModelId})`
                    );

                    nextSettings = {
                      ...lockedOrganization.settings,
                      org_auto_model: {
                        ...orgAutoModel,
                        routes,
                      },
                    };
                  }

                  if (route_model !== undefined) {
                    await ensureRouteAccess();
                  }

                  if (hasModeUpdates) {
                    updatedMode = await updateOrganizationMode(organizationId, modeId, updates, tx);

                    if (!updatedMode) {
                      throw new TRPCError({
                        code: 'CONFLICT',
                        message: `A mode with slug "${updates.slug}" already exists in this organization`,
                      });
                    }
                  } else if (route_model !== undefined) {
                    updatedMode = lockedMode;
                  } else {
                    throw new TRPCError({
                      code: 'BAD_REQUEST',
                      message: 'No mode updates provided',
                    });
                  }

                  if (route_model !== undefined) {
                    const previousRoute = nextSettings.org_auto_model?.routes[nextSlug];
                    nextSettings = applyOrganizationAutoRouteChange(
                      { ...lockedOrganization, settings: nextSettings },
                      nextSlug,
                      validatedRouteModel
                    );
                    const nextRoute = nextSettings.org_auto_model?.routes[nextSlug];
                    if (previousRoute !== nextRoute) {
                      if (slugChanged) {
                        routeAuditChanges.length = 0;
                        routeAuditChanges.push(
                          nextRoute
                            ? `Organization Auto route: "${lockedMode.slug}"${initialRoute ? ` "${initialRoute}"` : ''} → "${nextSlug}" "${nextRoute}"`
                            : `Organization Auto route removed: "${lockedMode.slug}"${initialRoute ? ` (was "${initialRoute}")` : ''}`
                        );
                      } else {
                        routeAuditChanges.push(
                          nextRoute
                            ? `Organization Auto route: "${nextSlug}" ${previousRoute ? `"${previousRoute}" → ` : 'set to '}"${nextRoute}"`
                            : `Organization Auto route cleared: "${nextSlug}"${previousRoute ? ` (was "${previousRoute}")` : ''}`
                        );
                      }
                    }
                  }

                  return nextSettings;
                },
                tx
              );
            }

            if (!existingMode) {
              throw new TRPCError({
                code: 'INTERNAL_SERVER_ERROR',
                message: 'Mode update failed',
              });
            }

            if (hasModeUpdates || routeAuditChanges.length > 0) {
              // The structured fields come from the change list, not from parsing
              // the sentence: an auto-route move is its own field, and a prose field
              // reads as its label alone.
              const changedFields = modeUpdateFields(existingMode, updates);
              if (routeAuditChanges.length > 0) {
                changedFields.push({ field: 'autoRoute' });
              }
              await createAuditLog({
                action: 'organization.mode.update',
                actor_email: ctx.user.google_user_email,
                actor_id: ctx.user.id,
                actor_name: ctx.user.google_user_name,
                details: {
                  id: 'mode.update',
                  name: updates.name ?? existingMode.name,
                  slug: updates.slug ?? existingMode.slug,
                  fields: changedFields,
                },
                message: `${createModeUpdateAuditMessage(existingMode, updates)}${routeAuditChanges.length > 0 ? `, ${routeAuditChanges.join(', ')}` : ''}`,
                organization_id: existingMode.organization_id,
                tx,
              });
            }
          });
        } catch (error) {
          if (error instanceof RetryModeMutationError) {
            if (attempt + 1 >= MAX_MODE_MUTATION_ATTEMPTS) {
              const conflictError = modeMutationConflictError();
              await recordElevatedModeWrite(
                ctx,
                organizationId,
                'organizations.modes.update',
                elevated,
                { modeId },
                conflictError
              );
              throw conflictError;
            }
            continue;
          }
          await recordElevatedModeWrite(
            ctx,
            organizationId,
            'organizations.modes.update',
            elevated,
            { modeId },
            error
          );
          throw error;
        }
        break;
      }

      const updated = requireModeMutationResult(updatedMode, 'Mode update failed');

      await recordElevatedModeWrite(ctx, organizationId, 'organizations.modes.update', elevated, {
        modeId,
      });

      return { mode: updated };
    }),

  delete: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsWrite, utsOrganizationBound: true })
    .input(DeleteModeInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { modeId, organizationId, preserve_route = false, route_model } = input;
      let elevated = false;
      let autoWriteEnabledChecked = false;

      const ensureAutoWriteEnabled = async () => {
        if (autoWriteEnabledChecked) return;
        await assertOrganizationAutoWriteEnabled(ctx.user.id);
        autoWriteEnabledChecked = true;
      };

      for (let attempt = 0; ; attempt++) {
        elevated = false;
        const routeAuditChanges: string[] = [];
        let validatedRouteModel: string | null = null;
        let policyFingerprint: string | undefined;
        let useOrganizationLock: boolean;
        let manageAccess: OrganizationManageAccess | undefined;
        let pendingManageAccessError: TRPCError | undefined;
        let prefetchedRouteAccessRequested = false;

        try {
          const organization = await getOrganizationById(organizationId);
          if (!organization) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Organization not found',
            });
          }

          const prefetchRouteManageAccess = async () => {
            prefetchedRouteAccessRequested = true;
            try {
              manageAccess = await resolveOrganizationAccessWithRoles(
                ctx,
                organizationId,
                ORGANIZATION_MANAGE_ROLES
              );
            } catch (error) {
              if (error instanceof TRPCError && error.code === 'UNAUTHORIZED') {
                pendingManageAccessError = error;
                return;
              }
              throw error;
            }
          };

          let prefetchedMode: OrganizationMode | null | undefined;

          if (route_model !== undefined) {
            await ensureAutoWriteEnabled();
            assertOrganizationAutoEligible(organization);
            manageAccess = await resolveOrganizationAccessWithRoles(
              ctx,
              organizationId,
              ORGANIZATION_MANAGE_ROLES
            );
            prefetchedRouteAccessRequested = true;
            if (manageAccess.kind !== 'member') elevated = true;
            prefetchedMode = await getOrganizationModeById(organizationId, modeId);
            if (!prefetchedMode) {
              throw new TRPCError({ code: 'NOT_FOUND', message: 'Mode not found' });
            }
            if (!(preserve_route && BUILT_IN_MODE_SLUGS.has(prefetchedMode.slug))) {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: 'Route updates can only be preserved when reverting a built-in mode.',
              });
            }
            if (route_model !== null) {
              policyFingerprint = await organizationAutoPolicyFingerprint(organization);
            }
            validatedRouteModel = await validateOrganizationAutoRouteModel(
              organization,
              route_model
            );
            useOrganizationLock = true;
          } else {
            prefetchedMode = await getOrganizationModeById(organizationId, modeId);
            const prefetchedHasRoute =
              prefetchedMode !== null &&
              hasOrganizationAutoRoute(
                getOrganizationAutoSettings(organization.settings).routes,
                prefetchedMode.slug
              );
            if (prefetchedHasRoute) {
              await prefetchRouteManageAccess();
              useOrganizationLock = true;
            } else {
              useOrganizationLock = false;
            }
          }

          await withOrganizationEntitlementInvalidation(organizationId, async tx => {
            if (!useOrganizationLock) {
              const [lockedOrganization] = await tx
                .select()
                .from(organizations)
                .where(eq(organizations.id, organizationId))
                .for('share');
              if (!lockedOrganization) {
                throw new TRPCError({
                  code: 'NOT_FOUND',
                  message: 'Organization not found',
                });
              }
              const lockedMode = await getOrganizationModeById(organizationId, modeId, tx, true);
              if (!lockedMode) {
                throw new TRPCError({
                  code: 'NOT_FOUND',
                  message: 'Mode not found',
                });
              }
              if (prefetchedMode && lockedMode.slug !== prefetchedMode.slug) {
                throw new RetryModeMutationError();
              }
              if (
                hasOrganizationAutoRoute(
                  getOrganizationAutoSettings(lockedOrganization.settings).routes,
                  lockedMode.slug
                )
              ) {
                throw new RetryModeMutationError();
              }

              await deleteOrganizationMode(modeId, tx);
              await createAuditLog({
                action: 'organization.mode.delete',
                actor_email: ctx.user.google_user_email,
                actor_id: ctx.user.id,
                actor_name: ctx.user.google_user_name,
                details: { id: 'mode.identity', name: lockedMode.name, slug: lockedMode.slug },
                message: `Deleted mode "${lockedMode.name}" (slug: "${lockedMode.slug}")`,
                organization_id: lockedMode.organization_id,
                tx,
              });
              return;
            }

            await mutateOrganizationSettings(
              organizationId,
              async lockedOrganization => {
                if (
                  policyFingerprint !== undefined &&
                  (await organizationAutoPolicyFingerprint(lockedOrganization, tx)) !==
                    policyFingerprint
                ) {
                  throw new RetryModeMutationError();
                }

                const lockedMode = await getOrganizationModeById(organizationId, modeId, tx, true);
                if (!lockedMode) {
                  throw new TRPCError({
                    code: 'NOT_FOUND',
                    message: 'Mode not found',
                  });
                }

                const orgAutoModel = getOrganizationAutoSettings(lockedOrganization.settings);
                let nextSettings = lockedOrganization.settings;

                const preserveBuiltInRoute =
                  preserve_route && BUILT_IN_MODE_SLUGS.has(lockedMode.slug);
                const hasExistingRoute = hasOrganizationAutoRoute(
                  orgAutoModel.routes,
                  lockedMode.slug
                );

                if (route_model !== undefined && !preserveBuiltInRoute) {
                  throw new TRPCError({
                    code: 'BAD_REQUEST',
                    message: 'Route updates can only be preserved when reverting a built-in mode.',
                  });
                }

                const ensureRouteAccess = async () => {
                  if (!prefetchedRouteAccessRequested) {
                    throw new RetryModeMutationError();
                  }
                  if (pendingManageAccessError) {
                    throw pendingManageAccessError;
                  }
                  if (!manageAccess) {
                    throw new RetryModeMutationError();
                  }
                  const currentAccess = await revalidateOrganizationManageAccess(
                    ctx,
                    organizationId,
                    manageAccess,
                    tx
                  );
                  if (currentAccess.kind !== 'member') elevated = true;
                };

                if (route_model !== undefined) {
                  await ensureRouteAccess();
                  const previousRoute =
                    lockedOrganization.settings.org_auto_model?.routes[lockedMode.slug];
                  nextSettings = applyOrganizationAutoRouteChange(
                    lockedOrganization,
                    lockedMode.slug,
                    validatedRouteModel
                  );
                  const nextRoute = nextSettings.org_auto_model?.routes[lockedMode.slug];
                  if (previousRoute !== nextRoute) {
                    routeAuditChanges.push(
                      nextRoute
                        ? `Organization Auto route: "${lockedMode.slug}" ${previousRoute ? `"${previousRoute}" → ` : 'set to '}"${nextRoute}"`
                        : `Organization Auto route cleared: "${lockedMode.slug}"${previousRoute ? ` (was "${previousRoute}")` : ''}`
                    );
                  }
                } else if (hasExistingRoute) {
                  await ensureRouteAccess();

                  if (!preserveBuiltInRoute) {
                    routeAuditChanges.push(
                      `Organization Auto route removed: "${lockedMode.slug}" (was "${orgAutoModel.routes[lockedMode.slug]}")`
                    );
                    const routes = { ...orgAutoModel.routes };
                    delete routes[lockedMode.slug];
                    nextSettings = {
                      ...lockedOrganization.settings,
                      org_auto_model: {
                        ...orgAutoModel,
                        routes,
                      },
                    };
                  } else {
                    routeAuditChanges.push(
                      `Organization Auto route preserved: "${lockedMode.slug}" (${orgAutoModel.routes[lockedMode.slug]})`
                    );
                  }
                }

                await deleteOrganizationMode(modeId, tx);
                await createAuditLog({
                  action: 'organization.mode.delete',
                  actor_email: ctx.user.google_user_email,
                  actor_id: ctx.user.id,
                  actor_name: ctx.user.google_user_name,
                  details: { id: 'mode.identity', name: lockedMode.name, slug: lockedMode.slug },
                  message: `Deleted mode "${lockedMode.name}" (slug: "${lockedMode.slug}")${routeAuditChanges.length > 0 ? `, ${routeAuditChanges.join(', ')}` : ''}`,

                  organization_id: lockedMode.organization_id,
                  tx,
                });
                return nextSettings;
              },
              tx
            );
          });
        } catch (error) {
          if (error instanceof RetryModeMutationError) {
            if (attempt + 1 >= MAX_MODE_MUTATION_ATTEMPTS) {
              const conflictError = modeMutationConflictError();
              await recordElevatedModeWrite(
                ctx,
                organizationId,
                'organizations.modes.delete',
                elevated,
                { modeId },
                conflictError
              );
              throw conflictError;
            }
            continue;
          }
          await recordElevatedModeWrite(
            ctx,
            organizationId,
            'organizations.modes.delete',
            elevated,
            { modeId },
            error
          );
          throw error;
        }
        break;
      }

      await recordElevatedModeWrite(ctx, organizationId, 'organizations.modes.delete', elevated, {
        modeId,
      });

      return successResult();
    }),
});
