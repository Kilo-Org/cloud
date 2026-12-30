import type {
  User,
  Organization,
  OrganizationInvitation,
  OrganizationSeatsPurchase,
} from '@kilocode/db/schema';
import {
  advanceOrganizationAuthorityVersion,
  enqueueMembershipRemoved,
  membershipRemovedEvent,
  userAuthorityActor,
  webAuthorityEnabled,
  withWebAuthorityWriter,
  type MembershipRemoval,
  type UserAuthorityEvent,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  requiresWebAuthorityHold,
  runHeldWebAuthorityMutation,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import {
  ORGANIZATION_PARENT_ACCESS_ROLES,
  ORGANIZATION_ROLE_PRIORITY,
  canManageOrganization,
  canManageOrganizationBilling,
  invitableOrganizationRoles,
} from '@kilocode/app-shared/organizations';
import { findEffectiveOrganizationMemberRole } from '@kilocode/worker-utils/organization-membership';
import {
  type OrganizationRole,
  type SidebarOrganization,
  type UserOrganizationWithSeats,
  type OrganizationMember,
  type PublicOrganizationMember,
  type AcceptInviteResult,
  type OrganizationSettings,
  OrganizationSettingsSchema,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  agent_briefing_context_preferences,
  ai_gateway_config,
  cloud_agent_environments,
  github_review_repository_assignments,
  cli_sessions_v2,
  kiloclaw_instances,
  kilocode_users,
  organization_default_policy_links,
  organization_group_memberships,
  organization_group_policy_links,
  organization_invitations,
  organization_membership_removals,
  organization_memberships,
  organization_named_policies,
  organization_sso_domains,
  organization_user_limits,
  organization_user_usage,
  organizations,
  provider_oauth_attempts,
  shared_cloud_agent_sessions,
  external_side_effect_outbox,
} from '@kilocode/db/schema';
import type { DrizzleConnection, DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { auto_deleted_at, db, sql } from '@kilocode/web-shared/lib/drizzle';
import { and, asc, eq, inArray, isNull, gt, or } from 'drizzle-orm';
import { TRIAL_DURATION_DAYS } from '@kilocode/web-shared/lib/constants';
import { randomUUID, createHash } from 'crypto';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
  normalizeEmail,
} from '@kilocode/web-shared/lib/email-address';
import { AUTHORITY_HOLD_CHUNK_SIZE, isGmailEmailDomain } from '@kilocode/uts-contracts';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import {
  assertHumanEmailEligibleForOrganizationSso,
  normalizedDomainFromEmail,
  OrganizationSsoDomainMismatchError,
  resolveEffectiveOrganizationSsoPolicy,
} from './organization-sso-policy';
import { invalidateOrganizationSsoPolicyCache } from './organization-sso-policy-cache';
import { invalidateOpenAiChatGptConnectorCache } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';
import { isSeatConsumingRoleSql } from './seat-roles';
import { defaultOrganizationOrderBy, isSalesDemoSettings } from './sales-demo-settings';
import { loadEffectiveMembershipRows } from './effective-membership';
import { lockSsoDomainAuthorities } from './sso-domain-authority-lock';
import {
  classifyOrganizationEntitlement,
  getOrganizationTrialEndDate,
  isRunningTrialStage,
} from './trial-utils';
import { logExceptInTest, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import {
  enqueueKFactoryOrganizationErasure,
  revokeInviteEmail,
} from '@kilocode/db/external-side-effect-outbox';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { captureOrganizationMemberJoined } from '@kilocode/web-shared/lib/organizations/organization-member-analytics';
import { failureResult, successResult } from '@kilocode/web-shared/lib/maybe-result';
import {
  bumpOrganizationGroupPolicyRevision,
  lockOrganizationGroupPolicy,
} from '@kilocode/web-shared/lib/organizations/organization-groups';
import { teardownOrganizationServiceAccounts } from './service-account-teardown';
import { enforceOrganizationCreationLimit } from '@kilocode/web-shared/lib/organizations/organization-creation-limit';
import {
  billingOrganization,
  billingOrganizationEntitlementFields,
  billingOrganizationJoin,
  latestBillingOrganizationSeatPurchaseStatus,
} from '@kilocode/db/organization-entitlement';
import { invalidateOrganizationEntitlementCache } from './organization-entitlement-cache';
import { invalidateProfileRedirectPathCache } from './profile-redirect-path-cache';
import type {
  OrganizationEntitlementOrganization,
  OrganizationEntitlementSettings,
} from '@kilocode/organization-entitlement';

/**
 * Base settings persisted for every newly created organization. Each call
 * returns a fresh object so callers can spread and override without sharing
 * mutable state across creation paths.
 */
export function defaultOrganizationSettings(): OrganizationSettings {
  return {
    enable_usage_limits: false,
    code_indexing_enabled: true,
  };
}

/** An invitation is live while it is unaccepted and unexpired. */
function liveInvitationCondition(organizationId: string) {
  return and(
    eq(organization_invitations.organization_id, organizationId),
    isNull(organization_invitations.accepted_at),
    gt(organization_invitations.expires_at, sql`NOW()`)
  );
}

/** The digest stored for an accept-invite token: SHA-256 hex, never the raw secret. */
export function hashOrganizationInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Matches an accept-invite token by its stored digest, and by the raw column for
 * invitations written before the digest cutover. Those rows expire within seven
 * days, so the raw arm goes away with them.
 */
function invitationTokenMatches(inviteToken: string) {
  return or(
    eq(organization_invitations.token_hash, hashOrganizationInviteToken(inviteToken)),
    eq(organization_invitations.token, inviteToken)
  );
}

/** A user's membership in an organization that is not soft-deleted. */
function userMembershipInLiveOrganization(userId: User['id']) {
  return and(eq(organization_memberships.kilo_user_id, userId), isNull(organizations.deleted_at));
}

export async function getOrganizationById(
  id: Organization['id'],
  txn?: DrizzleTransaction
): Promise<Organization | null> {
  return (
    (await (txn || db).query.organizations.findFirst({
      where: and(eq(organizations.id, id), isNull(organizations.deleted_at)),
    })) || null
  );
}

export async function findOrganizationByStripeCustomerId(
  stripeCustomerId: string,
  txn?: DrizzleTransaction
): Promise<Organization | null> {
  return (
    (await (txn || db).query.organizations.findFirst({
      where: and(
        eq(organizations.stripe_customer_id, stripeCustomerId),
        isNull(organizations.deleted_at)
      ),
    })) || null
  );
}

/**
 * Whether the user belongs to any live organization whose billing organization
 * (itself, or its live parent) is on the enterprise plan.
 */
export async function userHasEnterpriseOrganization(
  userId: User['id'],
  fromDb: DrizzleConnection = db
): Promise<boolean> {
  const [row] = await fromDb
    .select({ id: organizations.id })
    .from(organizations)
    .innerJoin(
      organization_memberships,
      eq(organization_memberships.organization_id, organizations.id)
    )
    .leftJoin(billingOrganization, billingOrganizationJoin())
    .where(
      and(userMembershipInLiveOrganization(userId), eq(billingOrganization.plan, 'enterprise'))
    )
    .limit(1);
  return row != null;
}

/**
 * Lean organization query for the authenticated app shell: reads only the
 * identity and membership fields the sidebar renders, in canonical default
 * order, without billing joins, seat-purchase subqueries, or member/invitation
 * seat counts.
 */
export async function getUserOrganizationsForSidebar(
  userId: User['id']
): Promise<Array<Pick<SidebarOrganization, 'organizationId' | 'organizationName' | 'role'>>> {
  return db
    .select({
      organizationId: organizations.id,
      organizationName: organizations.name,
      role: organization_memberships.role,
    })
    .from(organizations)
    .innerJoin(
      organization_memberships,
      eq(organization_memberships.organization_id, organizations.id)
    )
    .where(userMembershipInLiveOrganization(userId))
    .orderBy(...defaultOrganizationOrderBy());
}

export async function getUserOrganizationsWithSeats(
  userId: User['id']
): Promise<UserOrganizationWithSeats[]> {
  const results = await db
    .select({
      organizationId: organizations.id,
      organizationName: organizations.name,
      parentOrganizationId: organizations.parent_organization_id,
      role: organization_memberships.role,
      totalMicrodollarsAcquired: organizations.total_microdollars_acquired,
      microdollarsUsed: organizations.microdollars_used,
      createdAt: organizations.created_at,
      billingEntitlement: {
        ...billingOrganizationEntitlementFields(),
        plan: billingOrganization.plan,
      },
      latestSeatPurchaseStatus: latestBillingOrganizationSeatPurchaseStatus(),
      seatCountTotal: organizations.seat_count,
      total_member_count: sql<number>`(
        SELECT COUNT(*)::int FROM (
          SELECT 1 FROM ${organization_memberships} om
          INNER JOIN ${kilocode_users} ku ON ku.id = om.kilo_user_id
          WHERE om.organization_id = ${organizations.id}
            AND ${isSeatConsumingRoleSql(sql`om.role`)}
            AND ku.is_bot = false
          UNION ALL
          SELECT 1 FROM ${organization_invitations} oi
          WHERE oi.organization_id = ${organizations.id}
            AND oi.accepted_at IS NULL
            AND oi.expires_at > NOW()
            AND ${isSeatConsumingRoleSql(sql`oi.role`)}
        ) combined_count
      )`,
      isSalesDemo: isSalesDemoSettings(sql`${organizations.settings}`),
    })
    .from(organizations)
    .innerJoin(
      organization_memberships,
      eq(organization_memberships.organization_id, organizations.id)
    )
    .leftJoin(billingOrganization, billingOrganizationJoin())
    .where(userMembershipInLiveOrganization(userId))
    .orderBy(...defaultOrganizationOrderBy());

  const now = new Date();
  return results.map(result => {
    // One classification feeds both the gate verdict and the trial readout, so
    // the two can never disagree about which state the organization is in.
    const billingEntitlement = result.billingEntitlement;
    const entitlement = billingEntitlement
      ? classifyOrganizationEntitlement({
          organization: billingEntitlement,
          latestSeatPurchaseStatus: result.latestSeatPurchaseStatus,
          now,
        })
      : null;
    // A bypass (`displayStatus === 'subscribed'`) means the trial is not what
    // governs the organization, and the expired stages are the trial's past, so
    // only the four running stages are published. The guard reads the published
    // value itself — `trialStatus` stays a running stage through a bypass, so
    // the bypass check names `bypassReason` alongside it, and the narrowed type
    // is the set the wire actually carries. The date rides along with them: a
    // client renders "trial ends on <date>" from the payload instead of
    // re-deriving `free_trial_end_at ?? created_at + 14d` on the device.
    const trialStatus =
      entitlement &&
      entitlement.bypassReason == null &&
      isRunningTrialStage(entitlement.trialStatus)
        ? entitlement.trialStatus
        : null;
    return {
      organizationName: result.organizationName,
      organizationId: result.organizationId,
      parentOrganizationId: result.parentOrganizationId,
      role: result.role,
      memberCount: result.total_member_count,
      balance: result.totalMicrodollarsAcquired - result.microdollarsUsed,
      requireSeats: billingEntitlement?.require_seats ?? true,
      plan: billingEntitlement?.plan ?? 'teams',
      created_at: result.createdAt,
      isSalesDemo: result.isSalesDemo,
      isTrialExpiredForEnforcement: entitlement?.isTrialExpiredForEnforcement ?? true,
      trialStatus,
      trialEndsAt:
        trialStatus && billingEntitlement
          ? getOrganizationTrialEndDate(
              billingEntitlement.free_trial_end_at,
              billingEntitlement.created_at
            ).toISOString()
          : null,
      seatCount: {
        used: result.total_member_count,
        total: result.seatCountTotal,
      },
    };
  });
}

export type NotificationOrganization = {
  organizationId: Organization['id'];
  role: OrganizationRole;
  balance: number;
  plan: Organization['plan'];
};

export async function getUserOrganizationsForNotifications(
  userId: User['id']
): Promise<NotificationOrganization[]> {
  const results = await db
    .select({
      organizationId: organizations.id,
      role: organization_memberships.role,
      totalMicrodollarsAcquired: organizations.total_microdollars_acquired,
      microdollarsUsed: organizations.microdollars_used,
      plan: billingOrganization.plan,
    })
    .from(organizations)
    .innerJoin(
      organization_memberships,
      eq(organization_memberships.organization_id, organizations.id)
    )
    .leftJoin(billingOrganization, billingOrganizationJoin())
    .where(userMembershipInLiveOrganization(userId));

  return results.map(result => ({
    organizationId: result.organizationId,
    role: result.role,
    balance: result.totalMicrodollarsAcquired - result.microdollarsUsed,
    plan: result.plan ?? ('teams' as const),
  }));
}

/**
 * Lightweight query returning just `{orgId, role}` for each org the user
 * belongs to (excluding soft-deleted orgs). Used to bake org memberships
 * into short-lived JWTs so downstream workers can check membership without
 * a DB round-trip.
 */
export async function getUserOrgMemberships(
  userId: User['id']
): Promise<Array<{ orgId: string; role: OrganizationRole }>> {
  const rows = await db
    .select({
      orgId: organization_memberships.organization_id,
      role: organization_memberships.role,
    })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .where(userMembershipInLiveOrganization(userId));
  return rows;
}

export async function userHasOrganizations(userId: User['id']): Promise<boolean> {
  const result = await db
    .select({ id: organization_memberships.id })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .where(userMembershipInLiveOrganization(userId))
    .limit(1);
  return result.length > 0;
}

export async function getSingleUserOrganization(userId: User['id']): Promise<Organization | null> {
  const result = await db
    .select({ organization: organizations })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .where(userMembershipInLiveOrganization(userId))
    .limit(2);
  return result.length === 1 ? result[0].organization : null;
}

export type ProfileOrganization = {
  id: string;
  name: string;
  role: OrganizationRole;
};

/** One row of the profile query: the org, the caller's membership, and its current seat status. */
type ProfileOrganizationRow = {
  organization: Pick<Organization, 'id' | 'name' | 'parent_organization_id' | 'plan'>;
  membership: Pick<typeof organization_memberships.$inferSelect, 'role'>;
  billingEntitlement: OrganizationEntitlementOrganization | null;
  latestSeatPurchaseStatus: OrganizationSeatsPurchase['subscription_status'] | null;
};

export type GetProfileOrganizationsOptions = {
  // When true, omit organizations whose free trial has hard-expired without an
  // active entitlement (the "Access Blocked" state). These orgs are locked to
  // read-only, so they should not be offered as selectable profile orgs.
  excludeAccessBlocked?: boolean;
};

function hideParentsWithChildMemberships<T>(
  rows: T[],
  organization: (row: T) => Pick<Organization, 'id' | 'parent_organization_id'>
): T[] {
  const parentOrganizationIdsWithMembershipInAChild = new Set(
    rows.flatMap(row => {
      const parentId = organization(row).parent_organization_id;
      return parentId ? [parentId] : [];
    })
  );
  return rows.filter(row => !parentOrganizationIdsWithMembershipInAChild.has(organization(row).id));
}

export async function getProfileOrganizations(
  userId: User['id'],
  options: GetProfileOrganizationsOptions = {}
): Promise<ProfileOrganization[]> {
  if (options.excludeAccessBlocked) {
    const rows = await readProfileOrganizationRows(userId, options);
    return profileOrganizationsFromRows(rows, options);
  }

  // The default path returns only id, name, and role, so it neither needs the
  // billing self-join nor the wide organizations/membership JSONB columns.
  const rows = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      parent_organization_id: organizations.parent_organization_id,
      role: organization_memberships.role,
    })
    .from(organizations)
    .innerJoin(
      organization_memberships,
      eq(organization_memberships.organization_id, organizations.id)
    )
    .where(userMembershipInLiveOrganization(userId))
    .orderBy(...defaultOrganizationOrderBy());

  return hideParentsWithChildMemberships(rows, row => row).map(row => ({
    id: row.id,
    name: row.name,
    role: row.role,
  }));
}

