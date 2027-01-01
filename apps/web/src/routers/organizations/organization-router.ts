import { KILO_API_MCP_CALL_SCOPE, KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { organizationAwsComputeRouter } from '@/routers/aws-compute-router';
import {
  canManageOrganizationBilling,
  invitableOrganizationRoles,
  ORGANIZATION_PARENT_ACCESS_ROLES,
  ORGANIZATION_ROLE_PRIORITY,
} from '@kilocode/app-shared/organizations';
import {
  organization_memberships,
  organization_seats_purchases,
  organizations,
  type Organization,
} from '@kilocode/db/schema';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { timedUsageQuery } from '@/lib/usage-query';
import { readOrganizationUsageSummary } from '@/lib/organizations/organization-usage-summary';
import { successResult } from '@kilocode/web-shared/lib/maybe-result';
import type {
  InheritedChildOrganization,
  MemberOrganizationWithMembers,
  OrganizationRole,
  OrganizationWithMembers,
  OrganizationWithMembersResponse,
  SidebarOrganization,
  UserOrganizationWithInheritedChildren,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  OrganizationNameSchema,
  UsageStatsSchema,
  TimePeriodSchema,
  OrganizationCreateRequestSchema,
  OrganizationPlanSchema,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import { CompanyDomainSchema } from '@kilocode/web-shared/lib/organizations/company-domain';
import {
  createOrganization,
  getOrganizationById,
  getOrganizationMembers,
  getUserOrganizationsForSidebar,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { getRequestUserOrganizationsWithSeats } from '@/lib/organizations/server-component-organizations';
import { getOrCreateStripeCustomerIdForOrganization } from '@/lib/organizations/organization-billing';
import {
  toClientOrganization,
  toClientOrganizationSettings,
} from '@/lib/organizations/client-organization';
import { loadOrganizationSsoView } from '@/lib/organizations/organization-sso-view';
import { getStripeInvoices, getStripeInvoicesPage } from '@/lib/stripe';
import {
  adminProcedure,
  baseProcedure,
  createTRPCRouter,
} from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationAccessRole,
  ensureOrganizationAccess,
  getOrganizationsAccessRoles,
  assertOrganizationSso,
  requireLiveOrganizationForPlatformAdmin,
  organizationMemberProcedure,
  organizationAdminMutationProcedure,
  organizationBillingProcedure,
  organizationBillingMutationProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import { organizationsMembersRouter } from '@/routers/organizations/organization-members-router';
import { organizationsSubscriptionRouter } from '@/routers/organizations/organization-subscription-router';
import { organizationsSettingsRouter } from '@/routers/organizations/organization-settings-router';
import { organizationsUsageDetailsRouter } from '@/routers/organizations/organization-usage-details-router';
import { organizationRequestLogsRouter } from '@/routers/organizations/organization-request-logs-router';
import { organizationServiceAccountsRouter } from '@/routers/organizations/organization-service-accounts-router';
import { TRPCError } from '@trpc/server';
import {
  addAdminAuditMetadata,
  inputFieldTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import * as z from 'zod';
import {
  excludeOrganizationConsumptionTransactionsSql,
  getCreditTransactionsForOrganization,
  getCreditTransactionsForOrganizationPage,
} from '@kilocode/web-shared/lib/creditTransactions';
import { getCreditBlocks, computeExpiringCreditGroups } from '@/lib/getCreditBlocks';
import { loadOpenExpiringCreditTransactions } from '@/lib/open-expiring-credits';
import { ORGANIZATION_CREDIT_ACTOR } from '@kilocode/db/credit-expiration';
import {
  processOrganizationExpirations,
  type CreditTransactionForBlocks,
} from '@kilocode/web-shared/lib/creditExpiration';
import { credit_transactions } from '@kilocode/db/schema';
import { getOrganizationSeatUsage } from '@/lib/organizations/organization-seats';
import {
  buildOrganizationOnboardingChecklist,
  getOrganizationOnboardingState,
  OrganizationOnboardingChecklistSchema,
} from '@/lib/organizations/onboarding-checklist';
import { organizationSsoRouter } from '@/routers/organizations/organization-sso-router';
import { organizationAuditLogRouter } from '@/routers/organizations/organization-audit-log-router';
import { organizationAdminRouter } from '@/routers/organizations/organization-admin-router';
import { organizationModesRouter } from '@/routers/organizations/organization-modes-router';
import { organizationAiAttributionRouter } from '@/routers/organizations/organization-ai-attribution-router';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import PostHogClient from '@kilocode/web-shared/lib/posthog';
import { organizationReviewAgentRouter } from '@/routers/organizations/organization-code-reviews-router';
import { organizationCloudAgentNextRouter } from '@/routers/organizations/organization-cloud-agent-next-router';
import { organizationSecurityAgentRouter } from '@/routers/organizations/organization-security-agent-router';
import { organizationSecurityAuditLogRouter } from '@/routers/organizations/organization-security-audit-log-router';
import { organizationAutoTopUpRouter } from '@/routers/organizations/organization-auto-top-up-router';
import { organizationKiloclawRouter } from '@/routers/organizations/organization-kiloclaw-router';
import { organizationBitbucketRouter } from '@/routers/organizations/organization-bitbucket-router';
import { organizationFundsRouter } from '@/routers/organizations/organization-funds-router';
import { organizationKiloPassRouter } from '@/routers/organizations/organization-kilo-pass-router';
import { organizationBillingDetailsRouter } from '@/routers/organizations/organization-billing-details-router';
import { organizationGroupsRouter } from '@/routers/organizations/organization-groups-router';
import { organizationSubOrganizationsRouter } from '@/routers/organizations/organization-sub-organizations-router';
import { organizationSalesDemoRouter } from '@/routers/organizations/organization-sales-demo-router';
import { organizationMcpGuardrailsRouter } from './organization-mcp-guardrails-router';
import { organizationGuardrailsRouter } from '@/routers/organizations/organization-guardrails-router';
import { organizationEffectivePoliciesRouter } from '@/routers/organizations/organization-effective-policies-router';
import { bumpOrganizationGroupPolicyRevision } from '@kilocode/web-shared/lib/organizations/organization-groups';
import { createChildOrganization } from '@/lib/organizations/organization-hierarchy';
import { readOrganizationEntitlementClassification } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { invalidateOrganizationEntitlementCache } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import { buildOrganizationTrialStatus } from '@/lib/organizations/organization-trial-status';
import { runAfterResponse } from '@/lib/after-response';
import {
  isGitForgeAutoEnrollCandidate,
  isSameOriginGitForgeAutoEnrollRequest,
  scheduleGitForgeAutoEnroll,
} from '@/lib/integrations/platforms/git-forge-auto-enroll';
import { renameAnthropicUserProfile } from '@kilocode/web-shared/lib/ai-gateway/anthropic-user-profiles/api';
import { isClaudeOperatorConfigured } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/operator';

const OrganizationUpdateSchema = OrganizationIdInputSchema.extend({
  name: OrganizationNameSchema,
});

const OrganizationSeatsUpdateSchema = OrganizationIdInputSchema.extend({
  seatsRequired: z.boolean(),
});

const OrganizationCreateChildSchema = OrganizationIdInputSchema.extend({
  name: OrganizationNameSchema,
});

const OrganizationOnboardingSummarySchema = z.object({
  balanceMicrodollars: z.number(),
  recommendationsDigestEnabled: z.boolean(),
});

const OrganizationSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  plan: OrganizationPlanSchema,
  settings: z.custom<Organization['settings']>(),
});

const OrganizationPaymentSummarySchema = z.object({
  name: z.string(),
  settings: z.custom<Organization['settings']>(),
  total_microdollars_acquired: z.number(),
  microdollars_used: z.number(),
});

const OrganizationInvoicesInputSchema = OrganizationIdInputSchema.extend({
  period: TimePeriodSchema.optional().default('month'),
});

/** Most recent deductions one credit-blocks answer lists; the paged ledger holds the rest. */
const MAX_CREDIT_BLOCK_DEDUCTIONS = 100;

const OrganizationTransactionsPageInputSchema = OrganizationIdInputSchema.extend({
  cursor: z.string().optional(),
  includeSummary: z.boolean().optional(),
});

const ExpiringCreditGroupSchema = z.object({
  expiry_date: z.string(),
  balance_mUsd: z.number(),
});

const OrganizationInvoicesPageInputSchema = OrganizationInvoicesInputSchema.extend({
  cursor: z.string().optional(),
});

function assertOrganizationListingNotDelegated(ctx: {
  utsPersonalScopeOnly?: boolean;
  utsVerifiedScope?: string;
}) {
  if (ctx.utsPersonalScopeOnly || ctx.utsVerifiedScope === KILO_API_MCP_CALL_SCOPE) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Organization listing is not delegated' });
  }
}

async function loadInheritedChildrenByParentId(
  directOrganizations: ReadonlyArray<{ organizationId: string; role: OrganizationRole }>
): Promise<Map<string, InheritedChildOrganization[]>> {
  const directRoles = new Map(directOrganizations.map(org => [org.organizationId, org.role]));
  const eligibleParents = directOrganizations.filter(org =>
    ORGANIZATION_PARENT_ACCESS_ROLES.some(role => role === org.role)
  );
  const eligibleParentIds = eligibleParents.map(org => org.organizationId);
  const inheritedChildren =
    eligibleParentIds.length > 0
      ? await db
          .select({
            organizationId: organizations.id,
            organizationName: organizations.name,
            parentOrganizationId: organizations.parent_organization_id,
          })
          .from(organizations)
          .where(
            and(
              inArray(organizations.parent_organization_id, eligibleParentIds),
              isNull(organizations.deleted_at)
            )
          )
          .orderBy(asc(organizations.name))
      : [];

  const childrenByParentId = new Map<string, InheritedChildOrganization[]>();
  for (const child of inheritedChildren) {
    if (!child.parentOrganizationId) continue;
    const inheritedRole = directRoles.get(child.parentOrganizationId);
    if (!inheritedRole) continue;
    const directChildRole = directRoles.get(child.organizationId);
    const role =
      ORGANIZATION_ROLE_PRIORITY.find(
        candidate => candidate === directChildRole || candidate === inheritedRole
      ) ?? inheritedRole;
    const children = childrenByParentId.get(child.parentOrganizationId) ?? [];
    children.push({
      organizationId: child.organizationId,
      organizationName: child.organizationName,
      role,
    });
    childrenByParentId.set(child.parentOrganizationId, children);
  }
  return childrenByParentId;
}

async function maybeScheduleGitForgeAutoEnroll(
  ctx: { browserSessionFamily?: string | null; webSessionId?: string; headersList?: Headers },
  user: { id: string }
) {
  // The listed organizations arrive before this deferred pass: the page never waits on it, and
  // the cloned headers keep the browser consent alive after the request scope ends.
  const candidate = {
    browserSessionFamily: ctx.browserSessionFamily,
    webSessionId: ctx.webSessionId,
  };
  if (!isGitForgeAutoEnrollCandidate(candidate)) return;
  const headersList = new Headers(ctx.headersList);
  if (!isSameOriginGitForgeAutoEnrollRequest(headersList)) return;
  await runAfterResponse(() =>
    scheduleGitForgeAutoEnroll({ user, headersList, webSessionId: candidate.webSessionId })
  );
}

function daysAgo(days: number): Date {
  const now = new Date();
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

function getDateThreshold(period: string): Date | null {
  switch (period) {
    case 'week':
      return daysAgo(7);
    case 'month':
      return daysAgo(30);
    case 'year':
      return daysAgo(365);
    case 'all':
      return null; // No date filtering for "all"
    default:
      return daysAgo(365); // Default to year
  }
}

function organizationTrialStatusProcedure({
  includeCheckoutTarget,
}: {
  includeCheckoutTarget: boolean;
}) {
  return organizationMemberProcedure.query(async ({ ctx, input }) => {
    const entitlement = await readOrganizationEntitlementClassification(input.organizationId);
    if (!entitlement) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization entitlement not found' });
    }

    const { billingOrganization } = entitlement;
    if (!billingOrganization) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Billing organization unavailable' });
    }
    const isParentManaged = billingOrganization.id !== input.organizationId.toLowerCase();
    let canCheckout = false;
    if (includeCheckoutTarget && ctx.organizationAccess.kind === 'member') {
      if (!isParentManaged) {
        canCheckout = canManageOrganizationBilling(ctx.organizationAccess.role);
      } else if (entitlement.displayStatus !== 'subscribed') {
        try {
          const roles = await getOrganizationsAccessRoles(ctx, [billingOrganization.id]);
          if (canManageOrganizationBilling(roles.get(billingOrganization.id))) {
            await assertOrganizationSso(ctx, billingOrganization.id);
            canCheckout = true;
          }
        } catch (error) {
          if (!(error instanceof TRPCError) || error.code !== 'FORBIDDEN') throw error;
        }
      }
    }

    return buildOrganizationTrialStatus({
      organizationId: input.organizationId,
      billingOrganization,
      classification: entitlement,
      canCheckout,
    });
  });
}

