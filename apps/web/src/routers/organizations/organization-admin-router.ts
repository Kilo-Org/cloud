import { creditManagerProcedure } from '@/lib/trpc/admin-procedures';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { hasActiveOrganizationModelPolicy } from '@kilocode/web-shared/lib/organizations/organization-auto-model-shared';
import {
  advanceOrganizationAuthorityVersion,
  enqueueMembershipRemoved,
  userAuthorityActor,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  requiresWebAuthorityHold,
  WebAuthorityHoldUnavailable,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { reconcileCreditExpirationsInTransaction } from '@kilocode/db/credit-expiration';
import { resolvePaidCreditPolicy } from '@kilocode/web-shared/lib/paidCreditPolicy';
import { getPaidCreditTerms } from '@kilocode/web-shared/lib/paidCreditPolicy.server';
import {
  retireCreditBalance,
  updatePromotionalCreditExpiry,
} from '@kilocode/web-shared/lib/creditAdjustments';
import { recordRefundDebtRepayment } from '@kilocode/db/credit-refund-repayments';
import {
  organizations,
  organization_memberships,
  organization_sso_domains,
  kilocode_users,
  organization_seats_purchases,
  credit_transactions,
  platform_integrations,
  kilo_pass_org_agreements,
  kilo_pass_org_term_versions,
  user_auth_provider,
  cli_sessions_v2,
  kiloclaw_instances,
  shared_cloud_agent_sessions,
} from '@kilocode/db/schema';
import {
  ilike,
  or,
  asc,
  desc,
  count,
  eq,
  ne,
  gt,
  and,
  isNull,
  inArray,
  sql,
  type SQL,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { PgColumn } from 'drizzle-orm/pg-core';
import * as z from 'zod';
import {
  KILO_PASS_CADENCES,
  KILO_PASS_ORG_AGREEMENT_STATES,
  KILO_PASS_ORG_PROCESSING_CONDITIONS,
  KILO_PASS_TIERS,
  getKiloPassTierDisplayName,
} from '@kilocode/app-shared/commerce';
import {
  AdminCreditTransactionSchema,
  OrganizationsApiGetResponseSchema,
  organizationSortableFields,
} from '@/types/admin';
import { STRIPE_SUBSCRIPTION_STATUS_VALUES } from '@/lib/admin/stripe-subscription-statuses';
import { isSalesDemoSettings } from '@/lib/organizations/sales-demo-settings';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import { isValidUUID } from '@/lib/utils';
import { escapeLikePattern } from '@/lib/sql-like';
import { millisecondsInHour } from 'date-fns/constants';
import {
  createOrganization,
  getOrganizationById,
  addUserToOrganization,
  clearOrganizationMembershipRemoval,
  lockOrganizationMembershipMutation,
  markOrganizationAsDeleted,
} from '@kilocode/web-shared/lib/organizations/organizations';
import {
  OrganizationPlanSchema,
  OrganizationRoleSchema,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import { OrganizationIdInputSchema } from '@kilocode/web-shared/routers/organizations/utils';
import {
  ORGANIZATION_PARENT_ACCESS_ROLES,
  ORGANIZATION_ROLE_PRIORITY,
  canManageOrganization,
  canManageOrganizationBilling,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';
import { isSeatConsumingRoleSql } from '@kilocode/web-shared/lib/organizations/seat-roles';
import { invalidateOrganizationEntitlementCache } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import { invalidateProfileRedirectPathCache } from '@kilocode/web-shared/lib/organizations/profile-redirect-path-cache';
import { invalidateOrganizationSsoPolicyCache } from '@kilocode/web-shared/lib/organizations/organization-sso-policy-cache';
import { invalidateCreditCategoryStatsCache } from '@/lib/admin/credit-category-stats';
import { hasVisibleText } from '@kilocode/app-shared/text';
import {
  getOrCreateStripeCustomerIdForOrganization,
  syncOrganizationStripeRootMetadata,
} from '@/lib/organizations/organization-billing';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { TRPCError } from '@trpc/server';
import { successResult } from '@kilocode/web-shared/lib/maybe-result';
import { getMostRecentSeatPurchase } from '@kilocode/web-shared/lib/organizations/organization-seat-purchases';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import {
  findIneligibleHumanMembersForSsoDomains,
  formatIneligibleHumanMembersMessage,
  normalizedDomainFromEmail,
  OrganizationSsoDomainMismatchError,
  resolveEffectiveOrganizationSsoPolicy,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { lockSsoDomainAuthorities } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import { deleteGitHubReviewRepositoryAssignmentsForLeavingOrganization } from '@/lib/integrations/github/review-repository-assignments';
import { disconnectLeavingFamilyReviewLinks } from '@/lib/integrations/github/review-family-cleanup';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import {
  addAdminAuditMetadata,
  inputFieldTarget,
  organizationActionTarget,
  recordAdminAction,
  setAdminAuditTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { redactEmailAddressesInAuditText } from '@kilocode/web-shared/lib/redact-email-addresses-in-text';
import { getAdminCreditTransactionsForOrganization } from '@kilocode/web-shared/lib/creditTransactions';
import {
  assertOrganizationHierarchyChangeAllowed,
  KILO_PASS_ORG_HIERARCHY_ALLOCATION_ERROR,
} from '@/lib/kilo-pass-org/hierarchy-guard';
import { clearAgreementPaymentReview } from '@/lib/kilo-pass-org/service';
import {
  fetchExpiringTransactionsForOrganization,
  computeNextExpirationAmount,
  processOrganizationExpirations,
} from '@kilocode/web-shared/lib/creditExpiration';
import {
  ORGANIZATION_TRIAL_ACTIVE_MIN_DAYS_REMAINING,
  ORGANIZATION_TRIAL_DURATION_DAYS,
  PAID_ORGANIZATION_SEAT_SUBSCRIPTION_STATUSES,
} from '@kilocode/organization-entitlement';
import { INTEGRATION_STATUS } from '@/lib/integrations/core/constants';
import {
  createChildOrganization,
  getParentAnthropicUserProfileId,
  lockCurrentOrganizationHierarchy,
  validateParentOrganizationChange,
} from '@/lib/organizations/organization-hierarchy';
import {
  getOrganizationServiceFeeExemption,
  OrganizationServiceFeeExemptionError,
  ORGANIZATION_SERVICE_FEE_EXEMPTION_REASON_MAX_LENGTH,
  ORGANIZATION_SERVICE_FEE_EXEMPTION_REASON_MIN_LENGTH,
  setOrganizationServiceFeeExemption,
} from '@kilocode/web-shared/lib/service-fees/organization-exemptions';
import { createDefaultOrganizationServiceFeeExemptionStore } from '@kilocode/web-shared/lib/service-fees/drizzle-store';
import {
  cleanupRemovedMemberInstances,
  invalidateOrganizationSessionAccessForUsers,
} from '@/lib/organizations/organization-member-removal';
import { runAfterResponse } from '@/lib/after-response';
import { pullAnthropicUserProfileStatus } from '@/lib/admin/anthropic-user-profile-status';
import { getWorkOsClient } from '@/lib/workos';
import {
  DirectorySyncConflictError,
  bindDirectorySubOrganization,
  unbindDirectorySubOrganization,
} from '@/lib/scim/directory-sync';
import { isUniqueViolation } from '@/lib/db-errors';
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_NUMBER,
  MAX_PAGE_SIZE,
} from '@kilocode/web-shared/types/pagination';

export const OrganizationListInputSchema = z.object({
  page: z.number().int().min(1).max(MAX_PAGE_NUMBER).default(1),
  limit: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  sortBy: z.enum(organizationSortableFields).default('name'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
  search: z.string().optional().default(''),
  // mode controls which broad set of orgs to show (page-level, not user-facing)
  // paying = has ever had a seats purchase (active or churned customers)
  // trial  = has never had a seats purchase
  mode: z.enum(['paying', 'trial', 'all']).default('paying'),
  // User-facing filters
  include_deleted: z.boolean().default(false),
  // Filter by latest subscription_status value. Values match the canonical
  // Stripe status registry; '' clears the filter.
  stripe_status: z.union([z.enum(STRIPE_SUBSCRIPTION_STATUS_VALUES), z.literal('')]).optional(),
  plan: z.union([OrganizationPlanSchema, z.literal('')]).optional(),
  // Trial-tab filters: hide orgs with no recorded usage / a single member.
  has_usage: z.boolean().default(false),
  has_multiple_users: z.boolean().default(false),
  // When true, only orgs whose effective trial end keeps them trial_active.
  trial_ending_in_future: z.boolean().default(false),
});

const OrganizationSearchInputSchema = z.object({
  search: z.string().min(1),
  limit: z.number().int().min(1).max(50).default(10),
  childOfOrganizationId: z.uuid().optional(),
});

const OrganizationSearchResultSchema = z.object({
  id: z.string(),
  name: z.string(),
});

export const OrganizationCreateInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Organization name is required')
    .refine(hasVisibleText, 'Organization name is required'),
  parentOrganizationId: z.uuid().toLowerCase().nullable().optional(),
});

const UpdateCreatedByInputSchema = OrganizationIdInputSchema.extend({
  userId: z.string().uuid().nullable(),
});

export const SetParentOrganizationInputSchema = OrganizationIdInputSchema.extend({
  parentOrganizationId: z.uuid().toLowerCase().nullable(),
});

export const UpdateFreeTrialEndAtInputSchema = OrganizationIdInputSchema.extend({
  free_trial_end_at: z.string().datetime().nullable(),
});

const UpdateSuppressTrialMessagingInputSchema = OrganizationIdInputSchema.extend({
  suppress_trial_messaging: z.boolean(),
});

const UpdateKiloEncryptInputSchema = OrganizationIdInputSchema.extend({
  kilo_encrypt: z.boolean(),
});

const UpdateAllowNonSsoSignInMethodsInputSchema = OrganizationIdInputSchema.extend({
  allow_non_sso_sign_in_methods: z.boolean(),
});
const UpdateGitHubEgressEnabledInputSchema = OrganizationIdInputSchema.extend({
  github_egress_enabled: z.boolean(),
});

// Shared preference order for an organization's Kilo Pass agreements: prefer
// non-ended agreements, then newest created_at. The CASE key is not satisfied
// by IDX_kilo_pass_org_agreements_parent_created, so the summary lookup sorts
// only the owning organization's (typically small) agreement history.
const kiloPassAgreementOrder: SQL[] = [
  sql`CASE WHEN ${kilo_pass_org_agreements.state} = 'ended' THEN 1 ELSE 0 END`,
  desc(kilo_pass_org_agreements.created_at),
];

const AdminOrganizationDetailsSchema = z.object({
  id: z.string(),
  name: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  total_microdollars_acquired: z.number(),
  microdollars_used: z.number(),
  created_by_kilo_user_id: z.string().nullable(),
  created_by_user_email: z.string().nullable(),
  created_by_user_name: z.string().nullable(),
  stripe_customer_id: z.string().nullable(),
  anthropic_user_profile_id: z.string().nullable(),
  integrations: z.array(
    z.object({
      platform: z.string(),
      installation_count: z.number(),
    })
  ),
});

const ClearKiloPassPaymentReviewInputSchema = OrganizationIdInputSchema.extend({
  reason: z.string().trim().min(3).max(500),
});

export const AdminOrganizationKiloPassSummarySchema = z.object({
  managedByOrganization: z.object({ id: z.uuid(), name: z.string() }),
  agreement: z
    .object({
      state: z.enum(KILO_PASS_ORG_AGREEMENT_STATES),
      processingCondition: z.enum(KILO_PASS_ORG_PROCESSING_CONDITIONS),
      tier: z.enum(KILO_PASS_TIERS),
      tierName: z.string().min(1),
      cadence: z.enum(KILO_PASS_CADENCES),
      purchasedPassCapacity: z.number().int().nonnegative(),
      paidUntil: z.iso.datetime().nullable(),
      providerSubscriptionId: z.string().nullable(),
      providerSeatAddOnItemId: z.string().nullable(),
    })
    .nullable(),
});

const OrganizationHierarchySummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  directory_id: z.string().nullable(),
  directory_group_id: z.string().nullable(),
  directory_idp_id: z.string().nullable(),
});

const AdminOrganizationHierarchySchema = z.object({
  parent: OrganizationHierarchySummarySchema.nullable(),
  ancestors: z.array(OrganizationHierarchySummarySchema),
  children: z.array(OrganizationHierarchySummarySchema),
  directory_id: z.string().nullable(),
});

const BindDirectoryGroupInputSchema = OrganizationIdInputSchema.extend({
  directoryGroupId: z.string().trim().min(1).max(255),
});

const SetServiceFeeExemptionInputSchema = OrganizationIdInputSchema.extend({
  isExempt: z.boolean(),
  reason: z
    .string()
    .trim()
    .min(ORGANIZATION_SERVICE_FEE_EXEMPTION_REASON_MIN_LENGTH)
    .max(ORGANIZATION_SERVICE_FEE_EXEMPTION_REASON_MAX_LENGTH),
});

const AdminOrganizationServiceFeeExemptionRecordSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  isExempt: z.boolean(),
  reason: z.string(),
  changedByKiloUserId: z.string().nullable(),
  createdAt: z.iso.datetime(),
});