function profileOrganizationSelection({
  excludeAccessBlocked = false,
}: GetProfileOrganizationsOptions) {
  // Only add the subquery when the caller opts in to hiding "Access Blocked"
  // orgs, so getProfileOrganizations stays a single query for callers that do
  // not need it.
  const latestSeatPurchaseStatus = excludeAccessBlocked
    ? latestBillingOrganizationSeatPurchaseStatus()
    : sql<OrganizationSeatsPurchase['subscription_status'] | null>`NULL`;
  const billingEntitlementSettings = sql<OrganizationEntitlementSettings>`CASE
    WHEN ${billingOrganization.id} IS NULL THEN NULL
    ELSE jsonb_strip_nulls(jsonb_build_object(
      'oss_sponsorship_tier', ${billingOrganization.settings}->'oss_sponsorship_tier',
      'suppress_trial_messaging', ${billingOrganization.settings}->'suppress_trial_messaging'
    ))
  END`;

  return {
    organization: {
      id: organizations.id,
      name: organizations.name,
      parent_organization_id: organizations.parent_organization_id,
      plan: organizations.plan,
    },
    membership: {
      role: organization_memberships.role,
    },
    billingEntitlement: {
      created_at: billingOrganization.created_at,
      free_trial_end_at: billingOrganization.free_trial_end_at,
      require_seats: billingOrganization.require_seats,
      settings: billingEntitlementSettings,
    },
    latestSeatPurchaseStatus,
  };
}

export async function readProfileOrganizationRows(
  userId: User['id'],
  options: GetProfileOrganizationsOptions,
  fromDb: DrizzleConnection = db
): Promise<ProfileOrganizationRow[]> {
  return await fromDb
    .select(profileOrganizationSelection(options))
    .from(organizations)
    .innerJoin(
      organization_memberships,
      eq(organization_memberships.organization_id, organizations.id)
    )
    .leftJoin(billingOrganization, billingOrganizationJoin())
    .where(userMembershipInLiveOrganization(userId))
    .orderBy(...defaultOrganizationOrderBy());
}

export type ClientProfileAttachedPolicy = Pick<
  typeof organization_named_policies.$inferSelect,
  'kind' | 'schema_version' | 'document' | 'restrict_to_organization'
> & { policy_id: string };

export type ClientProfilePermissionPolicyState = 'managed' | 'unmanaged' | 'invalid';

export type ClientProfileOrganizationRow = ProfileOrganizationRow & {
  permissionPolicyState: ClientProfilePermissionPolicyState;
  attachedClientConfigurationPolicies: ClientProfileAttachedPolicy[];
};

/**
 * The opted-in client profile in one primary statement: PostgreSQL gives the
 * statement a single MVCC snapshot, so enrollment and organization locks are
 * resolved from the same point in time as the membership rows without a
 * transaction or follow-up reads. Correlated subqueries keep exactly one row
 * per direct live membership (no join fan-out), and the enterprise gate means
 * non-enterprise rows never touch the gateway config or policy tables.
 */