// The shell session carries neither browser SSO provenance nor checkout authority.
export const appShellOrganizationTrialStatus = organizationTrialStatusProcedure({
  includeCheckoutTarget: false,
});

export const organizationsRouter = createTRPCRouter({
  members: organizationsMembersRouter,
  subscription: organizationsSubscriptionRouter,
  settings: organizationsSettingsRouter,
  usageDetails: organizationsUsageDetailsRouter,
  requestLogs: organizationRequestLogsRouter,
  sso: organizationSsoRouter,
  auditLogs: organizationAuditLogRouter,
  admin: organizationAdminRouter,
  modes: organizationModesRouter,
  aiAttribution: organizationAiAttributionRouter,
  reviewAgent: organizationReviewAgentRouter,
  cloudAgentNext: organizationCloudAgentNextRouter,
  awsCompute: organizationAwsComputeRouter,
  securityAgent: organizationSecurityAgentRouter,
  securityAuditLog: organizationSecurityAuditLogRouter,
  autoTopUp: organizationAutoTopUpRouter,
  kiloclaw: organizationKiloclawRouter,
  bitbucket: organizationBitbucketRouter,
  funds: organizationFundsRouter,
  kiloPass: organizationKiloPassRouter,
  billingDetails: organizationBillingDetailsRouter,
  groups: organizationGroupsRouter,
  subOrganizations: organizationSubOrganizationsRouter,
  salesDemo: organizationSalesDemoRouter,
  guardrails: organizationGuardrailsRouter,
  mcpGuardrails: organizationMcpGuardrailsRouter,
  effectivePolicies: organizationEffectivePoliciesRouter,

  list: baseProcedure.meta({ uts: KILO_API_UTS_SCOPES.organizationsRead }).query(async opts => {
    assertOrganizationListingNotDelegated(opts.ctx);
    const { user } = opts.ctx;
    const directOrganizations = await getRequestUserOrganizationsWithSeats(user.id);
    const childrenByParentId = await loadInheritedChildrenByParentId(directOrganizations);

    await maybeScheduleGitForgeAutoEnroll(opts.ctx, user);

    return directOrganizations.map((organization): UserOrganizationWithInheritedChildren => ({
      ...organization,
      inheritedChildren: childrenByParentId.get(organization.organizationId) ?? [],
    }));
  }),

  listSidebar: baseProcedure.meta({ mcpExcluded: true }).query(async opts => {
    assertOrganizationListingNotDelegated(opts.ctx);
    const { user } = opts.ctx;
    const directOrganizations = await getUserOrganizationsForSidebar(user.id);
    const childrenByParentId = await loadInheritedChildrenByParentId(directOrganizations);

    await maybeScheduleGitForgeAutoEnroll(opts.ctx, user);

    return directOrganizations.map((organization): SidebarOrganization => ({
      ...organization,
      inheritedChildren: childrenByParentId.get(organization.organizationId) ?? [],
    }));
  }),

  create: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsCreate })
    .input(OrganizationCreateRequestSchema)
    .mutation(async opts => {
      const { user } = opts.ctx;
      const org = await createOrganization(
        opts.input.name,
        user.id,
        opts.input.autoAddCreator,
        opts.input.company_domain ?? undefined,
        'enterprise'
      );
      await getOrCreateStripeCustomerIdForOrganization(org.id);

      const hog = PostHogClient();
      hog.capture({
        event: 'start_free_trial',
        distinctId: user.google_user_email,
        properties: {
          organizationId: org.id,
          product: 'enterprise',
        },
      });

      await createAuditLog({
        organization_id: org.id,
        action: 'organization.created',
        actor_name: user.google_user_name,
        actor_email: user.google_user_email,
        actor_id: user.id,
        // No `details`: the row's event name already says the organization was
        // created, and every row of this log belongs to this organization, so a
        // detail line here would only restate it.
        message: `Organization ${org.name} created`,
      });

      return { organization: toClientOrganization(org) };
    }),

  getOnboardingChecklist: organizationBillingProcedure
    .input(OrganizationIdInputSchema)
    .output(OrganizationOnboardingChecklistSchema)
    .query(async ({ input }) => {
      const state = await getOrganizationOnboardingState(input.organizationId);
      return buildOrganizationOnboardingChecklist(state);
    }),

  getOnboardingSummary: organizationBillingProcedure
    .input(OrganizationIdInputSchema)
    .output(OrganizationOnboardingSummarySchema)
    .query(async ({ input }) => {
      let organization = await getOrganizationById(input.organizationId);
      if (!organization) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      if (
        organization.next_credit_expiration_at &&
        new Date() >= new Date(organization.next_credit_expiration_at)
      ) {
        const expiryResult = await processOrganizationExpirations(input.organizationId, new Date());
        organization = { ...organization, ...expiryResult };
      }

      return {
        balanceMicrodollars:
          organization.total_microdollars_acquired - organization.microdollars_used,
        recommendationsDigestEnabled: organization.settings.recommendations_digest_enabled === true,
      };
    }),

  getSummary: organizationMemberProcedure
    .meta({ mcpExcluded: true })
    .input(OrganizationIdInputSchema)
    .output(OrganizationSummarySchema)
    .query(async ({ input }) => {
      const [organization] = await db
        .select({
          id: organizations.id,
          name: organizations.name,
          plan: organizations.plan,
          settings: organizations.settings,
        })
        .from(organizations)
        .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deleted_at)))
        .limit(1);

      if (!organization) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      return {
        id: organization.id,
        name: organization.name,
        plan: organization.plan,
        settings: toClientOrganizationSettings(organization.plan, organization.settings),
      };
    }),

  getPaymentSummary: organizationBillingProcedure
    .meta({ mcpExcluded: true })
    .input(OrganizationIdInputSchema)
    .output(OrganizationPaymentSummarySchema)
    .query(async ({ input }) => {
      let [organization] = await db
        .select({
          id: organizations.id,
          name: organizations.name,
          plan: organizations.plan,
          settings: organizations.settings,
          total_microdollars_acquired: organizations.total_microdollars_acquired,
          microdollars_used: organizations.microdollars_used,
          next_credit_expiration_at: organizations.next_credit_expiration_at,
        })
        .from(organizations)
        .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deleted_at)))
        .limit(1);

      if (!organization) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      const now = new Date();
      if (
        organization.next_credit_expiration_at &&
        now >= new Date(organization.next_credit_expiration_at)
      ) {
        const expiryResult = await processOrganizationExpirations(input.organizationId, now);
        // Expiration reconciliation loads the organization by id alone, so re-read a live row
        // before returning it in case the organization was soft-deleted during reconciliation.
        const liveOrganization = await getOrganizationById(input.organizationId);
        if (!liveOrganization) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Organization not found',
          });
        }
        organization = { ...organization, ...expiryResult };
      }

      return {
        name: organization.name,
        settings: toClientOrganizationSettings(organization.plan, organization.settings),
        total_microdollars_acquired: organization.total_microdollars_acquired,
        microdollars_used: organization.microdollars_used,
      };
    }),

  updateCompanyDomain: organizationBillingMutationProcedure
    .input(
      OrganizationIdInputSchema.extend({
        company_domain: CompanyDomainSchema.nullable(),
      })
    )
    .mutation(async ({ input }) => {
      await db
        .update(organizations)
        .set({ company_domain: input.company_domain })
        .where(eq(organizations.id, input.organizationId));
      return successResult();
    }),

  trialStatus: organizationTrialStatusProcedure({ includeCheckoutTarget: true }),

  withMembers: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead })
    .input(OrganizationIdInputSchema)
    .query<OrganizationWithMembersResponse>(async opts => {
      const organizationId = opts.input.organizationId;
      const callerRole = await ensureOrganizationAccess(opts.ctx, organizationId);

      let organization = await getOrganizationById(organizationId);

      if (!organization) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      // Process pending credit expirations before returning stale balance
      if (
        organization.next_credit_expiration_at &&
        new Date() >= new Date(organization.next_credit_expiration_at)
      ) {
        await processOrganizationExpirations(organizationId, new Date());
        const refreshedOrganization = await getOrganizationById(organizationId);
        if (!refreshedOrganization) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
        }
        organization = refreshedOrganization;
      }

      const [members, ssoView, childOrganizations] = await Promise.all([
        getOrganizationMembers(organizationId),
        loadOrganizationSsoView(organizationId),
        db
          .select({ id: organizations.id, name: organizations.name })
          .from(organizations)
          .where(
            and(
              eq(organizations.parent_organization_id, organizationId),
              isNull(organizations.deleted_at)
            )
          )
          .orderBy(organizations.name),
      ]);

      const activeMemberIds = members.flatMap(member =>
        member.status === 'active' ? [member.id] : []
      );
      const childOrganizationIds = childOrganizations.map(child => child.id);
      const childMembershipRows =
        activeMemberIds.length > 0 && childOrganizationIds.length > 0
          ? await db
              .select({
                userId: organization_memberships.kilo_user_id,
                organizationId: organization_memberships.organization_id,
                role: organization_memberships.role,
              })
              .from(organization_memberships)
              .where(
                and(
                  inArray(organization_memberships.kilo_user_id, activeMemberIds),
                  inArray(organization_memberships.organization_id, childOrganizationIds)
                )
              )
          : [];
      const childOrganizationsById = new Map(childOrganizations.map(child => [child.id, child]));
      const childMembershipsByUserId = new Map<
        string,
        Array<{ id: string; name: string; role: (typeof childMembershipRows)[number]['role'] }>
      >();
      for (const row of childMembershipRows) {
        const childOrganization = childOrganizationsById.get(row.organizationId);
        if (!childOrganization) continue;
        const existing = childMembershipsByUserId.get(row.userId) ?? [];
        existing.push({ ...childOrganization, role: row.role });
        childMembershipsByUserId.set(row.userId, existing);
      }

      // The link of an invitation joins its holder with the invited role, so a caller sees only the
      // links they could have created themselves.
      const invitableRoles = invitableOrganizationRoles(callerRole);
      const membersWithChildOrganizations = members.map(member => {
        if (member.status !== 'active') {
          if (invitableRoles.includes(member.role)) return member;
          const { inviteToken: _inviteToken, inviteUrl: _inviteUrl, ...withoutLink } = member;
          const invitedMember: typeof member = withoutLink;
          return invitedMember;
        }
        return {
          ...member,
          childOrganizationMemberships: (childMembershipsByUserId.get(member.id) ?? []).sort(
            (a, b) => a.name.localeCompare(b.name)
          ),
        };
      });

      // Ordinary members and delegated MCP calls get the redacted DTO.
      // Stripped fields:
      // - organization.stripe_customer_id (payment identifier; rendered only in
      //   the admin dashboard, OrganizationInfoCard.tsx).
      // - invited member inviteToken/inviteUrl (the accept-invite secret).
      // - member currentDailyUsageUsd (no member-role consumer).
      //
      // Compatibility: inviteId, dailyUsageLimitUsd, emailStatus, and
      // childOrganizationMemberships are kept for member-facing consumers
      // (OrganizationMembersCard, mobile members screen); remove when those
      // consumers migrate to organizations.members.listPublic.
      const { effectiveSsoPolicy, sso_domains: ssoDomains } = ssoView;
      const publicOrganization = toClientOrganization(organization, ssoDomains);

      if (callerRole === 'member' || opts.ctx.utsVerifiedScope === KILO_API_MCP_CALL_SCOPE) {
        const { stripe_customer_id: _stripeCustomerId, ...memberOrganization } = publicOrganization;
        const memberPayload = membersWithChildOrganizations.map(member => {
          if (member.status === 'active') {
            const { currentDailyUsageUsd: _currentDailyUsageUsd, ...activeMember } = member;
            return activeMember;
          }
          const {
            inviteToken: _inviteToken,
            inviteUrl: _inviteUrl,
            currentDailyUsageUsd: _currentDailyUsageUsd,
            ...invitedMember
          } = member;
          return invitedMember;
        });

        return {
          ...memberOrganization,
          callerRole: 'member',
          members: memberPayload,
          childOrganizations,
          effectiveSsoPolicy,
        } satisfies MemberOrganizationWithMembers;
      }

      return {
        ...publicOrganization,
        callerRole,
        members: membersWithChildOrganizations,
        childOrganizations,
        effectiveSsoPolicy,
      } satisfies OrganizationWithMembers;
    }),

  createChild: organizationAdminMutationProcedure
    .input(OrganizationCreateChildSchema)
    .mutation(async ({ input, ctx }) => {
      const organization = await createChildOrganization(
        input.name,
        input.organizationId,
        ctx.user.id
      );
      return { organization: toClientOrganization(organization) };
    }),

  // Child organizations parented by this organization. Restricted to roles
  // that inherit access to children: owner, admin, and billing manager.
  childOrganizations: organizationBillingProcedure.query(async opts => {
    return await db
      .select({
        id: organizations.id,
        name: organizations.name,
      })
      .from(organizations)
      .where(
        and(
          eq(organizations.parent_organization_id, opts.input.organizationId),
          isNull(organizations.deleted_at)
        )
      )
      .orderBy(asc(organizations.name));
  }),

  update: organizationBillingMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsWrite, utsOrganizationBound: true })
    .input(OrganizationUpdateSchema)
    .mutation(async opts => {
      const anthropicUserProfileId = await db.transaction(async tx => {
        const [current] = await tx
          .select({
            name: organizations.name,
            parentOrganizationId: organizations.parent_organization_id,
            anthropicUserProfileId: organizations.anthropic_user_profile_id,
          })
          .from(organizations)
          .where(eq(organizations.id, opts.input.organizationId));
        const oldName = current?.name;
        await tx
          .update(organizations)
          .set({ name: opts.input.name })
          .where(eq(organizations.id, opts.input.organizationId));
        if (oldName !== undefined && oldName !== opts.input.name) {
          await createAuditLog({
            organization_id: opts.input.organizationId,
            action: 'organization.settings.change',
            actor_email: opts.ctx.user.google_user_email,
            actor_id: opts.ctx.user.id,
            actor_name: opts.ctx.user.google_user_name,
            details: {
              id: 'setting.name',
              previous: oldName,
              next: opts.input.name,
            },
            message: `Renamed organization from "${oldName}" to "${opts.input.name}"`,
            tx,
          });
        }
        // A sub-organization shares its parent's profile, which carries the parent's name.
        return current?.parentOrganizationId ? null : (current?.anthropicUserProfileId ?? null);
      });
      if (anthropicUserProfileId && isClaudeOperatorConfigured()) {
        await runAfterResponse(() =>
          renameAnthropicUserProfile(anthropicUserProfileId, opts.input.name)
        );
      }
      return {
        organization: {
          id: opts.input.organizationId,
          name: opts.input.name,
        },
      };
    }),

  // this is an admin only proceedure until we do https://github.com/Kilo-Org/kilocode-backend/issues/2846
  updatePlan: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'organization.plan.set',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(
      OrganizationIdInputSchema.extend({
        plan: OrganizationPlanSchema,
      })
    )
    .mutation(async opts => {
      addAdminAuditMetadata({ plan: opts.input.plan });
      await db.transaction(async tx => {
        await bumpOrganizationGroupPolicyRevision(tx, opts.input.organizationId, opts.ctx.user.id);
        await tx
          .update(organizations)
          .set({ plan: opts.input.plan })
          .where(eq(organizations.id, opts.input.organizationId));
      });
      invalidateOrganizationEntitlementCache(opts.input.organizationId);
      return {
        organization: {
          id: opts.input.organizationId,
          plan: opts.input.plan,
        },
      };
    }),

  updateSeatsRequired: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'organization.seats_required.set',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(OrganizationSeatsUpdateSchema)
    .mutation(async opts => {
      await requireLiveOrganizationForPlatformAdmin(opts.ctx, opts.input.organizationId, ['owner']);
      addAdminAuditMetadata({ requireSeats: opts.input.seatsRequired });
      await db
        .update(organizations)
        .set({ require_seats: opts.input.seatsRequired })
        .where(eq(organizations.id, opts.input.organizationId));
      invalidateOrganizationEntitlementCache(opts.input.organizationId);
      return {
        organization: {
          id: opts.input.organizationId,
          require_seats: opts.input.seatsRequired,
        },
      };
    }),

  usageStats: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead })
    .output(UsageStatsSchema)
    .query(opts =>
      timedUsageQuery(
        {
          db: readDb,
          route: 'organizations.usageStats',
          queryLabel: 'org_30d_summary',
          scope: 'org',
          period: '30d',
          snapshot: true,
        },
        tx => readOrganizationUsageSummary(tx, opts.input.organizationId)
      )
    ),

  creditTransactions: organizationBillingProcedure.query(async opts => {
    return await getCreditTransactionsForOrganization(opts.input.organizationId);
  }),

  creditTransactionsPage: organizationBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsBillingRead })
    .input(OrganizationTransactionsPageInputSchema)
    .query(async opts => {
      return await getCreditTransactionsForOrganizationPage(
        opts.input.organizationId,
        opts.input.cursor,
        { includeSummary: opts.input.includeSummary }
      );
    }),

  getCreditBlocks: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsBillingRead })
    .query(async opts => {
      const now = new Date();
      const organizationId = opts.input.organizationId;

      const org = await getOrganizationById(organizationId);
      if (!org) throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });

      const transactions = await db.query.credit_transactions.findMany({
        columns: {
          id: true,
          amount_microdollars: true,
          expiration_baseline_microdollars_used: true,
          consumed_microdollars: true,
          retired_microdollars: true,
          paid_credit_policy: true,
          credit_source: true,
          source_transaction_id: true,
          expiry_date: true,
          description: true,
          is_free: true,
          credit_category: true,
          original_transaction_id: true,
          created_at: true,
        } satisfies Record<keyof CreditTransactionForBlocks, true>,
        // One consumption row is written per billed request, and none of them holds a credit lot.
        where: and(
          eq(credit_transactions.organization_id, organizationId),
          excludeOrganizationConsumptionTransactionsSql(credit_transactions.credit_category)
        ),
      });

      const blocks = await getCreditBlocks(
        transactions,
        now,
        {
          id: org.id,
          microdollars_used: org.microdollars_used,
          total_microdollars_acquired: org.total_microdollars_acquired,
        },
        ORGANIZATION_CREDIT_ACTOR
      );
      // Every member sees the balance; the ledger itself is a billing surface.
      const readsLedger = canManageOrganizationBilling(
        organizationAccessRole(opts.ctx, opts.ctx.organizationAccess)
      );
      return {
        ...blocks,
        deductions: readsLedger ? blocks.deductions.slice(0, MAX_CREDIT_BLOCK_DEDUCTIONS) : [],
      };
    }),

  getExpiringCredits: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsBillingRead })
    .output(z.object({ expiringCreditGroups: z.array(ExpiringCreditGroupSchema) }))
    .query(async opts => {
      const now = new Date();
      const organizationId = opts.input.organizationId;

      const org = await getOrganizationById(organizationId);
      if (!org) throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });

      const transactions = await loadOpenExpiringCreditTransactions({
        type: 'organization',
        id: org.id,
      });

      return {
        expiringCreditGroups: computeExpiringCreditGroups(
          transactions,
          {
            id: org.id,
            microdollars_used: org.microdollars_used,
            total_microdollars_acquired: org.total_microdollars_acquired,
          },
          now
        ),
      };
    }),

  seats: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead })
    .query(async opts => {
      const res = await getOrganizationSeatUsage(opts.input.organizationId);
      return {
        totalSeats: res.total,
        usedSeats: res.used,
      };
    }),

  // this is an admin only route used to show seat purchases in a debug UI for KILO admins
  seatPurchases: adminProcedure.input(OrganizationIdInputSchema).query(async opts => {
    await requireLiveOrganizationForPlatformAdmin(opts.ctx, opts.input.organizationId, ['owner']);
    const seatPurchases = await db
      .select()
      .from(organization_seats_purchases)
      .where(eq(organization_seats_purchases.organization_id, opts.input.organizationId))
      .orderBy(desc(organization_seats_purchases.created_at));
    return { seatPurchases };
  }),

  invoices: organizationBillingProcedure
    .input(OrganizationInvoicesInputSchema)
    .query(async opts => {
      const organization = await getOrganizationById(opts.input.organizationId);
      if (!organization) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      const dateThreshold = getDateThreshold(opts.input.period);

      let stripeId = organization.stripe_customer_id;
      if (!stripeId) {
        stripeId = await getOrCreateStripeCustomerIdForOrganization(opts.input.organizationId);
      }

      const invoices = await getStripeInvoices(stripeId, dateThreshold);
      return invoices;
    }),

  invoicesPage: organizationBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsBillingRead })
    .input(OrganizationInvoicesPageInputSchema)
    .query(async opts => {
      const organization = await getOrganizationById(opts.input.organizationId);
      if (!organization) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Organization not found',
        });
      }

      const dateThreshold = getDateThreshold(opts.input.period);

      let stripeId = organization.stripe_customer_id;
      if (!stripeId) {
        stripeId = await getOrCreateStripeCustomerIdForOrganization(opts.input.organizationId);
      }

      return await getStripeInvoicesPage(stripeId, dateThreshold, opts.input.cursor);
    }),

  serviceAccounts: organizationServiceAccountsRouter,
});
