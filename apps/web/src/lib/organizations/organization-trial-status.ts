import type { Organization } from '@kilocode/db/schema';
import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import type { OrganizationAccess } from '@kilocode/web-shared/lib/admin/support-access';
import { getMostRecentSeatPurchase } from '@kilocode/web-shared/lib/organizations/organization-seat-purchases';
import { readOrganizationEntitlementClassification } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import {
  classifyOrganizationEntitlement,
  getOrganizationTrialEndDate,
  type OrganizationEntitlementClassification,
  type OrganizationTrialDisplayStatus,
} from '@kilocode/web-shared/lib/organizations/trial-utils';

export type OrganizationTrialStatusView = {
  status: OrganizationTrialDisplayStatus;
  daysRemaining: number;
  trialEndsAt: string;
  plan: Organization['plan'];
  isParentManaged: boolean;
  checkoutOrganization: {
    id: string;
    name: string;
    plan: Organization['plan'];
  } | null;
};

function hasStaticEntitlementBypass(organization: Organization): boolean {
  return (
    !organization.require_seats ||
    organization.settings.oss_sponsorship_tier != null ||
    organization.settings.suppress_trial_messaging === true
  );
}

function toTrialStatusView({
  classification,
  billingOrganization,
  access,
  isParentManaged,
}: {
  classification: OrganizationEntitlementClassification;
  billingOrganization: Organization;
  access: OrganizationAccess;
  isParentManaged: boolean;
}): OrganizationTrialStatusView {
  // Root organizations only offer checkout to members with billing authority.
  // Parent-managed children either defer non-subscribed member views to the
  // client (which checks parent-org roles and SSO) or are already subscribed.
  const checkoutOrganization =
    !isParentManaged && access.kind === 'member' && canManageOrganizationBilling(access.role)
      ? {
          id: billingOrganization.id,
          name: billingOrganization.name,
          plan: billingOrganization.plan,
        }
      : null;

  return {
    status: classification.displayStatus,
    daysRemaining: classification.daysRemaining,
    trialEndsAt: getOrganizationTrialEndDate(
      billingOrganization.free_trial_end_at,
      billingOrganization.created_at
    ).toISOString(),
    plan: billingOrganization.plan,
    isParentManaged,
    checkoutOrganization,
  };
}

/**
 * Computes the `organizations.trialStatus` payload during SSR for an
 * organization whose access has already been authorized. Returns null when the
 * client query must run instead so full parent-organization authorization
 * checks stay authoritative.
 */
export async function getOrganizationTrialStatusForAuthorizedOrg({
  organization,
  access,
}: {
  organization: Organization;
  access: OrganizationAccess;
}): Promise<OrganizationTrialStatusView | null> {
  if (organization.parent_organization_id === null) {
    const latestPurchase = hasStaticEntitlementBypass(organization)
      ? null
      : await getMostRecentSeatPurchase(organization.id);
    const classification = classifyOrganizationEntitlement({
      organization,
      latestSeatPurchaseStatus: latestPurchase?.subscription_status ?? null,
      now: new Date(),
    });
    return toTrialStatusView({
      classification,
      billingOrganization: organization,
      access,
      isParentManaged: false,
    });
  }

  const entitlement = await readOrganizationEntitlementClassification(organization.id);
  if (!entitlement?.billingOrganization) return null;

  const isParentManaged = entitlement.billingOrganization.id !== organization.id.toLowerCase();
  if (isParentManaged && access.kind === 'member' && entitlement.displayStatus !== 'subscribed') {
    return null;
  }

  return toTrialStatusView({
    classification: entitlement,
    billingOrganization: entitlement.billingOrganization,
    access,
    isParentManaged,
  });
}