export async function readClientProfileOrganizationRows(
  userId: User['id'],
  options: GetProfileOrganizationsOptions,
  fromDb: DrizzleConnection = db
): Promise<ClientProfileOrganizationRow[]> {
  const permissionPolicyState = sql<ClientProfilePermissionPolicyState>`CASE
    WHEN ${organizations.plan} = 'enterprise' THEN COALESCE((
      SELECT CASE
        WHEN jsonb_typeof(config) <> 'object' THEN 'invalid'
        WHEN NOT (config ? 'organization_features') THEN 'unmanaged'
        WHEN jsonb_typeof(config -> 'organization_features') <> 'object' THEN 'invalid'
        WHEN NOT (config -> 'organization_features' ? 'org_permission_policy') THEN 'unmanaged'
        WHEN jsonb_typeof(config -> 'organization_features' -> 'org_permission_policy') <> 'array'
          THEN 'invalid'
        WHEN EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            config -> 'organization_features' -> 'org_permission_policy'
          ) AS entries(entry)
          WHERE jsonb_typeof(entry) <> 'string'
        ) THEN 'invalid'
        WHEN EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            config -> 'organization_features' -> 'org_permission_policy'
          ) AS entries(entry)
          WHERE lower(entry #>> '{}') = lower(${organizations.id}::text)
        ) THEN 'managed'
        ELSE 'unmanaged'
      END
      FROM ${ai_gateway_config}
      WHERE ${ai_gateway_config.id} = 1
    ), 'unmanaged')
    ELSE 'unmanaged'
  END`;
  const attachedClientConfigurationPolicies = sql<ClientProfileAttachedPolicy[]>`CASE
    WHEN ${organizations.plan} = 'enterprise' THEN COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'kind', attached.kind,
          'schema_version', attached.schema_version,
          'document', attached.document,
          'restrict_to_organization', attached.restrict_to_organization,
          'policy_id', attached.policy_id
        )
        ORDER BY attached.policy_id
      )
      FROM (
        SELECT DISTINCT ON (policies.organization_id, policies.kind, policies.id)
          policies.kind AS kind,
          policies.schema_version AS schema_version,
          policies.document AS document,
          policies.restrict_to_organization AS restrict_to_organization,
          policies.id AS policy_id
        FROM (
          SELECT
            ${organization_default_policy_links.organization_id} AS organization_id,
            ${organization_default_policy_links.kind} AS kind,
            ${organization_default_policy_links.policy_id} AS policy_id
          FROM ${organization_default_policy_links}
          WHERE ${organization_default_policy_links.organization_id} = ${organizations.id}
            AND ${organization_default_policy_links.kind} = 'client_configuration'
          UNION
          SELECT
            ${organization_group_policy_links.organization_id} AS organization_id,
            ${organization_group_policy_links.kind} AS kind,
            ${organization_group_policy_links.policy_id} AS policy_id
          FROM ${organization_group_memberships}
          INNER JOIN ${organization_group_policy_links}
            ON ${organization_group_policy_links.organization_id} = ${organization_group_memberships.organization_id}
            AND ${organization_group_policy_links.group_id} = ${organization_group_memberships.group_id}
          WHERE ${organization_group_memberships.kilo_user_id} = ${userId}
            AND ${organization_group_memberships.organization_id} = ${organizations.id}
            AND ${organization_group_policy_links.kind} = 'client_configuration'
        ) AS links
        INNER JOIN ${organization_named_policies} AS policies
          ON policies.organization_id = links.organization_id
          AND policies.kind = links.kind
          AND policies.id = links.policy_id
          AND policies.restrict_to_organization = true
        ORDER BY policies.organization_id, policies.kind, policies.id
      ) AS attached
    ), '[]'::jsonb)
    ELSE '[]'::jsonb
  END`;

  return await fromDb
    .select({
      ...profileOrganizationSelection(options),
      permissionPolicyState,
      attachedClientConfigurationPolicies,
    })
    .from(organizations)
    .innerJoin(
      organization_memberships,
      eq(organization_memberships.organization_id, organizations.id)
    )
    .leftJoin(billingOrganization, billingOrganizationJoin())
    .where(userMembershipInLiveOrganization(userId))
    .orderBy(...defaultOrganizationOrderBy());
}

export function isProfileOrganizationAccessBlocked(
  row: ProfileOrganizationRow,
  now: Date
): boolean {
  if (!row.billingEntitlement) return true;
  return classifyOrganizationEntitlement({
    organization: row.billingEntitlement,
    latestSeatPurchaseStatus: row.latestSeatPurchaseStatus,
    now,
  }).isTrialExpiredForEnforcement;
}

export function profileOrganizationsFromRows(
  results: ProfileOrganizationRow[],
  { excludeAccessBlocked = false }: GetProfileOrganizationsOptions,
  now = new Date()
): ProfileOrganization[] {
  return hideParentsWithChildMemberships(results, result => result.organization)
    .filter(result => !excludeAccessBlocked || !isProfileOrganizationAccessBlocked(result, now))
    .map(result => ({
      id: result.organization.id,
      name: result.organization.name,
      role: result.membership.role,
    }));
}

export async function createOrganization(
  name: string,
  userId?: User['id'] | null,
  addUserAsOwner: boolean = true,
  company_domain?: string,
  plan?: 'teams' | 'enterprise'
): Promise<Organization> {
  const create = async (tx: DrizzleTransaction, reservedId?: string) => {
    if (userId) {
      await enforceOrganizationCreationLimit(tx, userId);
    }
    const now = new Date();
    const trialEndDate = new Date(now.getTime() + TRIAL_DURATION_DAYS * 24 * 60 * 60 * 1000);

    const [org] = await tx
      .insert(organizations)
      .values({
        ...(reservedId ? { id: reservedId } : {}),
        name,
        require_seats: true,
        created_by_kilo_user_id: userId,
        free_trial_end_at: trialEndDate.toISOString(),
        settings: {
          ...defaultOrganizationSettings(),
          ...(plan === 'enterprise' ? { recommendations_digest_enabled: true } : {}),
        },
        ...(company_domain ? { company_domain } : {}),
        ...(plan ? { plan } : {}),
      })
      .returning();

    if (!userId || !addUserAsOwner) {
      return org;
    }
    await tx.insert(organization_memberships).values({
      organization_id: org.id,
      kilo_user_id: userId,
      role: 'owner',
    });
    return org;
  };

  if (!userId || !addUserAsOwner) return db.transaction(create);
  const organization = await withWebAuthorityWriter(create);
  invalidateProfileRedirectPathCache(userId);
  return organization;
}

/**
 * When a user joins an organization through SSO or an invitation we should not
 * ask them how they heard about Kilo. Mark the customer-source survey as
 * dismissed by setting `customer_source` to an empty string, but only when they
 * have not already answered or dismissed it (`customer_source IS NULL`) so an
 * existing answer is never overwritten.
 */
export async function skipCustomerSourceSurveyForOrgJoin(
  userId: User['id'],
  txn?: DrizzleTransaction
): Promise<void> {
  await (txn || db)
    .update(kilocode_users)
    .set({ customer_source: '' })
    .where(and(eq(kilocode_users.id, userId), isNull(kilocode_users.customer_source)));
}

/**
 * Insert an organization membership and, when the row is new, advance the
 * organization's group-policy revision. The SSO/join path and the
 * invitation-acceptance path both use this, so neither can commit the membership
 * without the revision change. A caller that requires a new row reads the
 * membership first and rejects the conflict.
 */
async function insertOrganizationMembership(
  tx: DrizzleTransaction,
  membership: {
    organizationId: Organization['id'];
    userId: User['id'];
    role: OrganizationRole;
    invitedBy?: string | null;
  },
  options?: { skipGroupPolicyRevision?: boolean }
): Promise<boolean> {
  const [targetUser] = await tx
    .select({
      isBot: kilocode_users.is_bot,
      googleEmail: kilocode_users.google_user_email,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, membership.userId))
    .limit(1);
  if (targetUser && !targetUser.isBot) {
    // Lock the organization (and its live parent, if any) FOR KEY SHARE in ascending id
    // order, re-checking parent_organization_id after acquiring the lock so a concurrent
    // setParent cannot slip a new parent in unlocked.
    const [initialOrg] = await tx
      .select({ parentOrganizationId: organizations.parent_organization_id })
      .from(organizations)
      .where(eq(organizations.id, membership.organizationId))
      .limit(1);
    let lockedIds = initialOrg?.parentOrganizationId
      ? [membership.organizationId, initialOrg.parentOrganizationId].sort()
      : [membership.organizationId];
    for (let attempt = 0; attempt < 2; attempt++) {
      const locked = await tx
        .select({
          id: organizations.id,
          parentOrganizationId: organizations.parent_organization_id,
        })
        .from(organizations)
        .where(inArray(organizations.id, lockedIds))
        .orderBy(asc(organizations.id))
        .for('key share');
      const currentParentId =
        locked.find(row => row.id === membership.organizationId)?.parentOrganizationId ?? null;
      if (!currentParentId || lockedIds.includes(currentParentId)) break;
      lockedIds = [membership.organizationId, currentParentId].sort();
    }
    await assertHumanEmailEligibleForOrganizationSso(tx, {
      organizationId: membership.organizationId,
      email: targetUser.googleEmail,
      isBot: false,
    });
  }

  const result = await tx
    .insert(organization_memberships)
    .values({
      organization_id: membership.organizationId,
      kilo_user_id: membership.userId,
      role: membership.role,
      invited_by: membership.invitedBy ?? null,
    })
    .onConflictDoNothing();

  const added = (result.rowCount ?? 0) > 0;
  // Only a real membership change affects group-policy evaluation. Bumping the
  // revision (and taking the org-wide policy advisory lock) on a no-op insert
  // would serialize every SSO re-login on one row. Skip both when nothing was
  // inserted.
  if (added && !options?.skipGroupPolicyRevision)
    await bumpOrganizationGroupPolicyRevision(tx, membership.organizationId, membership.userId);
  return added;
}

export async function addUserToOrganization(
  organizationId: Organization['id'],
  userId: User['id'],
  role: OrganizationRole,
  txn?: DrizzleTransaction,
  options?: { skipGroupPolicyRevision?: boolean }
): Promise<boolean> {
  if (txn) return insertOrganizationMembership(txn, { organizationId, userId, role }, options);
  const added = await withWebAuthorityWriter(tx =>
    insertOrganizationMembership(tx, { organizationId, userId, role }, options)
  );
  if (added) {
    invalidateProfileRedirectPathCache(userId);
  }
  return added;
}

export async function clearOrganizationMembershipRemoval(
  tx: DrizzleTransaction,
  organizationId: Organization['id'],
  userId: User['id']
): Promise<void> {
  await tx
    .delete(organization_membership_removals)
    .where(
      and(
        eq(organization_membership_removals.organization_id, organizationId),
        eq(organization_membership_removals.kilo_user_id, userId)
      )
    );
}

export async function clearOrganizationMembershipRemovals(
  tx: DrizzleTransaction,
  organizationIds: readonly Organization['id'][],
  userId: User['id']
): Promise<void> {
  if (organizationIds.length === 0) return;
  await tx
    .delete(organization_membership_removals)
    .where(
      and(
        eq(organization_membership_removals.kilo_user_id, userId),
        inArray(organization_membership_removals.organization_id, [...organizationIds])
      )
    );
}

/**
 * Whether `user` holds a live, unexpired, unaccepted WorkOS-required invitation to `organizationId`
 * that is strictly newer than any removal tombstone for that organization. Allows WorkOS sign-in to
 * complete so the browser can reach `/users/accept-invite/[token]` and accept the restoration
 * invitation, without granting membership or clearing the tombstone early.
 */
