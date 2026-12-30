import type { User } from '@kilocode/db/schema';
import { organization_memberships, organizations } from '@kilocode/db/schema';
import {
  billingOrganization,
  billingOrganizationEntitlementFields,
  billingOrganizationJoin,
  latestBillingOrganizationSeatPurchaseStatus,
} from '@kilocode/db/organization-entitlement';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { classifyOrganizationEntitlement } from '@kilocode/web-shared/lib/organizations/trial-utils';
import {
  readCachedProfileRedirectPath,
  type ProfileRedirectPathLoadResult,
} from '@kilocode/web-shared/lib/organizations/profile-redirect-path-cache';
import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  defaultOrganizationOrderBy,
  isSalesDemoSettings,
} from '@/lib/organizations/sales-demo-settings';

function liveMembershipCondition(userId: User['id']) {
  return and(eq(organization_memberships.kilo_user_id, userId), isNull(organizations.deleted_at));
}

// Resolve where a user whose personal account is disabled should land by default.
// Prefers a sales demo org, then their oldest organization (stable across
// requests); falls back to an allowed personal route when they somehow belong
// to no organizations.
// Note: this only affects where we send them by default (e.g. after login); we
// do not block direct navigation to personal routes.
async function resolvePersonalAccountDisabledLandingPath(
  userId: User['id']
): Promise<ProfileRedirectPathLoadResult> {
  const [firstOrg] = await db
    .select({ id: organizations.id })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .where(liveMembershipCondition(userId))
    .orderBy(...defaultOrganizationOrderBy())
    .limit(1);
  return {
    path: firstOrg ? `/organizations/${firstOrg.id}` : '/connected-accounts',
    relatedOrganizationIds: firstOrg ? [firstOrg.id] : [],
  };
}

// decides if we want to redirect to /profile or the org page
// the org page will be redirected to if the user is a member of exactly one organization
// or if the org is SSO org
async function loadProfileRedirectPath(user: User): Promise<ProfileRedirectPathLoadResult> {
  // Users whose personal account is disabled have no personal surface;
  // always send them into an organization regardless of org count.
  if (user.personal_account_disabled) {
    return resolvePersonalAccountDisabledLandingPath(user.id);
  }

  // One query covers the winning sales demo org, the single-organization check,
  // its live billing parent, and that parent's most recent seat purchase.
  const candidates = await db
    .select({
      id: organizations.id,
      billingParentId: billingOrganization.id,
      isSalesDemo: isSalesDemoSettings(sql`${organizations.settings}`),
      billingEntitlement: billingOrganizationEntitlementFields(),
      latestSeatPurchaseStatus: latestBillingOrganizationSeatPurchaseStatus(),
    })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .leftJoin(billingOrganization, billingOrganizationJoin())
    .where(liveMembershipCondition(user.id))
    .orderBy(...defaultOrganizationOrderBy())
    .limit(2);

  const relatedOrganizationIds = candidates.flatMap(candidate =>
    candidate.billingParentId ? [candidate.id, candidate.billingParentId] : [candidate.id]
  );
  const firstCandidate = candidates[0];
  if (!firstCandidate) {
    return { path: '/profile', relatedOrganizationIds };
  }

  // A live sales-demo membership wins so login lands on the demo org.
  if (firstCandidate.isSalesDemo) {
    return { path: `/organizations/${firstCandidate.id}`, relatedOrganizationIds };
  }

  // Old form sent multi-org users to /profile.
  if (candidates.length > 1) {
    return { path: '/profile', relatedOrganizationIds };
  }

  const billingEntitlement = firstCandidate.billingEntitlement;
  if (!billingEntitlement || billingEntitlement.created_at == null) {
    return { path: '/profile', relatedOrganizationIds };
  }
  const classification = classifyOrganizationEntitlement({
    organization: billingEntitlement,
    latestSeatPurchaseStatus: firstCandidate.latestSeatPurchaseStatus,
    now: new Date(),
  });
  return {
    path: classification.hasEntitlement ? `/organizations/${firstCandidate.id}` : '/profile',
    relatedOrganizationIds,
  };
}

export async function getProfileRedirectPath(user: User) {
  return readCachedProfileRedirectPath(user.id, Boolean(user.personal_account_disabled), () =>
    loadProfileRedirectPath(user)
  );
}