const AdminOrganizationServiceFeeExemptionViewSchema = z.object({
  current: AdminOrganizationServiceFeeExemptionRecordSchema.nullable(),
  history: z.array(AdminOrganizationServiceFeeExemptionRecordSchema),
});

export const GrantCreditInputSchema = OrganizationIdInputSchema.extend({
  amount_usd: z.number().refine(n => n !== 0, 'Amount cannot be zero'),
  description: z.string().optional(),
  creditKind: z.enum(['paid', 'promotional']).default('promotional'),
  expiry_date: z.string().datetime().nullable().optional(),
  expiry_hours: z.number().positive().nullable().optional(),
}).superRefine((data, ctx) => {
  if (data.amount_usd < 0 && (!data.description || data.description.trim().length === 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Description is required when granting negative credits',
      path: ['description'],
    });
  }
  // Negative grants and paid credits store no admin expiry, so their supplied
  // expiry_date has no effect and is not validated here.
  if (
    data.amount_usd > 0 &&
    data.creditKind !== 'paid' &&
    data.expiry_date &&
    new Date(data.expiry_date).getTime() <= Date.now()
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Expiry date must be in the future',
      path: ['expiry_date'],
    });
  }
});

const GrantCreditOutputSchema = z.object({
  message: z.string(),
  amount_usd: z.number(),
});

export const UpdateCreditExpiryInputSchema = OrganizationIdInputSchema.extend({
  transactionId: z.uuid().transform(id => id.toLowerCase()),
  expiry_date: z.string().datetime().nullable(),
  reason: z.string().trim().max(500).optional(),
}).superRefine((data, ctx) => {
  if (data.expiry_date !== null && new Date(data.expiry_date).getTime() <= Date.now()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Expiry date must be in the future',
      path: ['expiry_date'],
    });
  }
});

const UpdateCreditExpiryOutputSchema = z.object({
  transactionId: z.string(),
  previous_expiry_date: z.string().datetime().nullable(),
  expiry_date: z.string().datetime().nullable(),
  remaining_microdollars: z.number(),
  message: z.string(),
});

const NullifyCreditsInputSchema = OrganizationIdInputSchema.extend({
  description: z.string().optional(),
});

const NullifyCreditsOutputSchema = z.object({
  message: z.string(),
  amount_usd_nullified: z.number(),
});

const OrganizationMetricsSchema = z.object({
  activeOrgCount: z.number(),
  teamsCount: z.number(),
  enterpriseCount: z.number(),
  totalSeats: z.number(),
});

const ORGANIZATION_BOOLEAN_SETTING_COLUMNS = {
  suppress_trial_messaging: sql<
    boolean | null
  >`${organizations.settings}->'suppress_trial_messaging'`,
  github_egress_enabled: sql<boolean | null>`${organizations.settings}->'github_egress_enabled'`,
  kilo_encrypt: sql<boolean | null>`${organizations.settings}->'kilo_encrypt'`,
  allow_non_sso_sign_in_methods: sql<
    boolean | null
  >`${organizations.settings}->'allow_non_sso_sign_in_methods'`,
} as const;

type OrganizationBooleanSettingKey = keyof typeof ORGANIZATION_BOOLEAN_SETTING_COLUMNS;

async function setOrganizationBooleanSetting(
  organizationId: string,
  key: OrganizationBooleanSettingKey,
  value: boolean
): Promise<boolean | null> {
  const previous = await db.transaction(async tx => {
    const [organization] = await tx
      .select({ previous: ORGANIZATION_BOOLEAN_SETTING_COLUMNS[key] })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .for('update');
    if (!organization) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
    }

    await tx
      .update(organizations)
      .set({
        settings: sql`${organizations.settings} || ${JSON.stringify({ [key]: value })}::jsonb`,
      })
      .where(eq(organizations.id, organizationId));

    return organization.previous;
  });
  invalidateOrganizationEntitlementCache(organizationId);

  return previous;
}