export async function hasPendingWorkosRestorationInvite(
  organizationId: Organization['id'],
  user: { id: User['id']; email: string; normalizedEmail: string | null },
  tx?: DrizzleTransaction
): Promise<boolean> {
  const ssoPolicy = await resolveEffectiveOrganizationSsoPolicy(organizationId, tx);
  if (ssoPolicy.status !== 'required' || ssoPolicy.sourceOrganizationId !== organizationId) {
    return false;
  }
  const userDomain = getLowerDomainFromEmail(user.email);
  const normalizedUserDomain = normalizedDomainFromEmail(user.email);
  if (
    userDomain === null ||
    normalizedUserDomain === null ||
    !ssoPolicy.domains.includes(normalizedUserDomain)
  ) {
    return false;
  }

  const executor = tx ?? db;
  const [removal] = await executor
    .select({ removedAt: organization_membership_removals.removed_at })
    .from(organization_membership_removals)
    .where(
      and(
        eq(organization_membership_removals.organization_id, organizationId),
        eq(organization_membership_removals.kilo_user_id, user.id)
      )
    )
    .limit(1);

  const targetNormalized = [
    ...new Set([
      normalizeEmail(user.email),
      ...(user.normalizedEmail ? [user.normalizedEmail] : []),
    ]),
  ];
  const isGmail = isGmailEmailDomain(userDomain);
  const query = executor
    .select({ email: organization_invitations.email })
    .from(organization_invitations)
    .where(
      and(
        eq(organization_invitations.organization_id, organizationId),
        eq(organization_invitations.authentication_requirement, 'workos'),
        eq(organization_invitations.sso_source_organization_id, organizationId),
        isNull(organization_invitations.accepted_at),
        gt(organization_invitations.expires_at, sql`NOW()`),
        ...(removal ? [gt(organization_invitations.created_at, removal.removedAt)] : []),
        ...(isGmail
          ? []
          : [
              inArray(
                sql`regexp_replace(btrim(lower(${organization_invitations.email})), '\\+[^@]*(@[^@]+)$', '\\1')`,
                targetNormalized
              ),
            ])
      )
    );
  const candidates = isGmail ? await query : await query.limit(1);

  return candidates.some(candidate =>
    invitationAddressesAccount(candidate.email, {
      email: user.email,
      normalizedEmail: user.normalizedEmail,
    })
  );
}

export async function lockOrganizationMembershipMutation(
  tx: DrizzleTransaction,
  organizationId: Organization['id'],
  userId: User['id']
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId} || ':' || ${userId}, 0))`
  );
}

export async function lockOrganizationMembershipMutations(
  tx: DrizzleTransaction,
  organizationIds: readonly Organization['id'][],
  userId: User['id']
): Promise<void> {
  if (organizationIds.length === 0) return;
  const ids = [...new Set(organizationIds)].sort();
  await tx.execute(sql`
    WITH ordered_locks AS MATERIALIZED (
      SELECT org_id
      FROM unnest(${sql.param(ids)}::text[]) WITH ORDINALITY AS u(org_id, ord)
      ORDER BY ord
    )
    SELECT pg_advisory_xact_lock(hashtextextended(org_id || ':' || ${userId}, 0))
    FROM ordered_locks
  `);
}

/** Writers that already hold a user row must not wait for a sign-in holding this key. */
export async function tryLockOrganizationMembershipMutation(
  tx: DrizzleTransaction,
  organizationId: Organization['id'],
  userId: User['id']
): Promise<boolean> {
  const result = await tx.execute<{ locked: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${organizationId} || ':' || ${userId}, 0)) AS locked`
  );
  return result.rows[0]?.locked === true;
}

/**
 * Adds an SSO-authenticated user to an organization. A caller-supplied `tx`
 * keeps the caller's commit boundary and must call `invalidateProfileRedirectPathCache`
 * for the user after commit when this reports `true`.
 */
export async function addSsoUserToOrganization(
  organizationId: Organization['id'],
  userId: User['id'],
  options?: {
    isNewUser?: boolean;
    invitationToken?: string;
    tx?: DrizzleTransaction;
    afterJoin?: (tx: DrizzleTransaction) => Promise<void>;
  }
): Promise<boolean> {
  const canJoin = async (tx: DrizzleTransaction) => {
    await lockOrganizationMembershipMutation(tx, organizationId, userId);
    const [existing] = await tx
      .select({ userId: organization_memberships.kilo_user_id })
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(organization_memberships.kilo_user_id, userId)
        )
      )
      .limit(1);
    if (existing) return false;
    const [removal] = await tx
      .select({ id: organization_membership_removals.id })
      .from(organization_membership_removals)
      .where(
        and(
          eq(organization_membership_removals.organization_id, organizationId),
          eq(organization_membership_removals.kilo_user_id, userId)
        )
      )
      .limit(1);

    if (removal) return false;

    if (options?.invitationToken) {
      // An invitation records the SSO source it was created under: the
      // organization itself for a direct authority, its parent for a child
      // organization that inherits SSO. The guard therefore compares against
      // that same value, as acceptance does.
      const policy = await resolveEffectiveOrganizationSsoPolicy(organizationId, tx);
      const invitationSourceOrganizationId =
        policy.status === 'required' ? policy.sourceOrganizationId : organizationId;
      const [invitation] = await tx
        .select({
          email: organization_invitations.email,
          userEmail: kilocode_users.google_user_email,
          normalizedUserEmail: kilocode_users.normalized_email,
        })
        .from(organization_invitations)
        .innerJoin(kilocode_users, eq(kilocode_users.id, userId))
        .where(
          and(
            liveInvitationCondition(organizationId),
            invitationTokenMatches(options.invitationToken),
            eq(organization_invitations.authentication_requirement, 'workos'),
            eq(organization_invitations.sso_source_organization_id, invitationSourceOrganizationId)
          )
        )
        .limit(1);
      if (
        invitation &&
        invitationAddressesAccount(invitation.email, {
          email: invitation.userEmail,
          normalizedEmail: invitation.normalizedUserEmail,
        })
      ) {
        return false;
      }
    }

    const membershipRule = await decideChildOrganizationMembership(tx, organizationId, { userId });
    if (membershipRule !== 'permitted') {
      warnExceptInTest(
        `SSO join refused by the child-organization membership rule (${membershipRule})`,
        { organizationId, userId }
      );
      return false;
    }
    return true;
  };

  const join = async (tx: DrizzleTransaction) => {
    if (!(await canJoin(tx))) return false;

    const added = await addUserToOrganization(organizationId, userId, 'member', tx);

    // A brand-new account provisioned through SSO exists only because of the
    // organization, so it has no standalone personal account. Mirror the
    // invite-driven signup behavior (acceptOrganizationInvite) and disable it.
    // Existing users who authenticate through SSO keep their current value.
    if (added && options?.isNewUser) {
      await tx
        .update(kilocode_users)
        .set({ personal_account_disabled: true })
        .where(eq(kilocode_users.id, userId));
    }

    if (added) {
      await options?.afterJoin?.(tx);
    }

    return added;
  };

  if (options?.tx) return join(options.tx);
  if (!webAuthorityEnabled()) {
    const added = await db.transaction(join);
    if (added) {
      invalidateProfileRedirectPathCache(userId);
    }
    return added;
  }
  // Skip opening a Web authority writer transaction for no-op sign-ins. Recheck under
  // the membership lock after admission because membership or eligibility can change.
  if (!(await db.transaction(canJoin))) return false;
  const added = await withWebAuthorityWriter(join);
  if (added) {
    invalidateProfileRedirectPathCache(userId);
  }
  return added;
}

export class OrganizationRoleUpdateLimitError extends Error {
  constructor() {
    super(
      `Cannot update a role affecting more than ${AUTHORITY_HOLD_CHUNK_SIZE} organization memberships in a single update`
    );
    this.name = 'OrganizationRoleUpdateLimitError';
  }
}

/**
 * Updates an organization role or invitation. A caller that supplies `tx` owns
 * the commit boundary: when the result reports a membership update it carries
 * `postCommitInvalidation`, which the caller runs after committing so cached
 * shared-services connector checks observe the new role.
 */
