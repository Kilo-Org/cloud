import 'server-only';
import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import type { Organization } from '@kilocode/db/schema';
import type { OrganizationAccess } from '@kilocode/web-shared/lib/admin/support-access';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { classifyOrganizationWithBillingParent } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import {
  getOrganizationTrialEndDate,
  type OrganizationTrialDisplayStatus,
} from '@kilocode/web-shared/lib/organizations/trial-utils';
import {
  assertOrganizationSso,
  getOrganizationsAccessRoles,
} from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';

export type OrganizationTrialStatus = {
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

/**
 * Resolves the trial status for an organization row the caller already loaded.
 * Shared by the organizations.trialStatus procedure and server components so
 * both apply identical parent-managed billing and SSO checkout rules without
 * re-reading the organization row by id.
 */
export async function resolveOrganizationTrialStatus({
  organization,
  organizationAccess,
  includeCheckoutTarget,
  ctx,
}: {
  organization: Organization;
  organizationAccess: OrganizationAccess;
  includeCheckoutTarget: boolean;
  ctx: TRPCContext;
}): Promise<OrganizationTrialStatus> {
  const entitlement = await classifyOrganizationWithBillingParent(organization);
  const { billingOrganization } = entitlement;
  if (!billingOrganization) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Billing organization unavailable' });
  }

  const isParentManaged = billingOrganization.id !== organization.id.toLowerCase();
  let canCheckout = false;
  if (includeCheckoutTarget && organizationAccess.kind === 'member') {
    if (!isParentManaged) {
      canCheckout = canManageOrganizationBilling(organizationAccess.role);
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

  return {
    status: entitlement.displayStatus,
    daysRemaining: entitlement.daysRemaining,
    trialEndsAt: getOrganizationTrialEndDate(
      billingOrganization.free_trial_end_at,
      billingOrganization.created_at
    ).toISOString(),
    plan: billingOrganization.plan,
    isParentManaged,
    checkoutOrganization: canCheckout
      ? {
          id: billingOrganization.id,
          name: billingOrganization.name,
          plan: billingOrganization.plan,
        }
      : null,
  };
}