async function loadDirectoryChildAndParent(organizationId: string, action: 'bound' | 'unbound') {
  const parentOrganization = alias(organizations, 'parent_organizations');
  const [row] = await db
    .select({
      organizationId: organizations.id,
      parentOrganizationId: organizations.parent_organization_id,
      directoryGroupId: organizations.directory_group_id,
      organizationDeletedAt: organizations.deleted_at,
      parentId: parentOrganization.id,
      parentDirectoryId: parentOrganization.directory_id,
      parentDeletedAt: parentOrganization.deleted_at,
    })
    .from(organizations)
    .leftJoin(parentOrganization, eq(parentOrganization.id, organizations.parent_organization_id))
    .where(eq(organizations.id, organizationId))
    .limit(1);

  if (!row || row.organizationDeletedAt) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
  }
  if (!row.parentOrganizationId) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Only a direct child of a directory-managed organization can be ${action}`,
    });
  }
  if (!row.parentId || row.parentDeletedAt) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Parent organization not found' });
  }
  if (!row.parentDirectoryId) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Parent organization is not managed by a directory',
    });
  }

  return {
    organization: {
      id: row.organizationId,
      parentOrganizationId: row.parentOrganizationId,
      directoryGroupId: row.directoryGroupId,
    },
    parent: {
      id: row.parentId,
      directoryId: row.parentDirectoryId,
    },
  };
}

const AddMemberInputSchema = OrganizationIdInputSchema.extend({
  userId: z.string(),
  role: OrganizationRoleSchema,
});

const SearchParentMembersInputSchema = OrganizationIdInputSchema.extend({
  search: z.string().trim().min(1).max(200),
});

export const organizationAdminRouter = createTRPCRouter({
  create: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['organization.create'] } })
    .input(OrganizationCreateInputSchema)
    .mutation(async ({ input, ctx }) => {
      const parentOrganizationId = input.parentOrganizationId ?? null;

      let organization;
      if (parentOrganizationId) {
        organization = await createChildOrganization(input.name, parentOrganizationId);
      } else {
        organization = await createOrganization(input.name);
        await getOrCreateStripeCustomerIdForOrganization(organization.id);
      }

      await recordAdminAction(ctx, {
        action: 'organization.create',
        target: organizationActionTarget(organization.id),
        message: parentOrganizationId ? 'Created child organization' : 'Created organization',
        metadata: { name: input.name, parentOrganizationId },
      });

      return { organization };
    }),

  setParent: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['organization.parent.set'] } })
    .input(SetParentOrganizationInputSchema)
    .mutation(async ({ input, ctx }) => {
      setAdminAuditTarget(organizationActionTarget(input.organizationId));
      let previous;
      let leftFamily: { organizationId: string; previousRootOrganizationId: string | null } | null =
        null;
      const revokedFormerParentUserIds: string[] = [];
      const destroyedFormerParentInstances: {
        userId: string;
        instanceId: string;
        sandboxId: string;
      }[] = [];
      try {
        previous = await withWebAuthorityWriter(async tx => {
          const currentParentId = await lockCurrentOrganizationHierarchy(
            tx,
            input.organizationId,
            input.parentOrganizationId
          );
          await assertOrganizationHierarchyChangeAllowed(
            tx,
            input.organizationId,
            currentParentId,
            input.parentOrganizationId
          );

          // Candidate rows are locked in ascending id order, matching the
          // evidence-reader contract, then the domains whose authority or
          // effective policy this membership change can move: the organization's
          // own claim (a root becomes a child, or the reverse), the domain it
          // stopped inheriting, and the domain it starts inheriting. A consumer
          // holding any of those locks keeps its snapshot until this commits.
          const candidateOrganizationIds = [
            ...new Set(
              [input.organizationId, currentParentId, input.parentOrganizationId].filter(
                (id): id is string => Boolean(id)
              )
            ),
          ].sort();

          const lockedRows = await tx
            .select({
              id: organizations.id,
              parent_organization_id: organizations.parent_organization_id,
              directory_id: organizations.directory_id,
              directory_group_id: organizations.directory_group_id,
              deleted_at: organizations.deleted_at,
              require_seats: organizations.require_seats,
              free_trial_end_at: organizations.free_trial_end_at,
            })
            .from(organizations)
            .where(inArray(organizations.id, candidateOrganizationIds))
            .orderBy(organizations.id)
            .for('update');
          const lockedById = new Map(lockedRows.map(row => [row.id, row]));
          const before = lockedById.get(input.organizationId);
          await validateParentOrganizationChange(
            input.organizationId,
            input.parentOrganizationId,
            tx
          );
          if (before?.parent_organization_id !== currentParentId) {
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'Organization hierarchy changed; retry the operation',
            });
          }
          if (
            (before?.directory_id || before?.directory_group_id) &&
            input.parentOrganizationId !== currentParentId
          ) {
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: "Unbind the directory before changing the organization's parent",
            });
          }

          const lockedDomainRows = await tx
            .select({ domain: organization_sso_domains.domain })
            .from(organization_sso_domains)
            .where(inArray(organization_sso_domains.organization_id, candidateOrganizationIds));
          await lockSsoDomainAuthorities(
            tx,
            lockedDomainRows.map(row => row.domain)
          );

          const parentAnthropicUserProfileId = input.parentOrganizationId
            ? await getParentAnthropicUserProfileId(tx, input.parentOrganizationId)
            : null;

          if (input.parentOrganizationId) {
            const parentPolicy = await resolveEffectiveOrganizationSsoPolicy(
              input.parentOrganizationId,
              tx
            );
            if (parentPolicy.status === 'required') {
              const ineligible = await findIneligibleHumanMembersForSsoDomains(tx, {
                organizationId: input.organizationId,
                allowedDomains: parentPolicy.domains,
                includeDirectChildren: false,
              });
              if (ineligible.count > 0) {
                throw new TRPCError({
                  code: 'PRECONDITION_FAILED',
                  message: formatIneligibleHumanMembersMessage(ineligible, parentPolicy.domains),
                });
              }
            }
          }

          const leavesFormerParent =
            currentParentId !== null && input.parentOrganizationId !== currentParentId;
          const formerParentRow = currentParentId ? lockedById.get(currentParentId) : undefined;
          // Lock the membership rows this move classifies, after the organization row locks
          // block inserts and the domain keys keep the documented consumer order. A concurrent
          // role change or removal therefore commits before this snapshot or waits for it.
          const membershipSnapshot =
            leavesFormerParent && formerParentRow?.deleted_at === null
              ? await tx
                  .select({
                    organizationId: organization_memberships.organization_id,
                    userId: organization_memberships.kilo_user_id,
                    role: organization_memberships.role,
                  })
                  .from(organization_memberships)
                  .where(
                    inArray(organization_memberships.organization_id, candidateOrganizationIds)
                  )
                  .orderBy(
                    organization_memberships.organization_id,
                    organization_memberships.kilo_user_id
                  )
                  .for('update')
              : [];

          await tx
            .update(organizations)
            .set(
              input.parentOrganizationId
                ? {
                    parent_organization_id: input.parentOrganizationId,
                    anthropic_user_profile_id: parentAnthropicUserProfileId,
                    require_seats: false,
                    free_trial_end_at: null,
                  }
                : { parent_organization_id: null, anthropic_user_profile_id: null }
            )
            .where(eq(organizations.id, input.organizationId));
          // The move changes the effective SSO policy of the moved organization and of the
          // families it leaves and joins, so every candidate's authority version advances here.
          for (const id of candidateOrganizationIds)
            await advanceOrganizationAuthorityVersion(tx, id);
          if (leavesFormerParent && formerParentRow?.deleted_at === null) {
            const effectiveRole = (
              directRole: OrganizationRole | undefined,
              parentRole: OrganizationRole | undefined
            ): OrganizationRole | undefined =>
              ORGANIZATION_ROLE_PRIORITY.find(
                candidate => candidate === directRole || candidate === parentRole
              );
            const formerParentManagers = membershipSnapshot.filter(
              member =>
                member.organizationId === currentParentId &&
                ORGANIZATION_PARENT_ACCESS_ROLES.some(role => role === member.role)
            );
            if (formerParentManagers.length > 0) {
              const directRoleByUser = new Map(
                membershipSnapshot
                  .filter(member => member.organizationId === input.organizationId)
                  .map(member => [member.userId, member.role])
              );
              const newParentRoleByUser = new Map(
                membershipSnapshot
                  .filter(
                    member =>
                      member.organizationId === input.parentOrganizationId &&
                      ORGANIZATION_PARENT_ACCESS_ROLES.some(role => role === member.role)
                  )
                  .map(member => [member.userId, member.role])
              );
              const actor = userAuthorityActor(ctx.user.id, 'organization-hierarchy');
              const removals: {
                subject: string;
                organizationId: string;
                change: 'removed' | 'demoted';
                actor: string;
              }[] = [];
              for (const formerManager of formerParentManagers) {
                const directRole = directRoleByUser.get(formerManager.userId);
                const beforeRole = effectiveRole(directRole, formerManager.role);
                const afterRole = effectiveRole(
                  directRole,
                  newParentRoleByUser.get(formerManager.userId)
                );
                if (!afterRole) {
                  removals.push({
                    subject: formerManager.userId,
                    organizationId: input.organizationId,
                    change: 'removed',
                    actor,
                  });
                  revokedFormerParentUserIds.push(formerManager.userId);
                } else if (
                  (canManageOrganization(beforeRole) && !canManageOrganization(afterRole)) ||
                  (canManageOrganizationBilling(beforeRole) &&
                    !canManageOrganizationBilling(afterRole))
                ) {
                  removals.push({
                    subject: formerManager.userId,
                    organizationId: input.organizationId,
                    change: 'demoted',
                    actor,
                  });
                }
              }
              for (const removal of removals) {
                if (await requiresWebAuthorityHold(removal.subject, tx)) {
                  throw new TRPCError({
                    code: 'SERVICE_UNAVAILABLE',
                    message: new WebAuthorityHoldUnavailable().message,
                  });
                }
              }
              if (revokedFormerParentUserIds.length > 0) {
                const destroyedInstances = await tx
                  .update(kiloclaw_instances)
                  .set({ destroyed_at: new Date().toISOString() })
                  .where(
                    and(
                      inArray(kiloclaw_instances.user_id, revokedFormerParentUserIds),
                      eq(kiloclaw_instances.organization_id, input.organizationId),
                      isNull(kiloclaw_instances.destroyed_at)
                    )
                  )
                  .returning({
                    userId: kiloclaw_instances.user_id,
                    instanceId: kiloclaw_instances.id,
                    sandboxId: kiloclaw_instances.sandbox_id,
                  });
                destroyedFormerParentInstances.push(...destroyedInstances);
                await tx
                  .update(cli_sessions_v2)
                  .set({ public_id: null })
                  .where(
                    and(
                      inArray(cli_sessions_v2.kilo_user_id, revokedFormerParentUserIds),
                      eq(cli_sessions_v2.organization_id, input.organizationId)
                    )
                  );
                await tx
                  .update(shared_cloud_agent_sessions)
                  .set({ revoked_at: sql`now()` })
                  .where(
                    and(
                      inArray(shared_cloud_agent_sessions.kilo_user_id, revokedFormerParentUserIds),
                      eq(shared_cloud_agent_sessions.organization_id, input.organizationId),
                      isNull(shared_cloud_agent_sessions.revoked_at)
                    )
                  );
              }
              for (const removal of removals) {
                await enqueueMembershipRemoved(tx, removal);
              }
            }
          }
          if (currentParentId !== input.parentOrganizationId) {
            await deleteGitHubReviewRepositoryAssignmentsForLeavingOrganization(
              input.organizationId,
              tx
            );
            leftFamily = {
              organizationId: input.organizationId,
              previousRootOrganizationId: currentParentId ?? input.organizationId,
            };
          }

          return before;
        });
      } catch (error) {
        if (error instanceof Error && error.message === KILO_PASS_ORG_HIERARCHY_ALLOCATION_ERROR) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: KILO_PASS_ORG_HIERARCHY_ALLOCATION_ERROR,
          });
        }
        throw error;
      }

      // Schedule immediately after commit so later cleanup failures cannot skip invalidation.
      if (revokedFormerParentUserIds.length > 0) {
        const revokedUserIds = [...revokedFormerParentUserIds];
        const destroyedInstances = [...destroyedFormerParentInstances];
        await runAfterResponse(async () => {
          await invalidateOrganizationSessionAccessForUsers(input.organizationId, revokedUserIds);
          const instancesByUser = new Map<string, { instanceId: string; sandboxId: string }[]>();
          for (const { userId, instanceId, sandboxId } of destroyedInstances) {
            const instances = instancesByUser.get(userId);
            if (instances) instances.push({ instanceId, sandboxId });
            else instancesByUser.set(userId, [{ instanceId, sandboxId }]);
          }
          for (const [userId, instances] of instancesByUser) {
            await cleanupRemovedMemberInstances(userId, input.organizationId, instances);
          }
        });
      }

      invalidateOrganizationEntitlementCache(input.organizationId);
      invalidateOrganizationSsoPolicyCache(input.organizationId);

      if (leftFamily) {
        await disconnectLeavingFamilyReviewLinks(leftFamily);
      }

      // The customer's family root changed with the hierarchy; best-effort, the backfill repairs it.
      await syncOrganizationStripeRootMetadata(input.organizationId);

      await recordAdminAction(ctx, {
        action: 'organization.parent.set',
        target: organizationActionTarget(input.organizationId),
        message: input.parentOrganizationId
          ? 'Set parent organization'
          : 'Removed parent organization',
        metadata: {
          previousParentOrganizationId: previous?.parent_organization_id ?? null,
          parentOrganizationId: input.parentOrganizationId,
          previousRequireSeats: previous?.require_seats ?? null,
          previousFreeTrialEndAt: previous?.free_trial_end_at ?? null,
        },
      });

      return successResult();
    }),

  bindDirectoryGroup: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'organization.directory.bind',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(BindDirectoryGroupInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { organization, parent } = await loadDirectoryChildAndParent(
        input.organizationId,
        'bound'
      );
      if (
        organization.directoryGroupId &&
        organization.directoryGroupId !== input.directoryGroupId
      ) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Unbind the current directory group before binding another',
        });
      }

      const workos = await getWorkOsClient();
      const group = await workos.directorySync
        .getGroup({ id: input.directoryGroupId })
        .catch(error => {
          if (error && typeof error === 'object' && 'status' in error && error.status === 404) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Directory group not found in WorkOS',
            });
          }
          throw error;
        });
      if (group.directoryId !== parent.directoryId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: "Directory group belongs to a different organization's directory",
        });
      }

      try {
        const { updated: bound } = await bindDirectorySubOrganization({
          organizationId: organization.id,
          directoryId: parent.directoryId,
          directoryGroupId: input.directoryGroupId,
          directoryIdpId: group.idpId,
          expectedParentOrganizationId: organization.parentOrganizationId,
          requiredParentOrganizationId: parent.id,
          markAdopted: true,
        });
        if (!bound) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Organization hierarchy changed; retry the operation',
          });
        }
      } catch (error) {
        if (error instanceof DirectorySyncConflictError) {
          throw new TRPCError({ code: 'CONFLICT', message: error.message });
        }
        if (isUniqueViolation(error)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'This directory group is already bound to another organization',
          });
        }
        throw error;
      }

      await createAuditLog({
        action: 'organization.directory.bind',
        actor_email: ctx.user.google_user_email,
        actor_id: ctx.user.id,
        actor_name: ctx.user.google_user_name,
        message: `Bound directory group ${input.directoryGroupId}`,
        organization_id: organization.id,
      });

      return successResult();
    }),

  unbindDirectoryGroup: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'organization.directory.unbind',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(OrganizationIdInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { organization } = await loadDirectoryChildAndParent(input.organizationId, 'unbound');

      const unbound = await unbindDirectorySubOrganization(organization.id);
      if (!unbound) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }

      await createAuditLog({
        action: 'organization.directory.unbind',
        actor_email: ctx.user.google_user_email,
        actor_id: ctx.user.id,
        actor_name: ctx.user.google_user_name,
        message: unbound.directoryGroupId
          ? `Unbound directory group ${unbound.directoryGroupId}`
          : 'Removed directory bindings',
        organization_id: organization.id,
      });

      return successResult();
    }),

  updateCreatedBy: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['organization.created_by.set'] } })
    .input(UpdateCreatedByInputSchema)
    .mutation(async ({ input, ctx }) => {
      setAdminAuditTarget(organizationActionTarget(input.organizationId));
      const { organizationId, userId } = input;

      const organization = await db.query.organizations.findFirst({
        where: eq(organizations.id, organizationId),
      });

      if (!organization) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      // If userId is provided, validate that the user exists
      if (userId !== null) {
        const user = await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, userId),
        });

        if (!user) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'User not found',
          });
        }
      }

      await db
        .update(organizations)
        .set({ created_by_kilo_user_id: userId })
        .where(eq(organizations.id, organizationId));

      await recordAdminAction(ctx, {
        action: 'organization.created_by.set',
        target: organizationActionTarget(organizationId),
        message: userId ? 'Changed organization creator' : 'Cleared organization creator',
        metadata: {
          previousCreatedByKiloUserId: organization.created_by_kilo_user_id,
          createdByKiloUserId: userId,
        },
      });

      return successResult();
    }),

  updateFreeTrialEndAt: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['organization.free_trial_end.set'] } })
    .input(UpdateFreeTrialEndAtInputSchema)
    .mutation(async ({ input, ctx }) => {
      setAdminAuditTarget(organizationActionTarget(input.organizationId));
      const { organizationId, free_trial_end_at } = input;

      const organization = await db.query.organizations.findFirst({
        where: eq(organizations.id, organizationId),
      });
      if (!organization) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }

      await db
        .update(organizations)
        .set({ free_trial_end_at })
        .where(eq(organizations.id, organizationId));
      invalidateOrganizationEntitlementCache(organizationId);

      await recordAdminAction(ctx, {
        action: 'organization.free_trial_end.set',
        target: organizationActionTarget(organizationId),
        message: 'Changed free trial end date',
        metadata: {
          previousFreeTrialEndAt: organization.free_trial_end_at,
          freeTrialEndAt: free_trial_end_at,
        },
      });

      return successResult();
    }),

  updateSuppressTrialMessaging: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['organization.trial_messaging.set'] } })
    .input(UpdateSuppressTrialMessagingInputSchema)
    .mutation(async ({ input, ctx }) => {
      setAdminAuditTarget(organizationActionTarget(input.organizationId));
      const { organizationId, suppress_trial_messaging } = input;

      const previousSuppressTrialMessaging = await setOrganizationBooleanSetting(
        organizationId,
        'suppress_trial_messaging',
        suppress_trial_messaging
      );

      await recordAdminAction(ctx, {
        action: 'organization.trial_messaging.set',
        target: organizationActionTarget(organizationId),
        message: suppress_trial_messaging
          ? 'Suppressed trial messaging'
          : 'Restored trial messaging',
        metadata: {
          previousSuppressTrialMessaging,
          suppressTrialMessaging: suppress_trial_messaging,
        },
      });

      return successResult();
    }),

  updateGitHubEgressEnabled: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['organization.github_egress.set'] } })
    .input(UpdateGitHubEgressEnabledInputSchema)
    .mutation(async ({ input, ctx }) => {
      setAdminAuditTarget(organizationActionTarget(input.organizationId));
      const { organizationId, github_egress_enabled } = input;
      const previousGitHubEgressEnabled = await setOrganizationBooleanSetting(
        organizationId,
        'github_egress_enabled',
        github_egress_enabled
      );

      await recordAdminAction(ctx, {
        action: 'organization.github_egress.set',
        target: organizationActionTarget(organizationId),
        message: github_egress_enabled ? 'Enabled GitHub Egress' : 'Disabled GitHub Egress',
        metadata: {
          previousGitHubEgressEnabled,
          githubEgressEnabled: github_egress_enabled,
        },
      });

      return successResult();
    }),

  updateKiloEncrypt: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['organization.kilo_encrypt.set'] } })
    .input(UpdateKiloEncryptInputSchema)
    .mutation(async ({ input, ctx }) => {
      setAdminAuditTarget(organizationActionTarget(input.organizationId));
      const { organizationId, kilo_encrypt } = input;
      const previousKiloEncrypt = await setOrganizationBooleanSetting(
        organizationId,
        'kilo_encrypt',
        kilo_encrypt
      );

      await recordAdminAction(ctx, {
        action: 'organization.kilo_encrypt.set',
        target: organizationActionTarget(organizationId),
        message: kilo_encrypt ? 'Enabled AI Guardrails' : 'Disabled AI Guardrails',
        metadata: {
          previousKiloEncrypt,
          kiloEncrypt: kilo_encrypt,
        },
      });

      return successResult();
    }),

  // Members of a domain this organization requires SSO for may link another
  // sign-in method (for example ChatGPT) only while this is on.
  updateAllowNonSsoSignInMethods: adminProcedure
    .meta({
      adminAudit: {
        kind: 'handler',
        actions: ['organization.sso.sign_in_methods_policy.set'],
      },
    })
    .input(UpdateAllowNonSsoSignInMethodsInputSchema)
    .mutation(async ({ input, ctx }) => {
      setAdminAuditTarget(organizationActionTarget(input.organizationId));
      const { organizationId, allow_non_sso_sign_in_methods } = input;
      const previousAllowNonSsoSignInMethods = await setOrganizationBooleanSetting(
        organizationId,
        'allow_non_sso_sign_in_methods',
        allow_non_sso_sign_in_methods
      );

      await recordAdminAction(ctx, {
        action: 'organization.sso.sign_in_methods_policy.set',
        target: organizationActionTarget(organizationId),
        message: allow_non_sso_sign_in_methods
          ? 'Allowed SSO members to link other sign-in methods'
          : 'Stopped SSO members from linking other sign-in methods',
        metadata: {
          previousAllowNonSsoSignInMethods,
          allowNonSsoSignInMethods: allow_non_sso_sign_in_methods,
        },
      });

      return successResult();
    }),

  getDetails: adminProcedure
    .input(OrganizationIdInputSchema)
    .output(AdminOrganizationDetailsSchema)
    .query(async ({ input }) => {
      const { organizationId } = input;

      const [organizationDetails, integrations] = await Promise.all([
        db
          .select({
            id: organizations.id,
            name: organizations.name,
            created_at: organizations.created_at,
            updated_at: organizations.updated_at,
            total_microdollars_acquired: organizations.total_microdollars_acquired,
            microdollars_used: organizations.microdollars_used,
            created_by_kilo_user_id: organizations.created_by_kilo_user_id,
            created_by_user_email: kilocode_users.google_user_email,
            created_by_user_name: kilocode_users.google_user_name,
            stripe_customer_id: organizations.stripe_customer_id,
            anthropic_user_profile_id: organizations.anthropic_user_profile_id,
          })
          .from(organizations)
          .leftJoin(kilocode_users, eq(organizations.created_by_kilo_user_id, kilocode_users.id))
          .where(eq(organizations.id, organizationId))
          .limit(1),
        db
          .select({
            platform: platform_integrations.platform,
            installation_count: count(),
          })
          .from(platform_integrations)
          .where(
            and(
              eq(platform_integrations.owned_by_organization_id, organizationId),
              eq(platform_integrations.integration_status, INTEGRATION_STATUS.ACTIVE)
            )
          )
          .groupBy(platform_integrations.platform)
          .orderBy(asc(platform_integrations.platform)),
      ]);

      if (!organizationDetails || organizationDetails.length === 0) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      return { ...organizationDetails[0], integrations };
    }),

  pullAnthropicUserProfileStatus: adminProcedure
    .input(OrganizationIdInputSchema)
    .query(async ({ input }) => {
      const [organization] = await db
        .select({ anthropic_user_profile_id: organizations.anthropic_user_profile_id })
        .from(organizations)
        .where(eq(organizations.id, input.organizationId))
        .limit(1);
      if (!organization) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }
      return pullAnthropicUserProfileStatus(organization.anthropic_user_profile_id);
    }),

  getKiloPassSummary: adminProcedure
    .input(OrganizationIdInputSchema)
    .output(AdminOrganizationKiloPassSummarySchema)
    .query(async ({ input }) => {
      const [organization] = await db
        .select({
          id: organizations.id,
          name: organizations.name,
          parentOrganizationId: organizations.parent_organization_id,
        })
        .from(organizations)
        .where(eq(organizations.id, input.organizationId))
        .limit(1);

      if (!organization) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }

      const ownerOrganizationId = organization.parentOrganizationId ?? organization.id;
      const [ownerOrganization, agreementRow] = await Promise.all([
        db
          .select({ id: organizations.id, name: organizations.name })
          .from(organizations)
          .where(eq(organizations.id, ownerOrganizationId))
          .limit(1)
          .then(rows => rows[0]),
        db
          .select({
            agreement: kilo_pass_org_agreements,
            tier: kilo_pass_org_term_versions.tier,
          })
          .from(kilo_pass_org_agreements)
          .innerJoin(
            kilo_pass_org_term_versions,
            eq(kilo_pass_org_agreements.term_version_id, kilo_pass_org_term_versions.id)
          )
          .where(eq(kilo_pass_org_agreements.parent_organization_id, ownerOrganizationId))
          .orderBy(...kiloPassAgreementOrder)
          .limit(1)
          .then(rows => rows[0]),
      ]);

      if (!ownerOrganization) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Parent organization not found' });
      }

      return {
        managedByOrganization: ownerOrganization,
        agreement: agreementRow
          ? {
              state: agreementRow.agreement.state,
              processingCondition: agreementRow.agreement.processing_condition,
              tier: agreementRow.tier,
              tierName: getKiloPassTierDisplayName(agreementRow.tier),
              cadence: agreementRow.agreement.cadence,
              purchasedPassCapacity: agreementRow.agreement.purchased_pass_capacity,
              paidUntil: agreementRow.agreement.paid_until
                ? new Date(agreementRow.agreement.paid_until).toISOString()
                : null,
              providerSubscriptionId: agreementRow.agreement.provider_subscription_id,
              providerSeatAddOnItemId: agreementRow.agreement.provider_seat_add_on_item_id,
            }
          : null,
      };
    }),

  clearKiloPassPaymentReview: creditManagerProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'organization.kilo_pass.payment_review_clear',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(ClearKiloPassPaymentReviewInputSchema)
    .output(
      z.object({
        processingCondition: z.enum(['ready', 'overallocated']),
      })
    )
    .mutation(({ input, ctx }) =>
      clearAgreementPaymentReview({
        organizationId: input.organizationId,
        actorUserId: ctx.user.id,
        reason: input.reason,
      })
    ),

  getServiceFeeExemption: adminProcedure
    .input(OrganizationIdInputSchema)
    .output(AdminOrganizationServiceFeeExemptionViewSchema)
    .query(({ input }) =>
      getOrganizationServiceFeeExemption({
        store: createDefaultOrganizationServiceFeeExemptionStore(),
        organizationId: input.organizationId,
      })
    ),

  setServiceFeeExemption: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'organization.service_fee_exemption.set',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(SetServiceFeeExemptionInputSchema)
    .output(
      z.object({
        current: AdminOrganizationServiceFeeExemptionRecordSchema,
        created: AdminOrganizationServiceFeeExemptionRecordSchema,
      })
    )
    .mutation(async ({ input, ctx }) => {
      addAdminAuditMetadata({ isExempt: input.isExempt });
      try {
        return await setOrganizationServiceFeeExemption({
          store: createDefaultOrganizationServiceFeeExemptionStore(),
          organizationId: input.organizationId,
          isExempt: input.isExempt,
          reason: input.reason,
          changedByKiloUserId: ctx.user.id,
        });
      } catch (error) {
        if (
          error instanceof OrganizationServiceFeeExemptionError &&
          error.code === 'organization_not_found'
        ) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Organization not found',
          });
        }
        throw error;
      }
    }),

  getHierarchy: adminProcedure
    .input(OrganizationIdInputSchema)
    .output(AdminOrganizationHierarchySchema)
    .query(async ({ input }) => {
      const { organizationId } = input;
      const parentOrganizations = alias(organizations, 'parent_organizations');

      const [organizationHierarchy] = await db
        .select({
          directory_id: organizations.directory_id,
          parent_id: parentOrganizations.id,
          parent_name: parentOrganizations.name,
          parent_directory_id: parentOrganizations.directory_id,
          parent_directory_group_id: parentOrganizations.directory_group_id,
          parent_directory_idp_id: parentOrganizations.directory_idp_id,
        })
        .from(organizations)
        .leftJoin(
          parentOrganizations,
          eq(organizations.parent_organization_id, parentOrganizations.id)
        )
        .where(eq(organizations.id, organizationId))
        .limit(1);

      if (!organizationHierarchy) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      const ancestors: Array<z.infer<typeof OrganizationHierarchySummarySchema>> = [];
      const visitedAncestorIds = new Set<string>();
      let currentParentId = organizationHierarchy.parent_id;

      while (currentParentId) {
        if (visitedAncestorIds.has(currentParentId)) {
          break;
        }
        visitedAncestorIds.add(currentParentId);

        const [ancestor] = await db
          .select({
            id: organizations.id,
            name: organizations.name,
            parent_organization_id: organizations.parent_organization_id,
            directory_id: organizations.directory_id,
            directory_group_id: organizations.directory_group_id,
            directory_idp_id: organizations.directory_idp_id,
          })
          .from(organizations)
          .where(eq(organizations.id, currentParentId))
          .limit(1);

        if (!ancestor) {
          break;
        }

        ancestors.push({
          id: ancestor.id,
          name: ancestor.name,
          directory_id: ancestor.directory_id,
          directory_group_id: ancestor.directory_group_id,
          directory_idp_id: ancestor.directory_idp_id,
        });
        currentParentId = ancestor.parent_organization_id;
      }

      const children = await db
        .select({
          id: organizations.id,
          name: organizations.name,
          directory_id: organizations.directory_id,
          directory_group_id: organizations.directory_group_id,
          directory_idp_id: organizations.directory_idp_id,
        })
        .from(organizations)
        .where(eq(organizations.parent_organization_id, organizationId))
        .orderBy(asc(organizations.name));

      return {
        parent: organizationHierarchy.parent_id
          ? {
              id: organizationHierarchy.parent_id,
              name: organizationHierarchy.parent_name ?? 'Unknown organization',
              directory_id: organizationHierarchy.parent_directory_id,
              directory_group_id: organizationHierarchy.parent_directory_group_id,
              directory_idp_id: organizationHierarchy.parent_directory_idp_id,
            }
          : null,
        ancestors,
        children,
        directory_id: organizationHierarchy.directory_id,
      };
    }),

  creditTransactions: adminProcedure
    .input(
      OrganizationIdInputSchema.extend({
        limit: z.number().int().min(1).max(100).optional(),
      })
    )
    .output(
      z.object({
        transactions: z.array(AdminCreditTransactionSchema),
        total_count: z.number().int().nonnegative(),
      })
    )
    .query(async ({ input }) => {
      return getAdminCreditTransactionsForOrganization(input.organizationId, {
        limit: input.limit,
      });
    }),

  nextCreditExpiration: adminProcedure
    .input(OrganizationIdInputSchema)
    .output(
      z.object({
        next_credit_expiration_at: z.string().datetime().nullable(),
        next_credit_expiration_amount: z.number().nullable(),
      })
    )
    .query(async ({ input }) => {
      const organizationId = input.organizationId;
      let organization = await getOrganizationById(organizationId);

      if (!organization) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      // Process pending credit expirations before returning stale balance/amount
      if (
        organization.next_credit_expiration_at &&
        new Date() >= new Date(organization.next_credit_expiration_at)
      ) {
        const expiryResult = await processOrganizationExpirations(organizationId, new Date());
        organization = { ...organization, ...expiryResult };
      }

      const next_credit_expiration_at = organization.next_credit_expiration_at
        ? new Date(organization.next_credit_expiration_at).toISOString()
        : null;
      const expiringTransactions = next_credit_expiration_at
        ? await fetchExpiringTransactionsForOrganization(organizationId)
        : [];

      const next_credit_expiration_amount = computeNextExpirationAmount(
        expiringTransactions,
        { id: organizationId, microdollars_used: organization.microdollars_used },
        next_credit_expiration_at
      );

      return {
        next_credit_expiration_at,
        next_credit_expiration_amount,
      };
    }),

  grantCredit: creditManagerProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'organization.credit.grant',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(GrantCreditInputSchema)
    .output(GrantCreditOutputSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, amount_usd, description } = input;
      const { user } = ctx;
      addAdminAuditMetadata({ amountUsd: amount_usd, creditKind: input.creditKind });

      const existingOrg = await getOrganizationById(organizationId);
      if (!existingOrg) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      const amountMicrodollars = toMicrodollars(amount_usd);
      const issuedAt = new Date();
      const paidPolicy =
        input.creditKind === 'paid' && amount_usd > 0
          ? resolvePaidCreditPolicy({
              source: 'admin',
              purchasedAt: issuedAt,
              terms: getPaidCreditTerms('admin', issuedAt),
            })
          : null;

      const explicit_expiry_date = input.expiry_date ? new Date(input.expiry_date) : null;
      const expiryFromHours = input.expiry_hours
        ? new Date(Date.now() + input.expiry_hours * millisecondsInHour)
        : null;
      // Negative grants must not expire (expiring a negative would mint credits)
      const credit_expiry_date =
        amount_usd < 0 || paidPolicy
          ? null
          : explicit_expiry_date && expiryFromHours
            ? explicit_expiry_date < expiryFromHours
              ? explicit_expiry_date
              : expiryFromHours
            : (explicit_expiry_date ?? expiryFromHours);
      const expiresAt = paidPolicy?.expiry_date ?? credit_expiry_date?.toISOString() ?? null;

      await db.transaction(async tx => {
        if (amountMicrodollars < 0) {
          await retireCreditBalance(tx, {
            owner: { type: 'organization', id: organizationId },
            actorId: user.id,
            creditCategory: 'organization_custom',
            description: description?.trim() || 'Admin credit debit',
            amountMicrodollars: -amountMicrodollars,
            now: issuedAt,
          });
          return;
        }
        const org = await reconcileCreditExpirationsInTransaction(
          { type: 'organization', id: organizationId },
          tx,
          issuedAt
        );

        const [grant] = await tx
          .insert(credit_transactions)
          .values({
            kilo_user_id: user.id,
            created_by_kilo_user_id: user.id,
            is_free: input.creditKind !== 'paid',
            amount_microdollars: amountMicrodollars,
            description: description?.trim() || 'Admin credit grant',
            credit_category: 'organization_custom',
            ...(paidPolicy ?? {}),
            credit_source: paidPolicy?.credit_source ?? 'promotion',
            expiry_date: expiresAt,
            organization_id: organizationId,
            original_baseline_microdollars_used: org.microdollars_used,
            expiration_baseline_microdollars_used: Math.min(
              org.microdollars_used,
              org.total_microdollars_acquired
            ),
          })
          .returning({ id: credit_transactions.id });
        if (!grant) throw new Error('Organization grant insertion failed');
        await recordRefundDebtRepayment(tx, {
          owner: { type: 'organization', id: organizationId },
          transactionId: grant.id,
          priorAcquired: org.total_microdollars_acquired,
          priorUsed: org.microdollars_used,
          amountMicrodollars,
        });

        await tx
          .update(organizations)
          .set({
            total_microdollars_acquired: sql`${organizations.total_microdollars_acquired} + ${amountMicrodollars}`,
            microdollars_balance: sql`${organizations.microdollars_balance} + ${amountMicrodollars}`,
            ...(expiresAt && {
              next_credit_expiration_at: sql`COALESCE(LEAST(${organizations.next_credit_expiration_at}, ${expiresAt}), ${expiresAt})`,
            }),
          })
          .where(eq(organizations.id, organizationId));
      });

      invalidateCreditCategoryStatsCache('organization_custom');

      return {
        message: `Successfully granted $${amount_usd} credits to organization ${existingOrg.name}`,
        amount_usd,
      };
    }),

  updateCreditExpiry: creditManagerProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'organization.credit.expiry.update',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(UpdateCreditExpiryInputSchema)
    .output(UpdateCreditExpiryOutputSchema)
    .mutation(async ({ input }) => {
      const { organizationId, transactionId, expiry_date } = input;
      const reason = input.reason && input.reason.length > 0 ? input.reason : undefined;

      const existingOrg = await getOrganizationById(organizationId);
      if (!existingOrg) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      const updated = await db.transaction(async tx => {
        const result = await updatePromotionalCreditExpiry(tx, {
          owner: { type: 'organization', id: organizationId },
          transactionId,
          expiryDate: expiry_date,
        });

        if (!result.ok) {
          switch (result.reason) {
            case 'not_found':
              throw new TRPCError({
                code: 'NOT_FOUND',
                message: 'Credit transaction not found for this organization',
              });
            case 'not_promotional_grant':
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message:
                  'Only positive promotional credit grants can have their expiration updated',
              });
            case 'already_closed':
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: 'This credit grant has already expired or been closed',
              });
            case 'fully_consumed':
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: 'This credit grant has no remaining balance to update',
              });
            case 'expiry_in_past':
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: 'Expiry date must be in the future',
              });
          }
        }

        return result;
      });

      addAdminAuditMetadata({
        transactionId,
        previousExpiryDate: updated.previousExpiryDate,
        expiryDate: updated.expiryDate,
        remainingMicrodollars: updated.remainingMicrodollars,
        ...(reason ? { reason: redactEmailAddressesInAuditText(reason) } : {}),
      });

      return {
        transactionId,
        previous_expiry_date: updated.previousExpiryDate,
        expiry_date: updated.expiryDate,
        remaining_microdollars: updated.remainingMicrodollars,
        message: updated.expiryDate
          ? `Updated credit expiration to ${updated.expiryDate.slice(0, 10)}`
          : 'Removed expiration date from credit grant',
      };
    }),

  nullifyCredits: creditManagerProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'organization.credit.nullify',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(NullifyCreditsInputSchema)
    .output(NullifyCreditsOutputSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, description } = input;
      const { user } = ctx;

      const result = await db.transaction(async tx => {
        const [lockedOrg] = await tx
          .select({
            total_microdollars_acquired: organizations.total_microdollars_acquired,
            microdollars_used: organizations.microdollars_used,
            name: organizations.name,
          })
          .from(organizations)
          .where(eq(organizations.id, organizationId))
          .for('update');

        if (!lockedOrg) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Organization not found',
          });
        }

        const retired = await retireCreditBalance(tx, {
          owner: { type: 'organization', id: organizationId },
          actorId: user.id,
          creditCategory: 'organization_custom',
          description: description?.trim() || 'Admin credit nullification',
        });
        if (retired <= 0) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Organization has no credits to nullify',
          });
        }

        return {
          orgName: lockedOrg.name,
          amountUsdNullified: retired / 1_000_000,
        };
      });

      addAdminAuditMetadata({ amountUsdNullified: result.amountUsdNullified });
      invalidateCreditCategoryStatsCache('organization_custom');

      return {
        message: `Successfully nullified $${result.amountUsdNullified.toFixed(2)} credits from organization ${result.orgName}`,
        amount_usd_nullified: result.amountUsdNullified,
      };
    }),

  getMetrics: adminProcedure.output(OrganizationMetricsSchema).query(async () => {
    // "Paying" = has at least one seats purchase record, not deleted
    const payingCondition = and(
      isNull(organizations.deleted_at),
      sql`EXISTS (
        SELECT 1 FROM ${organization_seats_purchases}
        WHERE ${organization_seats_purchases.organization_id} = ${organizations.id}
      )`
    );

    const planOptions = new Set<string>(OrganizationPlanSchema.options);

    const [metrics] = await db
      .select({
        activeOrgCount: count(),
        totalSeats: sql<number>`COALESCE(SUM(${organizations.seat_count}), 0)::int`,
        teamsCount: planOptions.has('teams')
          ? sql<number>`COUNT(*) FILTER (WHERE ${organizations.plan} = 'teams')::int`
          : sql<number>`0`,
        enterpriseCount: planOptions.has('enterprise')
          ? sql<number>`COUNT(*) FILTER (WHERE ${organizations.plan} = 'enterprise')::int`
          : sql<number>`0`,
      })
      .from(organizations)
      .where(payingCondition);

    return {
      activeOrgCount: metrics?.activeOrgCount ?? 0,
      teamsCount: metrics?.teamsCount ?? 0,
      enterpriseCount: metrics?.enterpriseCount ?? 0,
      totalSeats: metrics?.totalSeats ?? 0,
    };
  }),

  searchParentMembers: adminProcedure
    .input(SearchParentMembersInputSchema)
    .query(async ({ input }) => {
      const organization = await getOrganizationById(input.organizationId);
      if (!organization?.parent_organization_id) {
        return { users: [] };
      }

      const childMemberships = alias(organization_memberships, 'child_memberships');
      const pattern = `%${escapeLikePattern(input.search)}%`;
      const users = await db
        .select({
          id: kilocode_users.id,
          google_user_email: kilocode_users.google_user_email,
          google_user_name: kilocode_users.google_user_name,
        })
        .from(organization_memberships)
        .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
        .innerJoin(
          organizations,
          and(
            eq(organizations.id, organization_memberships.organization_id),
            isNull(organizations.deleted_at)
          )
        )
        .leftJoin(
          childMemberships,
          and(
            eq(childMemberships.organization_id, organization.id),
            eq(childMemberships.kilo_user_id, kilocode_users.id)
          )
        )
        .where(
          and(
            eq(organization_memberships.organization_id, organization.parent_organization_id),
            eq(kilocode_users.is_bot, false),
            isNull(childMemberships.id),
            or(
              ilike(kilocode_users.google_user_email, pattern),
              ilike(kilocode_users.google_user_name, pattern)
            )
          )
        )
        .limit(10);

      return { users };
    }),
  addMember: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'organization.member.admin_add',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(AddMemberInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, userId, role } = input;

      const organization = await getOrganizationById(organizationId);
      if (!organization) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      const existingUser = await findUserById(userId);
      if (!existingUser) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'User not found',
        });
      }

      if (organization.parent_organization_id) {
        const [parentMembership] = await db
          .select({ id: organization_memberships.id })
          .from(organization_memberships)
          .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
          .innerJoin(
            organizations,
            and(
              eq(organizations.id, organization_memberships.organization_id),
              isNull(organizations.deleted_at)
            )
          )
          .where(
            and(
              eq(organization_memberships.organization_id, organization.parent_organization_id),
              eq(organization_memberships.kilo_user_id, userId),
              eq(kilocode_users.is_bot, false)
            )
          )
          .limit(1);
        if (!parentMembership || existingUser.is_bot) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message:
              'Child organizations can only add people who are already members of the parent organization.',
          });
        }
      }

      const ssoPolicy = await resolveEffectiveOrganizationSsoPolicy(organizationId);
      if (ssoPolicy.status === 'misconfigured') {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Organization SSO policy is misconfigured',
        });
      }

      const userDomain = normalizedDomainFromEmail(existingUser.google_user_email);
      if (
        !existingUser.is_bot &&
        ssoPolicy.status === 'required' &&
        userDomain !== null &&
        ssoPolicy.domains.includes(userDomain)
      ) {
        const workosProviders = await db
          .select({ hostedDomain: user_auth_provider.hosted_domain })
          .from(user_auth_provider)
          .where(
            and(
              eq(user_auth_provider.kilo_user_id, userId),
              eq(user_auth_provider.provider, 'workos')
            )
          );
        const workosProvider = workosProviders.find(provider => {
          if (provider.hostedDomain === null) return false;
          const hostedDomain =
            normalizeSsoDomain(provider.hostedDomain) ?? provider.hostedDomain.trim().toLowerCase();
          return ssoPolicy.domains.includes(hostedDomain);
        });
        if (!workosProvider) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'User must authenticate through the organization SSO provider first',
          });
        }
      }

      let added: boolean;
      try {
        added = await withWebAuthorityWriter(async tx => {
          await lockOrganizationMembershipMutation(tx, organizationId, userId);
          const inserted = await addUserToOrganization(organizationId, userId, role, tx);
          await clearOrganizationMembershipRemoval(tx, organizationId, userId);
          return inserted;
        });
      } catch (error) {
        if (error instanceof OrganizationSsoDomainMismatchError) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
        }
        throw error;
      }
      addAdminAuditMetadata({ userId, role, added });

      if (added) {
        invalidateProfileRedirectPathCache(userId);
        await createAuditLog({
          organization_id: organizationId,
          action: 'organization.member.admin_add',
          actor_name: ctx.user.google_user_name,
          actor_email: ctx.user.google_user_email,
          actor_id: ctx.user.id,
          details: { id: 'member.added', email: existingUser.google_user_email, role },
          message: `Added ${existingUser.google_user_email} as ${role}`,
        });
      }

      return successResult();
    }),

  delete: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['organization.delete'] } })
    .input(OrganizationIdInputSchema)
    .mutation(async ({ input, ctx }) => {
      setAdminAuditTarget(organizationActionTarget(input.organizationId));
      const { organizationId } = input;

      const existingOrg = await getOrganizationById(organizationId);
      if (!existingOrg) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      // Block deletion while a non-ended subscription exists (Subscription Lifecycle rule 10)
      const latestPurchase = await getMostRecentSeatPurchase(organizationId);
      if (latestPurchase && latestPurchase.subscription_status !== 'ended') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            'Cannot delete organization with an active subscription. Cancel the subscription first.',
        });
      }

      // Secondary guard: check Stripe directly in case a live subscription exists
      // but the webhook hasn't recorded it locally yet (e.g., checkout just completed).
      if (existingOrg.stripe_customer_id) {
        const { getSubscriptionsForStripeCustomerId } = await import('@/lib/stripe');
        const stripeSubs = await getSubscriptionsForStripeCustomerId(
          existingOrg.stripe_customer_id
        );
        if (stripeSubs.some(sub => sub.ended_at == null)) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message:
              'Cannot delete organization with an active subscription. Cancel the subscription first.',
          });
        }
      }

      let affectedUserIds: string[] = [];
      let deletedParentId: string | null = null;
      try {
        await withWebAuthorityWriter(async tx => {
          const currentParentId = await lockCurrentOrganizationHierarchy(tx, organizationId);
          deletedParentId = currentParentId;
          await assertOrganizationHierarchyChangeAllowed(tx, organizationId, currentParentId);
          affectedUserIds = await markOrganizationAsDeleted(organizationId, tx);
        });
        invalidateOrganizationEntitlementCache(organizationId);
        invalidateOrganizationSsoPolicyCache(organizationId);
        await disconnectLeavingFamilyReviewLinks({
          organizationId,
          previousRootOrganizationId: deletedParentId ?? organizationId,
        });
      } catch (error) {
        if (error instanceof Error && error.message === KILO_PASS_ORG_HIERARCHY_ALLOCATION_ERROR) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: KILO_PASS_ORG_HIERARCHY_ALLOCATION_ERROR,
          });
        }
        throw error;
      }

      await recordAdminAction(ctx, {
        action: 'organization.delete',
        target: organizationActionTarget(organizationId),
        message: 'Deleted organization',
        metadata: { name: existingOrg.name },
      });

      // The database already denies access: the organization is soft-deleted.
      // Cached grants expire within the documented cache bound, so fan-out is
      // best-effort and bounded after the response instead of extending the
      // admin mutation for every member.
      await runAfterResponse(() =>
        invalidateOrganizationSessionAccessForUsers(organizationId, affectedUserIds)
      );

      return successResult();
    }),

  list: adminProcedure
    .input(OrganizationListInputSchema)
    .output(OrganizationsApiGetResponseSchema)
    .query(async ({ input }) => {
      // Single-source-of-truth for "has platform X integration" — keeps the
      // active/pending status set defined in one place across github, gitlab,
      // slack so future status rule changes can't drift between platforms.
      const hasPlatformIntegrationSql = (
        platform: 'github' | 'gitlab' | 'slack',
        orgIdColumn: PgColumn
      ): SQL<boolean> =>
        sql<boolean>`EXISTS (SELECT 1 FROM ${platform_integrations} pi WHERE pi.owned_by_organization_id = ${orgIdColumn} AND pi.platform = ${platform} AND pi.integration_status IN ('active', 'pending'))`;

      const {
        page,
        limit,
        sortBy,
        sortOrder,
        search,
        mode,
        include_deleted,
        stripe_status,
        plan,
        has_usage,
        has_multiple_users,
        trial_ending_in_future,
      } = input;

      const searchTerm = search.trim();
      const sortField = sortBy;
      const sortsByKiloPassTier = sortField === 'kilo_pass_tier';

      const conditions = [];

      if (searchTerm) {
        const searchConditions = [
          ilike(organizations.name, `%${escapeLikePattern(searchTerm)}%`),
          eq(organizations.stripe_customer_id, searchTerm),
        ];

        if (isValidUUID(searchTerm)) {
          searchConditions.push(eq(organizations.id, searchTerm));
        }

        conditions.push(or(...searchConditions));
      }

      if (plan) {
        conditions.push(eq(organizations.plan, plan));
      }

      // Deleted filter: unless include_deleted is true, hide soft-deleted orgs
      if (!include_deleted) {
        conditions.push(isNull(organizations.deleted_at));
      }

      // Trial-tab filter: only orgs that have actually used credits.
      if (has_usage) {
        conditions.push(gt(organizations.microdollars_used, 0));
      }

      // Trial-tab filter: only orgs whose effective trial end maps to the
      // trial_active entitlement stage. Match the entitlement fallback for orgs
      // that never had free_trial_end_at persisted.
      if (trial_ending_in_future) {
        conditions.push(
          sql`COALESCE(${organizations.free_trial_end_at}, ${organizations.created_at} + ${ORGANIZATION_TRIAL_DURATION_DAYS} * INTERVAL '1 day') >= NOW() + ${ORGANIZATION_TRIAL_ACTIVE_MIN_DAYS_REMAINING} * INTERVAL '1 day'`
        );
      }

      const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

      // Lateral subquery to get the latest subscription per organization (any
      // status). Correlated per organization so the existing composite index
      // (organization_id, created_at DESC NULLS FIRST) answers one top-one
      // lookup instead of scanning and sorting the whole table in a window.
      // Declared before orderCondition so derived sort keys (Stripe status,
      // Subscription) can reference it.
      const latestSubscriptions = db
        .select({
          organization_id: organization_seats_purchases.organization_id,
          amount_usd: organization_seats_purchases.amount_usd,
          subscription_status: organization_seats_purchases.subscription_status,
        })
        .from(organization_seats_purchases)
        .where(eq(organization_seats_purchases.organization_id, organizations.id))
        .orderBy(desc(organization_seats_purchases.created_at))
        .limit(1)
        .as('latest_subscriptions');

      // Built per request from the canonical paid status set and interpolated as
      // bound parameters so admin MRR display and sorting cannot drift from it.
      const paidSeatSubscriptionStatusList = sql.join(
        PAID_ORGANIZATION_SEAT_SUBSCRIPTION_STATUSES.map(status => sql`${status}`),
        sql`, `
      );

      // Lateral top-one lookup for the organization's Kilo Pass agreement,
      // split into two index-ordered branches so it never sorts the org's
      // agreement history:
      // - UQ_kilo_pass_org_agreements_one_non_ended_parent guarantees at most
      //   one non-ended agreement per parent, so that branch is a single
      //   partial-index probe without an ordering step;
      // - the ended branch takes the newest ended row through
      //   IDX_kilo_pass_org_agreements_parent_created, scanning past at most
      //   the single non-ended row allowed by the unique index.
      // The outer ordering compares only those at most two candidates.
      const kiloPassAgreementColumns = {
        organization_id: kilo_pass_org_agreements.parent_organization_id,
        kilo_pass_tier: kilo_pass_org_term_versions.tier,
        kilo_pass_state: kilo_pass_org_agreements.state,
        created_at: kilo_pass_org_agreements.created_at,
      };
      const nonEndedKiloPassAgreement = db
        .select({
          ...kiloPassAgreementColumns,
          kilo_pass_ended_rank: sql<number>`0`.as('kilo_pass_ended_rank'),
        })
        .from(kilo_pass_org_agreements)
        .innerJoin(
          kilo_pass_org_term_versions,
          eq(kilo_pass_org_agreements.term_version_id, kilo_pass_org_term_versions.id)
        )
        .where(
          and(
            eq(kilo_pass_org_agreements.parent_organization_id, organizations.id),
            // Keep the partial-index predicate literal so PostgreSQL can prove
            // implication for UQ_kilo_pass_org_agreements_one_non_ended_parent.
            sql`${kilo_pass_org_agreements.state} <> 'ended'`
          )
        )
        .limit(1);
      const endedKiloPassAgreement = db
        .select({
          ...kiloPassAgreementColumns,
          kilo_pass_ended_rank: sql<number>`1`.as('kilo_pass_ended_rank'),
        })
        .from(kilo_pass_org_agreements)
        .innerJoin(
          kilo_pass_org_term_versions,
          eq(kilo_pass_org_agreements.term_version_id, kilo_pass_org_term_versions.id)
        )
        .where(
          and(
            eq(kilo_pass_org_agreements.parent_organization_id, organizations.id),
            eq(kilo_pass_org_agreements.state, 'ended')
          )
        )
        .orderBy(desc(kilo_pass_org_agreements.created_at))
        .limit(1);
      const organizationKiloPassAgreements = nonEndedKiloPassAgreement
        .unionAll(endedKiloPassAgreement)
        .orderBy(sql`"kilo_pass_ended_rank" ASC`, sql`"created_at" DESC`)
        .limit(1)
        .as('organization_kilo_pass_agreements');

      let orderCondition: SQL;
      const orderFunction = sortOrder === 'asc' ? asc : desc;
      // For sort keys that come from a derived/aggregate column or a joined
      // table, build an explicit drizzle expression. Plain organizations columns
      // fall through to indexing into the table object.
      if (sortField === 'member_count') {
        orderCondition = orderFunction(count(kilocode_users.id));
      } else if (sortField === 'balance') {
        orderCondition = orderFunction(
          sql`${organizations.total_microdollars_acquired} - ${organizations.microdollars_used}`
        );
      } else if (sortField === 'subscription_amount_usd') {
        orderCondition = orderFunction(
          sql`CASE WHEN ${latestSubscriptions.subscription_status} IN (${paidSeatSubscriptionStatusList}) THEN ${latestSubscriptions.amount_usd}::float8 ELSE NULL END`
        );
      } else if (sortField === 'latest_stripe_status') {
        orderCondition = orderFunction(latestSubscriptions.subscription_status);
      } else if (sortField === 'kilo_pass_tier') {
        orderCondition = orderFunction(organizationKiloPassAgreements.kilo_pass_tier);
      } else {
        // 'name', 'plan', 'microdollars_used' all map to organizations columns.
        orderCondition = orderFunction(organizations[sortField]);
      }

      const organizationFields = {
        id: organizations.id,
        name: organizations.name,
        created_at: organizations.created_at,
        updated_at: organizations.updated_at,
        microdollars_used: organizations.microdollars_used,
        total_microdollars_acquired: organizations.total_microdollars_acquired,
        next_credit_expiration_at: organizations.next_credit_expiration_at,
        stripe_customer_id: organizations.stripe_customer_id,
        auto_top_up_enabled: organizations.auto_top_up_enabled,
        settings: organizations.settings,
        // Counts kilocode_users.id rather than organization_memberships.id so
        // billing-manager seats and bot users (filtered out of the user-side
        // join) are excluded.
        member_count: count(kilocode_users.id).as('member_count'),
        seat_count: organizations.seat_count,
        require_seats: organizations.require_seats,
        created_by_kilo_user_id: organizations.created_by_kilo_user_id,
        deleted_at: organizations.deleted_at,
        sso_domains: sql<
          string[]
        >`COALESCE((SELECT array_agg(d.domain ORDER BY d.domain) FROM organization_sso_domains d WHERE d.organization_id = ${organizations.id}), '{}'::text[])`,
        parent_organization_id: organizations.parent_organization_id,
        plan: organizations.plan,
        free_trial_end_at: organizations.free_trial_end_at,
        company_domain: organizations.company_domain,
        // Null out subscription_amount_usd for non-billable statuses so the
        // "Subscription" column doesn't display the dollar amount of a churned
        // plan as if it were current MRR. Reading "latest_stripe_status" tells
        // admins the lifecycle state separately. Cast to float8 so the JSON
        // payload matches the column's `mode: 'number'` declaration.
        subscription_amount_usd: sql<
          number | null
        >`CASE WHEN ${latestSubscriptions.subscription_status} IN (${paidSeatSubscriptionStatusList}) THEN ${latestSubscriptions.amount_usd}::float8 ELSE NULL END`.as(
          'subscription_amount_usd'
        ),
        latest_stripe_status: latestSubscriptions.subscription_status,
        kilo_pass_tier: sortsByKiloPassTier
          ? organizationKiloPassAgreements.kilo_pass_tier
          : sql<string | null>`NULL`.as('kilo_pass_tier'),
        kilo_pass_state: sortsByKiloPassTier
          ? organizationKiloPassAgreements.kilo_pass_state
          : sql<typeof kilo_pass_org_agreements.$inferSelect.state | null>`NULL`.as(
              'kilo_pass_state'
            ),
        kiloclaw_count:
          sql<number>`(SELECT COUNT(*) FROM kiloclaw_instances ki WHERE ki.organization_id = ${organizations.id} AND ki.destroyed_at IS NULL)::int`.as(
            'kiloclaw_count'
          ),
        has_github_integration: hasPlatformIntegrationSql('github', organizations.id).as(
          'has_github_integration'
        ),
        has_gitlab_integration: hasPlatformIntegrationSql('gitlab', organizations.id).as(
          'has_gitlab_integration'
        ),
        has_slack_integration: hasPlatformIntegrationSql('slack', organizations.id).as(
          'has_slack_integration'
        ),
        has_sso_configured:
          sql<boolean>`EXISTS (SELECT 1 FROM organization_sso_domains d WHERE d.organization_id = ${organizations.id})`.as(
            'has_sso_configured'
          ),
        has_data_privacy:
          sql<boolean>`${organizations.settings} -> 'data_collection' IS NOT NULL`.as(
            'has_data_privacy'
          ),
      };

      // Build base query without status-specific joins.
      // The member_count we surface excludes billing-manager seats and bot
      // users, so the membership join filters role and the user join filters
      // is_bot. With LEFT JOINs and a `count(kilocode_users.id)` aggregate,
      // rows that don't match those filters drop out of the count without
      // dropping the org from the result set.
      // Attach the lateral lookups directly to organizations before the
      // membership joins so each probe runs once per organization rather than
      // once per membership row.
      const baseQuery = db
        .select(organizationFields)
        .from(organizations)
        .leftJoinLateral(latestSubscriptions, sql`true`)
        .$dynamic();

      const baseQueryWithKiloPassLateral = sortsByKiloPassTier
        ? baseQuery.leftJoinLateral(organizationKiloPassAgreements, sql`true`)
        : baseQuery;

      const baseQueryWithCommonJoins = baseQueryWithKiloPassLateral
        .leftJoin(
          organization_memberships,
          and(
            eq(organizations.id, organization_memberships.organization_id),
            isSeatConsumingRoleSql(organization_memberships.role)
          )
        )
        .leftJoin(
          kilocode_users,
          and(
            eq(kilocode_users.id, organization_memberships.kilo_user_id),
            eq(kilocode_users.is_bot, false)
          )
        );

      // Add mode-based and stripe_status conditions
      const statusConditions: (SQL | undefined)[] = whereCondition ? [whereCondition] : [];

      // mode is a page-level scope with no filter control, so a search ignores
      // it; otherwise an org outside the page's scope (e.g. an enterprise org
      // without a seats purchase on the paying page) can't be found at all.
      const effectiveMode = searchTerm ? 'all' : mode;

      if (effectiveMode === 'paying') {
        // Old form required a seats purchase; sales-demo orgs have none;
        // include them so admins can reopen.
        statusConditions.push(
          or(
            sql`EXISTS (
              SELECT 1 FROM ${organization_seats_purchases}
              WHERE ${organization_seats_purchases.organization_id} = ${organizations.id}
            )`,
            isSalesDemoSettings(sql`${organizations.settings}`)
          )
        );
      } else if (effectiveMode === 'trial') {
        // Trial: has never had a seats purchase. Exclude sales-demo orgs so
        // they don't appear on both the paying and trial lists.
        statusConditions.push(
          sql`NOT EXISTS (
            SELECT 1 FROM ${organization_seats_purchases}
            WHERE ${organization_seats_purchases.organization_id} = ${organizations.id}
          )`
        );
        statusConditions.push(sql`NOT ${isSalesDemoSettings(sql`${organizations.settings}`)}`);
      }
      // mode === 'all': no subscription filter

      // Filter by Stripe subscription status (latest subscription for this org)
      if (stripe_status) {
        // Old form required the latest subscription status to match; sales-demo
        // orgs have no seats purchase, so include them for admins.
        statusConditions.push(
          or(
            sql`${latestSubscriptions.subscription_status} = ${stripe_status}`,
            isSalesDemoSettings(sql`${organizations.settings}`)
          )
        );
      }

      const finalWhereCondition =
        statusConditions.length > 0 ? and(...statusConditions) : undefined;

      // Trial-tab "users > 1" filter is on the aggregate member_count, so it
      // has to go in HAVING (not WHERE). Same exclusions as the displayed
      // count: billing-manager seats and bot users do not count toward the
      // "more than one user" threshold.
      const havingCondition = has_multiple_users ? gt(count(kilocode_users.id), 1) : undefined;

      // Execute main query with pagination
      const filteredOrganizations = await baseQueryWithCommonJoins
        .where(finalWhereCondition)
        .groupBy(
          organizations.id,
          latestSubscriptions.amount_usd,
          latestSubscriptions.subscription_status,
          ...(sortsByKiloPassTier
            ? [
                organizationKiloPassAgreements.kilo_pass_tier,
                organizationKiloPassAgreements.kilo_pass_state,
              ]
            : [])
        )
        .having(havingCondition)
        .orderBy(orderCondition)
        .limit(limit)
        .offset((page - 1) * limit);

      const organizationsWithKiloPassTiers = sortsByKiloPassTier
        ? filteredOrganizations
        : await (async () => {
            const organizationIds = filteredOrganizations.map(organization => organization.id);

            if (organizationIds.length === 0) {
              return filteredOrganizations;
            }

            const agreementRows = await db
              .select({
                organization_id: organizationKiloPassAgreements.organization_id,
                kilo_pass_tier: organizationKiloPassAgreements.kilo_pass_tier,
                kilo_pass_state: organizationKiloPassAgreements.kilo_pass_state,
              })
              .from(organizations)
              .innerJoinLateral(organizationKiloPassAgreements, sql`true`)
              .where(inArray(organizations.id, organizationIds));

            const kiloPassByOrganizationId = new Map(
              agreementRows.map(row => [row.organization_id, row])
            );

            return filteredOrganizations.map(organization => {
              const agreement = kiloPassByOrganizationId.get(organization.id);
              return {
                ...organization,
                kilo_pass_tier: agreement?.kilo_pass_tier ?? null,
                kilo_pass_state: agreement?.kilo_pass_state ?? null,
              };
            });
          })();

      let totalOrganizationCount: number;

      if (has_multiple_users) {
        // Mirror the membership + user joins from baseQuery only when the
        // has_multiple_users HAVING clause needs the excluded member count.
        // Join the subscription lateral before the membership joins when the
        // status filter needs it, and skip it entirely otherwise.
        const countBase = db.select({ id: organizations.id }).from(organizations).$dynamic();
        const countBaseWithSubscription = stripe_status
          ? countBase.leftJoinLateral(latestSubscriptions, sql`true`)
          : countBase;

        const matchingOrganizations = countBaseWithSubscription
          .leftJoin(
            organization_memberships,
            and(
              eq(organizations.id, organization_memberships.organization_id),
              isSeatConsumingRoleSql(organization_memberships.role)
            )
          )
          .leftJoin(
            kilocode_users,
            and(
              eq(kilocode_users.id, organization_memberships.kilo_user_id),
              eq(kilocode_users.is_bot, false)
            )
          )
          .where(finalWhereCondition)
          .groupBy(organizations.id)
          .having(havingCondition)
          .as('matching_organizations');

        const [countResult] = await db.select({ count: count() }).from(matchingOrganizations);
        totalOrganizationCount = countResult?.count ?? 0;
      } else {
        const countBase = db.select({ count: count() }).from(organizations).$dynamic();

        const countQuery = stripe_status
          ? countBase.leftJoinLateral(latestSubscriptions, sql`true`).where(finalWhereCondition)
          : countBase.where(finalWhereCondition);

        const [countResult] = await countQuery;
        totalOrganizationCount = countResult?.count ?? 0;
      }

      const totalPages = Math.ceil(totalOrganizationCount / limit);

      return {
        organizations: organizationsWithKiloPassTiers.map(organization => ({
          ...organization,
          has_provider_controls: hasActiveOrganizationModelPolicy(organization.settings),
        })),
        pagination: {
          page,
          limit,
          total: totalOrganizationCount,
          totalPages,
        },
      };
    }),

  search: adminProcedure
    .input(OrganizationSearchInputSchema)
    .output(z.array(OrganizationSearchResultSchema))
    .query(async ({ input }) => {
      const { search, limit, childOfOrganizationId } = input;
      const searchTerm = search.trim();

      if (!searchTerm) {
        return [];
      }

      const searchConditions = [ilike(organizations.name, `%${escapeLikePattern(searchTerm)}%`)];

      if (isValidUUID(searchTerm)) {
        searchConditions.push(eq(organizations.id, searchTerm));
      }

      const conditions = [or(...searchConditions), isNull(organizations.deleted_at)];

      if (childOfOrganizationId) {
        const [parentOrganization] = await db
          .select({ parent_organization_id: organizations.parent_organization_id })
          .from(organizations)
          .where(and(eq(organizations.id, childOfOrganizationId), isNull(organizations.deleted_at)))
          .limit(1);

        if (!parentOrganization || parentOrganization.parent_organization_id) {
          return [];
        }

        conditions.push(ne(organizations.id, childOfOrganizationId));
        conditions.push(isNull(organizations.parent_organization_id));
        conditions.push(
          sql`NOT EXISTS (SELECT 1 FROM ${organizations} child_organizations WHERE child_organizations.parent_organization_id = ${organizations.id} AND child_organizations.deleted_at IS NULL)`
        );
      }

      const results = await db
        .select({
          id: organizations.id,
          name: organizations.name,
        })
        .from(organizations)
        .where(and(...conditions))
        .orderBy(asc(organizations.name))
        .limit(limit);

      return results;
    }),
});