export async function updateUserRoleInOrganization(
  organizationId: Organization['id'],
  userId: User['id'],
  role: OrganizationRole,
  options?: {
    tx?: DrizzleTransaction;
    afterUpdate?: (tx: DrizzleTransaction) => Promise<void>;
    authorization?: {
      actorId: string;
      beforeLock?: (tx: DrizzleTransaction) => Promise<void>;
      check: (
        lockedRole: OrganizationRole,
        actorRoles: { role: OrganizationRole }[],
        tx: DrizzleTransaction
      ) => Promise<void>;
    };
  }
): Promise<{
  success: boolean;
  updated: 'membership' | 'invitation' | 'none';
  revokedChildOrganizationIds?: Organization['id'][];
  destroyedInstances?: { instanceId: string; sandboxId: string }[];
  postCommitInvalidation?: () => void;
}> {
  const memberWhere = and(
    eq(organization_memberships.organization_id, organizationId),
    eq(organization_memberships.kilo_user_id, userId)
  );
  const actor = userAuthorityActor(options?.authorization?.actorId, 'organization-membership');
  type DemotionPlan = {
    removal: MembershipRemoval;
    previousHasParentAccess: boolean;
    lostManage: boolean;
    lostBilling: boolean;
    lostParentAccess: boolean;
  };
  /**
   * Losing effective managing, billing, or parent-access authority, read from
   * the locked previous role combined with any inherited parent role, never a
   * promotion, lateral `owner -> admin`, or direct child downgrade masked by
   * equal-or-stronger inherited parent authority.
   */
  const demotion = (
    member:
      | { role: OrganizationRole; orgId: string; inheritedParentRole?: OrganizationRole }
      | undefined
  ): DemotionPlan | undefined => {
    if (!member) return undefined;
    const beforeEffectiveRole =
      ORGANIZATION_ROLE_PRIORITY.find(
        candidate => candidate === member.role || candidate === member.inheritedParentRole
      ) ?? member.role;
    const afterEffectiveRole =
      ORGANIZATION_ROLE_PRIORITY.find(
        candidate => candidate === role || candidate === member.inheritedParentRole
      ) ?? role;
    const previousHasParentAccess = ORGANIZATION_PARENT_ACCESS_ROLES.some(
      allowed => allowed === beforeEffectiveRole
    );
    const nextHasParentAccess = ORGANIZATION_PARENT_ACCESS_ROLES.some(
      allowed => allowed === afterEffectiveRole
    );
    const lostManage =
      canManageOrganization(beforeEffectiveRole) && !canManageOrganization(afterEffectiveRole);
    const lostBilling =
      canManageOrganizationBilling(beforeEffectiveRole) &&
      !canManageOrganizationBilling(afterEffectiveRole);
    const lostParentAccess = previousHasParentAccess && !nextHasParentAccess;
    if (!lostManage && !lostBilling && !lostParentAccess) return undefined;
    return {
      removal: { subject: userId, organizationId: member.orgId, change: 'demoted', actor },
      previousHasParentAccess,
      lostManage,
      lostBilling,
      lostParentAccess,
    };
  };
  /**
   * Child organizations whose effective authority fell with this demotion: a
   * parent role in `ORGANIZATION_PARENT_ACCESS_ROLES` grants inherited child
   * access. Losing parent access without a direct child role revokes child
   * membership (`removed`); losing managing or billing authority while keeping
   * child access emits `demoted` unless a direct child role preserves it.
   */
  const childDemotions = async (
    tx: DrizzleTransaction,
    demotedMember: DemotionPlan
  ): Promise<MembershipRemoval[]> => {
    if (!demotedMember.previousHasParentAccess) return [];
    const children = await tx
      .select({ id: organizations.id, directRole: organization_memberships.role })
      .from(organizations)
      .leftJoin(
        organization_memberships,
        and(
          eq(organization_memberships.organization_id, organizations.id),
          eq(organization_memberships.kilo_user_id, userId)
        )
      )
      .where(
        and(
          eq(organizations.parent_organization_id, demotedMember.removal.organizationId),
          isNull(organizations.deleted_at)
        )
      )
      .orderBy(organizations.id);
    const removals: MembershipRemoval[] = [];
    for (const child of children) {
      if (child.directRole === null) {
        removals.push({
          subject: userId,
          organizationId: child.id,
          change: demotedMember.lostParentAccess ? 'removed' : 'demoted',
          actor,
        });
      } else if (
        (demotedMember.lostManage && !canManageOrganization(child.directRole)) ||
        (demotedMember.lostBilling && !canManageOrganizationBilling(child.directRole))
      ) {
        removals.push({
          subject: userId,
          organizationId: child.id,
          change: 'demoted',
          actor,
        });
      }
    }
    return removals;
  };
  const demotionEvents = async (
    tx: DrizzleTransaction,
    demotedMember: DemotionPlan,
    precomputedChildren?: readonly MembershipRemoval[]
  ): Promise<UserAuthorityEvent[]> => {
    const children = precomputedChildren ?? (await childDemotions(tx, demotedMember));
    return [
      await membershipRemovedEvent(tx, demotedMember.removal),
      ...(await Promise.all(children.map(child => membershipRemovedEvent(tx, child)))),
    ];
  };
  const readLockedMember = async (tx: DrizzleTransaction) => {
    const authorization = options?.authorization;
    if (authorization) {
      await authorization.beforeLock?.(tx);
      const id = organizationId.toLowerCase();
      const fields = {
        id: organizations.id,
        parent: organizations.parent_organization_id,
        deletedAt: organizations.deleted_at,
      };
      const [before] = await tx.select(fields).from(organizations).where(eq(organizations.id, id));
      if (!before) return;
      const ids = before.parent ? [id, before.parent] : [id];
      const locked = await tx
        .select(fields)
        .from(organizations)
        .where(inArray(organizations.id, ids))
        .orderBy(organizations.id)
        .for('update');
      const current = locked.find(row => row.id === id);
      if (!current || current.deletedAt || current.parent !== before.parent) return;
      await lockOrganizationMembershipMutation(tx, id, userId);
      const rows = await tx
        .select({
          role: organization_memberships.role,
          userId: organization_memberships.kilo_user_id,
          orgId: organization_memberships.organization_id,
        })
        .from(organization_memberships)
        .where(
          and(
            inArray(organization_memberships.organization_id, ids),
            inArray(organization_memberships.kilo_user_id, [authorization.actorId, userId])
          )
        )
        .orderBy(organization_memberships.organization_id, organization_memberships.kilo_user_id)
        .for('update');
      const member = rows.find(
        row => row.orgId === organizationId.toLowerCase() && row.userId === userId
      );
      if (member) {
        await authorization.check(
          member.role,
          await loadEffectiveMembershipRows(authorization.actorId, id, tx),
          tx
        );
      }
      const liveParentId =
        current.parent && locked.some(row => row.id === current.parent && !row.deletedAt)
          ? current.parent
          : null;
      const parentRow = liveParentId
        ? rows.find(row => row.orgId === liveParentId && row.userId === userId)
        : undefined;
      const inheritedParentRole =
        parentRow && ORGANIZATION_PARENT_ACCESS_ROLES.some(allowed => allowed === parentRow.role)
          ? parentRow.role
          : undefined;
      return member ? { ...member, inheritedParentRole } : undefined;
    }
    await lockOrganizationMembershipMutation(tx, organizationId, userId);
    const [member] = await tx
      .select({
        role: organization_memberships.role,
        orgId: organization_memberships.organization_id,
      })
      .from(organization_memberships)
      .where(memberWhere)
      .for('update');
    if (!member) return undefined;
    const [orgRow] = await tx
      .select({
        parentId: organizations.parent_organization_id,
        deletedAt: organizations.deleted_at,
      })
      .from(organizations)
      .where(eq(organizations.id, member.orgId));
    let inheritedParentRole: OrganizationRole | undefined;
    if (orgRow && !orgRow.deletedAt && orgRow.parentId) {
      const [parentRow] = await tx
        .select({ role: organization_memberships.role })
        .from(organization_memberships)
        .innerJoin(
          organizations,
          and(
            eq(organizations.id, organization_memberships.organization_id),
            isNull(organizations.deleted_at)
          )
        )
        .where(
          and(
            eq(organization_memberships.organization_id, orgRow.parentId),
            eq(organization_memberships.kilo_user_id, userId),
            inArray(organization_memberships.role, [...ORGANIZATION_PARENT_ACCESS_ROLES])
          )
        )
        .limit(1);
      inheritedParentRole = parentRow?.role;
    }
    return { ...member, inheritedParentRole };
  };
  /**
   * `held` collects the demotion event for a prepared hold to commit; without it the event is
   * enqueued, which an enrolled subject refuses.
   */
  const run = async (
    tx: DrizzleTransaction,
    held?: UserAuthorityEvent[]
  ): Promise<{
    success: boolean;
    updated: 'membership' | 'invitation' | 'none';
    revokedChildOrganizationIds?: Organization['id'][];
    destroyedInstances?: { instanceId: string; sandboxId: string }[];
  }> => {
    const member = await readLockedMember(tx);
    if (options?.authorization && !member) {
      return { success: false, updated: 'none' };
    }
    const membershipUpdateResult = await tx
      .update(organization_memberships)
      .set({ role })
      .where(memberWhere);

    if (membershipUpdateResult.rowCount && membershipUpdateResult.rowCount > 0) {
      const demotedMember = demotion(member);
      let revokedChildOrganizationIds: Organization['id'][] = [];
      let destroyedInstances: { instanceId: string; sandboxId: string }[] = [];
      if (demotedMember) {
        const childRemovals = await childDemotions(tx, demotedMember);
        if (held && childRemovals.length + 1 > AUTHORITY_HOLD_CHUNK_SIZE) {
          throw new OrganizationRoleUpdateLimitError();
        }
        revokedChildOrganizationIds = childRemovals
          .filter(child => child.change === 'removed')
          .map(child => child.organizationId);
        if (revokedChildOrganizationIds.length > 0) {
          destroyedInstances = await tx
            .update(kiloclaw_instances)
            .set({ destroyed_at: new Date().toISOString() })
            .where(
              and(
                eq(kiloclaw_instances.user_id, userId),
                inArray(kiloclaw_instances.organization_id, revokedChildOrganizationIds),
                isNull(kiloclaw_instances.destroyed_at)
              )
            )
            .returning({
              instanceId: kiloclaw_instances.id,
              sandboxId: kiloclaw_instances.sandbox_id,
            });
          await tx
            .update(cli_sessions_v2)
            .set({ public_id: null })
            .where(
              and(
                eq(cli_sessions_v2.kilo_user_id, userId),
                inArray(cli_sessions_v2.organization_id, revokedChildOrganizationIds)
              )
            );
          await tx
            .update(shared_cloud_agent_sessions)
            .set({ revoked_at: sql`now()` })
            .where(
              and(
                eq(shared_cloud_agent_sessions.kilo_user_id, userId),
                inArray(shared_cloud_agent_sessions.organization_id, revokedChildOrganizationIds),
                isNull(shared_cloud_agent_sessions.revoked_at)
              )
            );
        }
        if (held) {
          held.push(...(await demotionEvents(tx, demotedMember, childRemovals)));
        } else {
          await enqueueMembershipRemoved(tx, demotedMember.removal);
          for (const child of childRemovals) {
            await enqueueMembershipRemoved(tx, child);
          }
        }
      }
      await options?.afterUpdate?.(tx);
      return successResult({
        updated: 'membership' as const,
        ...(revokedChildOrganizationIds.length > 0
          ? { revokedChildOrganizationIds, destroyedInstances }
          : {}),
      });
    }

    const [user] = await tx
      .select({
        email: kilocode_users.google_user_email,
        normalizedEmail: kilocode_users.normalized_email,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, userId));

    if (!user) {
      return { success: false, updated: 'none' };
    }

    const pendingInvitations = await tx
      .select({
        id: organization_invitations.id,
        email: organization_invitations.email,
      })
      .from(organization_invitations)
      .where(liveInvitationCondition(organizationId));

    const invitationIds = pendingInvitations
      .filter(invitation => invitationAddressesAccount(invitation.email, user))
      .map(invitation => invitation.id);

    if (invitationIds.length === 0) {
      return { success: false, updated: 'none' };
    }

    const invitationUpdateResult = await tx
      .update(organization_invitations)
      .set({ role })
      .where(
        and(
          liveInvitationCondition(organizationId),
          inArray(organization_invitations.id, invitationIds)
        )
      );

    if (invitationUpdateResult.rowCount && invitationUpdateResult.rowCount > 0) {
      await options?.afterUpdate?.(tx);
      return successResult({ updated: 'invitation' as const });
    }

    return { success: false, updated: 'none' };
  };

  if (options?.tx) {
    const result = await run(options.tx);
    return result.updated === 'membership'
      ? {
          ...result,
          postCommitInvalidation: () => invalidateOpenAiChatGptConnectorCache(userId),
        }
      : result;
  }
  if (await requiresWebAuthorityHold(userId)) {
    // Only a demotion owes the enrolled subject an event; a plan without one falls through to the
    // ordinary writer, whose enqueue still refuses a demotion that appears after this read.
    const demoted = await runHeldWebAuthorityMutation({
      subject: userId,
      async plan(tx) {
        const member = await readLockedMember(tx);
        const demotedMember = demotion(member);
        if (!member || !demotedMember) return null;
        const childRemovals = await childDemotions(tx, demotedMember);
        if (childRemovals.length + 1 > AUTHORITY_HOLD_CHUNK_SIZE) {
          throw new OrganizationRoleUpdateLimitError();
        }
        return {
          mutation: [
            'membership-demoted',
            member.orgId,
            member.role,
            role,
            ...childRemovals.map(child => `${child.organizationId}:${child.change}`),
          ],
          effects: await demotionEvents(tx, demotedMember, childRemovals),
        };
      },
      async apply(tx) {
        const effects: UserAuthorityEvent[] = [];
        const value = await run(tx, effects);
        return { value, effects };
      },
    });
    if (demoted) {
      if (demoted.updated === 'membership') invalidateOpenAiChatGptConnectorCache(userId);
      return demoted;
    }
  }
  const result = await withWebAuthorityWriter(tx => run(tx));
  if (result.updated === 'membership') invalidateOpenAiChatGptConnectorCache(userId);
  return result;
}

