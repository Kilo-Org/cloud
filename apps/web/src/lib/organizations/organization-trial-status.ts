import type { Organization, User } from '@kilocode/db/schema';
import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import type { OrganizationAccess } from '@kilocode/web-shared/lib/admin/support-access';
import type { OrganizationTrialDisplayStatus } from '@kilocode/web-shared/lib/organizations/trial-utils';
import {
  classifyOrganizationEntitlement,
  getOrganizationTrialEndDate,
} from '@kilocode/web-shared/lib/organizations/trial-utils';
import {
  classifyBillingOrganization,
  readOrganizationEntitlementClassification,
} from '@kilocode/web-shared/lib/organizations/trial-middleware';
import type { EffectiveOrganizationEntitlement } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import type { InteractiveOrganizationSsoContext } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  getOrganizationsAccessRoles,
  assertOrganizationSso,
} from '@kilocode/web-shared/routers/organizations/utils';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';

export type OrganizationTrialStatusPayload = {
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
 * The authenticated request facts shared by the tRPC procedure and the SSR
 * prefetch. The SSR path derives this from the already-authorized organization
 * context so it never re-authenticates the request.
 */
export type OrganizationTrialStatusContext = InteractiveOrganizationSsoContext & {
  user: Pick<User, 'id'>;
  utsSignedOrganizationId?: string;
  utsPersonalScopeOnly?: true;
};

export type GetOrganizationTrialStatusOptions = {
  organizationId: string;
  /** The live organization row already loaded by SSR auth, when available. */
  organization?: Organization;
  access?: OrganizationAccess;
  includeCheckoutTarget: boolean;
  context: OrganizationTrialStatusContext;
};

function bypassesTrialMessaging(organization: Organization): boolean {
  return (
    !organization.require_seats ||
    organization.settings?.oss_sponsorship_tier != null ||
    organization.settings?.suppress_trial_messaging === true
  );
}

/**
 * Resolves the entitlement classification for a loaded organization row without
 * re-reading the organization itself. Root rows with a trial bypass short
 * circuit with no database read at all; other root rows read only the latest
 * seat purchase. Child rows keep the single joined entitlement query so a
 * missing or deleted billing parent stays fail-closed.
 */
async function loadEntitlementForLoadedOrganization(
  organization: Organization
): Promise<EffectiveOrganizationEntitlement | null> {
  if (organization.parent_organization_id == null) {
    if (bypassesTrialMessaging(organization)) {
      const classification = classifyOrganizationEntitlement({
        organization,
        latestSeatPurchaseStatus: null,
        now: new Date(),
      });
      return { ...classification, billingOrganization: organization };
    }
    const classification = await classifyBillingOrganization(organization);
    return { ...classification, billingOrganization: organization };
  }
  return readOrganizationEntitlementClassification(organization.id);
}

/**
 * Builds the organization trial status payload shared by the
 * `organizations.trialStatus` tRPC procedure and the SSR hydration path.
 */
export async function getOrganizationTrialStatus({
  organizationId,
  organization,
  access,
  includeCheckoutTarget,
  context,
}: GetOrganizationTrialStatusOptions): Promise<OrganizationTrialStatusPayload> {
  const entitlement = organization
    ? await loadEntitlementForLoadedOrganization(organization)
    : await readOrganizationEntitlementClassification(organizationId);
  if (!entitlement) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization entitlement not found' });
  }

  const { billingOrganization } = entitlement;
  if (!billingOrganization) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Billing organization unavailable' });
  }
  const isParentManaged = billingOrganization.id !== organizationId.toLowerCase();
  let canCheckout = false;
  if (includeCheckoutTarget && access?.kind === 'member') {
    if (!isParentManaged) {
      canCheckout = canManageOrganizationBilling(access.role);
    } else if (entitlement.displayStatus !== 'subscribed') {
      try {
        const roles = await getOrganizationsAccessRoles(context as unknown as TRPCContext, [
          billingOrganization.id,
        ]);
        if (canManageOrganizationBilling(roles.get(billingOrganization.id))) {
          await assertOrganizationSso(context, billingOrganization.id);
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