/**
 * Raised when the target organization row is deleted or never existed. Distinct
 * from `ORGANIZATION_SSO_MISCONFIGURED_MESSAGE`, which applies only where the
 * policy status is `misconfigured`.
 */
export const ORGANIZATION_MISSING_MESSAGE = 'This organization is no longer available';

/** Raised when the organization's SSO policy cannot decide a membership join. */
export const ORGANIZATION_SSO_MISCONFIGURED_MESSAGE = 'Organization SSO policy is misconfigured';

export const CHILD_ORGANIZATION_INVITE_REQUIRES_PARENT_MEMBER =
  'Child organizations can only invite people who are already members of the parent organization.';

export const CHILD_ORGANIZATION_ACCEPT_REQUIRES_PARENT_MEMBER =
  'Only parent organization members can join a child organization.';

/**
 * The one relation that decides which account an invitation address belongs to:
 * both addresses must have the same `normalizeEmail` form, so the dedupe,
 * existing-member check, role change and acceptance treat a `+` alias, Gmail
 * dots and casing as one person. The stored address itself keeps the spelling
 * the inviter typed.
 */
function isSameInvitationAddress(invitationEmail: string, address: string): boolean {
  return normalizeEmail(invitationEmail) === normalizeEmail(address);
}

/**
 * `isSameInvitationAddress` for a stored account row. A row's stored normalized
 * form is one more spelling of the same account, so an address change after
 * signup does not make an invitation unclaimable.
 */
function invitationAddressesAccount(
  invitationEmail: string,
  account: { email: string; normalizedEmail: string | null }
): boolean {
  return (
    isSameInvitationAddress(invitationEmail, account.email) ||
    account.normalizedEmail === normalizeEmail(invitationEmail)
  );
}

/**
 * The account-matching relation for member rows. The query returns the rows that
 * can match: the stored normalized form, a case variant of the address, and the
 * rows that carry no stored normalized form. The relation itself decides. Rows
 * without a stored normalized form are the only ones the database cannot narrow,
 * and they are the legacy ones.
 */
async function organizationMembersMatchingEmail(
  tx: DrizzleTransaction,
  organizationId: Organization['id'],
  email: string
) {
  const candidates = await tx
    .select({
      membershipId: organization_memberships.id,
      userId: kilocode_users.id,
      isBot: kilocode_users.is_bot,
      email: kilocode_users.google_user_email,
      normalizedEmail: kilocode_users.normalized_email,
    })
    .from(organization_memberships)
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .where(
      and(
        eq(organization_memberships.organization_id, organizationId),
        or(
          eq(kilocode_users.normalized_email, normalizeEmail(email)),
          isNull(kilocode_users.normalized_email),
          sql`lower(${kilocode_users.google_user_email}) = ${getDeliveredEmailAddress(email)}`
        )
      )
    );

  return candidates.filter(candidate => invitationAddressesAccount(email, candidate));
}

/**
 * The account that holds a live membership in the given parent organization and
 * belongs to the given address, or `null` when the parent organization is gone or
 * nobody there owns the address.
 */
async function parentOrganizationMemberIdForEmail(
  tx: DrizzleTransaction,
  parentOrganizationId: Organization['id'],
  email: string
): Promise<User['id'] | null> {
  const [parentOrganization] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, parentOrganizationId), isNull(organizations.deleted_at)))
    .limit(1);
  if (!parentOrganization) return null;

  const members = await organizationMembersMatchingEmail(tx, parentOrganization.id, email);
  const member = members.find(candidate => !candidate.isBot);
  if (!member) return null;

  // Re-read the row under a share lock: a membership removed between the read
  // above and this statement no longer counts as a parent member.
  const [lockedMembership] = await tx
    .select({ id: organization_memberships.id })
    .from(organization_memberships)
    .where(eq(organization_memberships.id, member.membershipId))
    .for('share');

  return lockedMembership ? member.userId : null;
}

/**
 * The identity a membership path can name: the account, or the address an
 * invitation names before that account exists.
 */
type MembershipSubject = { userId: User['id'] } | { email: string };

type ChildOrganizationMembershipDecision = 'permitted' | 'refused' | 'organization_missing';

/**
 * The module's child-organization membership rule, in one place: a child
 * organization admits only live, non-bot members of its live parent. Invite,
 * accept, and SSO provisioning all ask this before a membership row is created,
 * so the three paths cannot disagree about who may become a member.
 *
 * An account subject is asked under the membership lock the other membership
 * mutations take, so a removal that committed first leaves no member to find;
 * an address subject keeps the invitation path's organization row lock and its
 * share-lock read. None of the paths take a row lock on the parent relation, so
 * a membership follows the hierarchy in place when the path's transaction
 * started. A top-level target organization has no such requirement.
 */
async function decideChildOrganizationMembership(
  tx: DrizzleTransaction,
  organizationId: Organization['id'],
  subject: MembershipSubject
): Promise<ChildOrganizationMembershipDecision> {
  // The invitation path takes the target organization row lock. The account
  // paths deliberately take none: taking the row lock here would order this
  // read against neighbors that wait for the organization group-policy lock
  // first, and the membership lock below settles the account outcome against
  // removals.
  const parentRelation = tx
    .select({ parentOrganizationId: organizations.parent_organization_id })
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)));
  const [organization] =
    'email' in subject ? await parentRelation.for('update') : await parentRelation;
  if (!organization) {
    return 'organization_missing';
  }
  const parentOrganizationId = organization.parentOrganizationId;
  if (!parentOrganizationId) {
    return 'permitted';
  }

  if ('email' in subject) {
    const parentMemberId = await parentOrganizationMemberIdForEmail(
      tx,
      parentOrganizationId,
      subject.email
    );
    return parentMemberId ? 'permitted' : 'refused';
  }

  await lockOrganizationMembershipMutation(tx, parentOrganizationId, subject.userId);
  const [parentMembership] = await tx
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
        eq(organization_memberships.organization_id, parentOrganizationId),
        eq(organization_memberships.kilo_user_id, subject.userId),
        eq(kilocode_users.is_bot, false)
      )
    )
    .limit(1);

  return parentMembership ? 'permitted' : 'refused';
}

/**
 * Refuses an address that already belongs to the organization, or that already
 * has an invitation outstanding. It runs inside the caller's transaction, so a
 * caller with a refusal of its own — the seat check — can raise this one first:
 * an existing member never hears about the organization's seats.
 */
export async function assertInviteeAddressIsAvailable(
  tx: DrizzleTransaction,
  organizationId: Organization['id'],
  email: string
): Promise<void> {
  const pendingInvitations = await tx
    .select({ email: organization_invitations.email })
    .from(organization_invitations)
    .where(liveInvitationCondition(organizationId));

  if (pendingInvitations.some(invitation => isSameInvitationAddress(invitation.email, email))) {
    throw new Error('User already has a pending invitation');
  }

  const existingMembers = await organizationMembersMatchingEmail(tx, organizationId, email);

  if (existingMembers.length > 0) {
    throw new Error('User is already a member of this organization');
  }
}

export type InviteUserOptions = {
  /**
   * The caller already ran {@link assertInviteeAddressIsAvailable} in this
   * transaction. Only the invite procedure sets it: it must answer a duplicate
   * address before its seat check, so it runs the lookup itself and asks the
   * insert not to repeat it.
   */
  addressAlreadyChecked?: boolean;
};

/**
 * The invitation row, with the raw accept-invite token it was created with:
 * Phase 1 persists that token beside its digest, and the caller that builds the
 * invite URL always holds a copy.
 */
export type OrganizationInvitationWithToken = OrganizationInvitation & { token: string };

export async function inviteUserToOrganization(
  organizationId: Organization['id'],
  invitingUserId: User['id'],
  email: string,
  role: OrganizationRole,
  txn?: DrizzleTransaction,
  options: InviteUserOptions = {}
): Promise<OrganizationInvitationWithToken> {
  const run = async (tx: DrizzleTransaction): Promise<OrganizationInvitationWithToken> => {
    const membershipRule = await decideChildOrganizationMembership(tx, organizationId, { email });
    if (membershipRule === 'organization_missing') {
      throw new Error(ORGANIZATION_MISSING_MESSAGE);
    }
    if (membershipRule === 'refused') {
      throw new Error(CHILD_ORGANIZATION_INVITE_REQUIRES_PARENT_MEMBER);
    }

    const policy = await resolveEffectiveOrganizationSsoPolicy(organizationId, tx);
    if (policy.status === 'misconfigured') {
      throw new Error(ORGANIZATION_SSO_MISCONFIGURED_MESSAGE);
    }

    let authenticationRequirement: 'default' | 'workos' = 'default';
    let ssoSourceOrganizationId: string | null = null;
    const emailDomain = normalizedDomainFromEmail(email);
    if (policy.status === 'required') {
      if (emailDomain === null || !policy.domains.includes(emailDomain)) {
        throw new OrganizationSsoDomainMismatchError(policy.domains);
      }
      authenticationRequirement = 'workos';
      ssoSourceOrganizationId = policy.sourceOrganizationId;
    }

    if (!options.addressAlreadyChecked) {
      await assertInviteeAddressIsAvailable(tx, organizationId, email);
    }

    const token = randomUUID();
    const [invitation] = await tx
      .insert(organization_invitations)
      .values({
        organization_id: organizationId,
        email,
        role,
        invited_by: invitingUserId,
        // Dual-write for the rolling release: old instances match the raw token,
        // new instances match the digest. Phase 2 stops writing the raw value.
        token,
        token_hash: hashOrganizationInviteToken(token),
        expires_at: sql`NOW() + INTERVAL '7 days'`,
        authentication_requirement: authenticationRequirement,
        sso_source_organization_id: ssoSourceOrganizationId,
      })
      .returning();

    return { ...invitation, token };
  };

  return txn ? run(txn) : db.transaction(run);
}

/**
 * @param fromDb - Database instance to use (defaults to primary db, pass a replica connection for reads that tolerate lag)
 */
export async function getOrganizationMembers(
  organizationId: Organization['id'],
  fromDb: DrizzleConnection = db
): Promise<OrganizationMember[]> {
  const [activeMembers, pendingInvitations] = await Promise.all([
    fromDb
      .select({
        id: organization_memberships.kilo_user_id,
        name: kilocode_users.google_user_name,
        email: kilocode_users.google_user_email,
        imageUrl: kilocode_users.google_user_image_url,
        role: organization_memberships.role,
        inviteDate: organization_memberships.created_at,
        dailyUsageLimitUsdMicrodollars: organization_user_limits.microdollar_limit,
        currentDailyUsageUsdMicrodollars: organization_user_usage.microdollar_usage,
      })
      .from(organization_memberships)
      .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
      .leftJoin(
        organization_user_limits,
        and(
          eq(organization_user_limits.organization_id, organizationId),
          eq(organization_user_limits.kilo_user_id, organization_memberships.kilo_user_id),
          eq(organization_user_limits.limit_type, 'daily')
        )
      )
      .leftJoin(
        organization_user_usage,
        and(
          eq(organization_user_usage.organization_id, organizationId),
          eq(organization_user_usage.kilo_user_id, organization_memberships.kilo_user_id),
          eq(organization_user_usage.limit_type, 'daily'),
          eq(organization_user_usage.usage_date, sql`CURRENT_DATE`)
        )
      )
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(kilocode_users.is_bot, false)
        )
      ),
    fromDb
      .select({
        id: organization_invitations.id,
        email: organization_invitations.email,
        role: organization_invitations.role,
        inviteDate: organization_invitations.created_at,
        token: organization_invitations.token,
        emailStatus: external_side_effect_outbox.status,
      })
      .from(organization_invitations)
      .leftJoin(
        external_side_effect_outbox,
        eq(external_side_effect_outbox.invitation_id, organization_invitations.id)
      )
      .where(liveInvitationCondition(organizationId)),
  ]);

  const members: OrganizationMember[] = [
    ...activeMembers.map(member => ({
      id: member.id,
      name: member.name,
      email: member.email,
      imageUrl: member.imageUrl,
      role: member.role,
      status: 'active' as const,
      inviteDate: member.inviteDate,
      dailyUsageLimitUsd:
        member.dailyUsageLimitUsdMicrodollars != null
          ? fromMicrodollars(member.dailyUsageLimitUsdMicrodollars)
          : null,
      currentDailyUsageUsd:
        member.currentDailyUsageUsdMicrodollars != null
          ? fromMicrodollars(member.currentDailyUsageUsdMicrodollars)
          : null,
    })),
    ...pendingInvitations.map(invitation => ({
      email: invitation.email,
      role: invitation.role,
      status: 'invited' as const,
      inviteDate: invitation.inviteDate,
      // Phase 2 stops writing the raw token, so this list can no longer rebuild
      // the link; the invite mutation returns the URL once.
      ...(invitation.token
        ? {
            inviteToken: invitation.token,
            inviteUrl: getAcceptInviteUrl(invitation.token),
          }
        : {}),
      inviteId: invitation.id,
      emailStatus: invitation.emailStatus,
      dailyUsageLimitUsd: null, // Invited members don't have limits yet
      currentDailyUsageUsd: null, // Invited members don't have usage yet
    })),
  ];

  return members;
}

export async function getPublicOrganizationMembers(
  organizationId: Organization['id'],
  fromDb: DrizzleConnection = db
): Promise<PublicOrganizationMember[]> {
  const [activeMembers, pendingInvitations] = await Promise.all([
    fromDb
      .select({
        id: organization_memberships.kilo_user_id,
        name: kilocode_users.google_user_name,
        email: kilocode_users.google_user_email,
        imageUrl: kilocode_users.google_user_image_url,
        role: organization_memberships.role,
        inviteDate: organization_memberships.created_at,
      })
      .from(organization_memberships)
      .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(kilocode_users.is_bot, false)
        )
      ),
    fromDb
      .select({
        email: organization_invitations.email,
        role: organization_invitations.role,
        inviteDate: organization_invitations.created_at,
        emailStatus: external_side_effect_outbox.status,
      })
      .from(organization_invitations)
      .leftJoin(
        external_side_effect_outbox,
        eq(external_side_effect_outbox.invitation_id, organization_invitations.id)
      )
      .where(liveInvitationCondition(organizationId)),
  ]);

  return [
    ...activeMembers.map(member => ({ ...member, status: 'active' as const })),
    ...pendingInvitations.map(invitation => ({ ...invitation, status: 'invited' as const })),
  ];
}

export const ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED =
  'Invitation requires a current organization SSO session';

export type InvitationAuthenticationContext = {
  provider?: string;
  ssoSourceOrganizationId?: string;
};

async function expireOrganizationInvitation(
  tx: DrizzleTransaction,
  invitation: OrganizationInvitation
): Promise<void> {
  await tx
    .update(organization_invitations)
    .set({ expires_at: sql`NOW()` })
    .where(eq(organization_invitations.id, invitation.id));
  // A delivery already recorded as delivered or failed keeps its own history;
  // only a delivery still owed for this invitation is stopped (and its stored
  // fields redacted).
  await revokeInviteEmail(tx, invitation.id, { onlyActive: true });
}

async function revokeStaleOrganizationInvitation(
  tx: DrizzleTransaction,
  invitation: OrganizationInvitation,
  userId: User['id']
): Promise<boolean> {
  const [removal] = await tx
    .select({ removedAt: organization_membership_removals.removed_at })
    .from(organization_membership_removals)
    .where(
      and(
        eq(organization_membership_removals.organization_id, invitation.organization_id),
        eq(organization_membership_removals.kilo_user_id, userId)
      )
    )
    .limit(1);

  if (removal && new Date(invitation.created_at) <= new Date(removal.removedAt)) {
    await expireOrganizationInvitation(tx, invitation);
    return true;
  }

  return false;
}

/**
 * An invitation grants only what its inviter may still grant. Without this check a removed or
 * demoted manager could join another account through an invitation sent before the change. As in
 * `resolveOrganizationAccess`, staff status never widens an existing membership.
 */
async function inviterMayStillGrantRole(
  tx: DrizzleTransaction,
  invitation: OrganizationInvitation
): Promise<boolean> {
  const [inviter] = await tx
    .select({ isKiloAdmin: kilocode_users.is_admin })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, invitation.invited_by))
    .limit(1);
  if (!inviter) return false;
  const role = await findEffectiveOrganizationMemberRole(tx, {
    kiloUserId: invitation.invited_by,
    organizationId: invitation.organization_id,
  });
  const invitableRoles =
    role === null
      ? invitableOrganizationRoles(undefined, inviter)
      : invitableOrganizationRoles(role);
  return invitableRoles.includes(invitation.role);
}

export async function acceptOrganizationInvite(
  userId: User['id'],
  inviteToken: string,
  authentication: InvitationAuthenticationContext = {}
): Promise<AcceptInviteResult> {
  try {
    let joinedDistinctId: string | null = null;
    const result = await withWebAuthorityWriter(async tx => {
      const [candidate] = await tx
        .select({ organizationId: organization_invitations.organization_id })
        .from(organization_invitations)
        .where(invitationTokenMatches(inviteToken))
        .limit(1);

      if (!candidate) {
        return failureResult('Invitation not found');
      }

      // Take the membership-mutation advisory lock, then the policy lock, before
      // the invitation and organization row locks. Member removal holds the
      // membership lock while deleting pending invitations, and SSO joins and
      // settings writes take the same advisory locks before row locks.
      await lockOrganizationMembershipMutation(tx, candidate.organizationId, userId);
      await lockOrganizationGroupPolicy(tx, candidate.organizationId);

      const [invitation] = await tx
        .select()
        .from(organization_invitations)
        .where(
          and(
            invitationTokenMatches(inviteToken),
            eq(organization_invitations.organization_id, candidate.organizationId)
          )
        )
        .for('update');

      if (!invitation) {
        return failureResult('Invitation not found');
      }

      const now = new Date();
      const expiresAt = new Date(invitation.expires_at);
      if (now > expiresAt) {
        return failureResult('Invitation has expired');
      }

      if (invitation.accepted_at) {
        return failureResult('Invitation has already been accepted');
      }

      const [acceptingUser] = await tx
        .select({
          email: kilocode_users.google_user_email,
          normalizedEmail: kilocode_users.normalized_email,
          createdAt: kilocode_users.created_at,
        })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, userId))
        .limit(1);

      if (!acceptingUser) {
        return failureResult('User not found');
      }

      joinedDistinctId = acceptingUser.email;

      if (!invitationAddressesAccount(invitation.email, acceptingUser)) {
        return failureResult('Invitation is for a different email address');
      }

      const [organization] = await tx
        .select()
        .from(organizations)
        .where(
          and(eq(organizations.id, invitation.organization_id), isNull(organizations.deleted_at))
        )
        .for('update');
      if (!organization) {
        return failureResult('Organization not found');
      }

      // The invitation can expire while acceptance waits for the organization lock.
      const [liveInvitation] = await tx
        .select({ id: organization_invitations.id })
        .from(organization_invitations)
        .where(
          and(
            eq(organization_invitations.id, invitation.id),
            gt(organization_invitations.expires_at, sql`clock_timestamp()`)
          )
        );
      if (!liveInvitation) {
        return failureResult('Invitation has expired');
      }

      // Joining a child org still requires a live parent membership, including
      // invitations created before the invitee left the parent.
      const membershipRule = await decideChildOrganizationMembership(tx, organization.id, {
        userId,
      });
      if (membershipRule !== 'permitted') {
        return failureResult(CHILD_ORGANIZATION_ACCEPT_REQUIRES_PARENT_MEMBER);
      }

      const ssoPolicy = await resolveEffectiveOrganizationSsoPolicy(organization.id, tx);
      if (ssoPolicy.status === 'misconfigured') {
        return failureResult(ORGANIZATION_SSO_MISCONFIGURED_MESSAGE);
      }

      const acceptingUserDomain = normalizedDomainFromEmail(acceptingUser.email);
      if (invitation.authentication_requirement === 'workos') {
        if (
          ssoPolicy.status !== 'required' ||
          acceptingUserDomain === null ||
          !ssoPolicy.domains.includes(acceptingUserDomain) ||
          invitation.sso_source_organization_id !== ssoPolicy.sourceOrganizationId
        ) {
          return failureResult('Invitation requires authentication through organization SSO');
        }
        if (
          authentication.provider !== 'workos' ||
          authentication.ssoSourceOrganizationId !== ssoPolicy.sourceOrganizationId
        ) {
          if (await revokeStaleOrganizationInvitation(tx, invitation, userId)) {
            return failureResult('Invitation is no longer valid');
          }
          return failureResult(ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED);
        }
      } else if (ssoPolicy.status === 'required') {
        // Ordinary invitations are never valid once an organization requires SSO
        // (for either same-domain or external addresses). Expire it so the address
        // is free for a fresh SSO invitation when eligible.
        await expireOrganizationInvitation(tx, invitation);
        return failureResult('Invitation is no longer valid');
      }

      const existingMembership = await tx
        .select()
        .from(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, invitation.organization_id),
            eq(organization_memberships.kilo_user_id, userId)
          )
        )
        .limit(1);

      if (existingMembership.length > 0) {
        // User is already a member, but we still mark the invitation as accepted
        // and return success to handle the duplicate membership gracefully
        const [updatedInvitation] = await tx
          .update(organization_invitations)
          .set({ accepted_at: sql`NOW()` })
          .where(eq(organization_invitations.id, invitation.id))
          .returning();

        return successResult({
          invitation: updatedInvitation,
          organizationId: invitation.organization_id,
          role: invitation.role,
          membershipInserted: false,
        });
      }

      // The invitation must be newer than the removal record to be accepted.
      if (await revokeStaleOrganizationInvitation(tx, invitation, userId)) {
        return failureResult('Invitation is no longer valid');
      }
      if (!(await inviterMayStillGrantRole(tx, invitation))) {
        await expireOrganizationInvitation(tx, invitation);
        return failureResult('Invitation is no longer valid');
      }

      const inserted = await insertOrganizationMembership(tx, {
        organizationId: invitation.organization_id,
        userId,
        role: invitation.role,
        invitedBy: invitation.invited_by,
      });
      if (!inserted) {
        // The read above runs under the membership-mutation advisory lock, but
        // writers such as directory sync insert through addUserToOrganization
        // without it. Keep that concurrent insert a failure: the invitation must
        // not be accepted against a membership this path did not create.
        throw new Error('Organization membership was created concurrently while accepting invite');
      }

      await skipCustomerSourceSurveyForOrgJoin(userId, tx);

      // If the invitation predates the account, the account was created after
      // (i.e. because of) a pending invite: this is a brand-new user joining an
      // organization via invite, so disable their personal account. Existing
      // users — whose account predates the invitation — keep their value.
      const accountCreatedForInvite =
        new Date(invitation.created_at).getTime() < new Date(acceptingUser.createdAt).getTime();
      if (accountCreatedForInvite) {
        await tx
          .update(kilocode_users)
          .set({ personal_account_disabled: true })
          .where(eq(kilocode_users.id, userId));
      }

      // Clear any previous removal record so the user isn't treated as "removed"
      // by subsequent webhook events (Subscription Lifecycle 2)
      await clearOrganizationMembershipRemoval(tx, invitation.organization_id, userId);

      const [updatedInvitation] = await tx
        .update(organization_invitations)
        .set({ accepted_at: sql`NOW()` })
        .where(eq(organization_invitations.id, invitation.id))
        .returning();

      await createAuditLog({
        action: 'organization.user.accept_invite',
        actor_email: invitation.email,
        actor_id: userId,
        actor_name: null,
        details: { id: 'invite.accepted', email: invitation.email },
        message: `${invitation.email} accepted an invitation`,
        organization_id: organization.id,
        tx,
      });

      logExceptInTest(`Invitation ${invitation.id} accepted by ${userId}`);
      return successResult({
        invitation: updatedInvitation,
        organizationId: invitation.organization_id,
        role: invitation.role,
        membershipInserted: true,
      });
    });

    if (result.success && result.membershipInserted) {
      invalidateProfileRedirectPathCache(userId);
      if (joinedDistinctId) {
        captureOrganizationMemberJoined(joinedDistinctId, result.role);
      }
    }

    return result;
  } catch (error) {
    console.error('Error accepting organization invite:', error);
    return failureResult('An unexpected error occurred');
  }
}

export function getAcceptInviteUrl(inviteToken: string): string {
  const acceptInviteUrl = `${APP_URL}/users/accept-invite/${inviteToken}`;
  return acceptInviteUrl;
}

export async function mutateOrganizationSettings(
  organizationId: Organization['id'],
  mutate: (organization: Organization) => Promise<OrganizationSettings> | OrganizationSettings,
  txn?: DrizzleTransaction
): Promise<OrganizationSettings> {
  const run = async (tx: DrizzleTransaction): Promise<OrganizationSettings> => {
    const [organization] = await tx
      .select()
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .for('update');
    if (!organization) {
      throw new Error(`Organization ${organizationId} not found`);
    }
    const nextSettings = await mutate(organization);
    // Returning the locked settings object is the explicit no-op signal.
    if (nextSettings === organization.settings) {
      return organization.settings;
    }
    const settings = OrganizationSettingsSchema.parse(nextSettings);
    await tx.update(organizations).set({ settings }).where(eq(organizations.id, organizationId));
    return settings;
  };

  if (txn) return run(txn);
  const settings = await db.transaction(run);
  invalidateOrganizationEntitlementCache(organizationId);
  return settings;
}

// Atomically update the recommendations-digest flag inside the settings JSONB
// without a read-modify-write of the whole object, so a concurrent settings
// mutation can't clobber other fields. Persist false to distinguish an explicit
// opt-out from an organization that has never initialized this preference.
export async function setOrganizationRecommendationsDigestEnabled(
  organizationId: Organization['id'],
  enabled: boolean
): Promise<OrganizationSettings> {
  const [row] = await db
    .update(organizations)
    .set({
      settings: sql`jsonb_set(
        COALESCE(${organizations.settings}, '{}'::jsonb),
        '{recommendations_digest_enabled}',
        ${JSON.stringify(enabled)}::jsonb
      )`,
    })
    .where(eq(organizations.id, organizationId))
    .returning({ settings: organizations.settings });

  invalidateOrganizationEntitlementCache(organizationId);
  return row?.settings ?? {};
}

export async function markOrganizationAsDeleted(
  organizationId: Organization['id'],
  txn?: DrizzleTransaction
): Promise<Organization['id'][]> {
  const execute = async (tx: DrizzleTransaction): Promise<Organization['id'][]> => {
    const [organization] = await tx
      .select({
        id: organizations.id,
        parent: organizations.parent_organization_id,
        deletedAt: organizations.deleted_at,
      })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .for('update');
    if (!organization) return [];

    const domainRows = await tx
      .select({ domain: organization_sso_domains.domain })
      .from(organization_sso_domains)
      .where(eq(organization_sso_domains.organization_id, organizationId));

    // The soft delete removes the organization's own claims from the live
    // authority set. A child's liveness is already serialized by this row lock,
    // so a child with no domain needs no parent domain key: the delete moves no
    // authority, only that child's own policy row.
    await lockSsoDomainAuthorities(
      tx,
      domainRows.map(row => row.domain)
    );
    await tx
      .delete(organization_sso_domains)
      .where(eq(organization_sso_domains.organization_id, organizationId));
    await advanceOrganizationAuthorityVersion(tx, organizationId);

    const members = await tx
      .select({ id: organization_memberships.kilo_user_id })
      .from(organization_memberships)
      .where(eq(organization_memberships.organization_id, organizationId));

    await teardownOrganizationServiceAccounts(tx, organizationId);

    await tx
      .update(cli_sessions_v2)
      .set({
        public_id: null,
        briefing_excerpt: null,
        briefing_excerpt_scope_changed_at: sql`now()`,
      })
      .where(eq(cli_sessions_v2.organization_id, organizationId));
    await tx
      .update(agent_briefing_context_preferences)
      .set({ enabled: false })
      .where(eq(agent_briefing_context_preferences.organization_id, organizationId));
    await tx
      .delete(provider_oauth_attempts)
      .where(eq(provider_oauth_attempts.owned_by_organization_id, organizationId));
    await tx
      .delete(cloud_agent_environments)
      .where(eq(cloud_agent_environments.owned_by_organization_id, organizationId));
    await tx
      .delete(github_review_repository_assignments)
      .where(eq(github_review_repository_assignments.organization_id, organizationId));
    await tx
      .update(organizations)
      .set({ ...auto_deleted_at, anthropic_user_profile_id: null })
      .where(eq(organizations.id, organizationId));
    await enqueueKFactoryOrganizationErasure(tx, organizationId);

    return members.map(member => member.id);
  };
  if (txn) return execute(txn);
  const affectedUserIds = await withWebAuthorityWriter(execute);
  invalidateOrganizationEntitlementCache(organizationId);
  invalidateOrganizationSsoPolicyCache(organizationId);
  return affectedUserIds;
}
