import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import type { Organization } from '@kilocode/db/schema';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { readCachedOrganizationEntitlement } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import {
  classifyOrganizationEntitlement,
  getOrganizationTrialEndDate,
  type OrganizationEntitlementClassification,
} from '@kilocode/web-shared/lib/organizations/trial-utils';
import {
  assertOrganizationSso,
  getOrganizationsAccessRoles,
  organizationRestAccessContext,
} from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import type { AuthorizedOrgData } from './organization-auth';

/** A slow backend must not hold the page; the client query loads what the server did not. */
export const ORGANIZATION_TRIAL_STATUS_SSR_TIMEOUT_MS = 1500;

export type OrganizationTrialStatusPayload = {
  status: OrganizationEntitlementClassification['displayStatus'];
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

/** Matches the query key produced by `trpc.organizations.trialStatus.queryOptions`. */
export function organizationTrialStatusQueryKey(organizationId: string) {
  return [['organizations', 'trialStatus'], { input: { organizationId }, type: 'query' }] as const;
}

export function buildOrganizationTrialStatus({
  organizationId,
  billingOrganization,
  classification,
  canCheckout,
}: {
  organizationId: string;
  billingOrganization: Organization;
  classification: Pick<OrganizationEntitlementClassification, 'displayStatus' | 'daysRemaining'>;
  canCheckout: boolean;
}): OrganizationTrialStatusPayload {
  const isParentManaged = billingOrganization.id !== organizationId.toLowerCase();
  return {
    status: classification.displayStatus,
    daysRemaining: classification.daysRemaining,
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

function hasRowLevelEntitlementBypass(organization: Organization): boolean {
  return (
    organization.settings.oss_sponsorship_tier != null ||
    organization.settings.suppress_trial_messaging === true ||
    !organization.require_seats
  );
}

/**
 * Computes the `organizations.trialStatus` payload from the organization row and
 * request auth already resolved for an SSR page load. Root organizations whose
 * loaded row has a row-level entitlement bypass skip all entitlement reads;
 * every other organization reuses the bounded entitlement cache so repeated
 * prefetches and child-organization pages avoid uncached Postgres reads.
 */
export async function resolveOrganizationTrialStatus({
  organization,
  organizationId,
  access,
  requestAuth,
  signal,
}: {
  organization: Organization;
  organizationId: string;
  access: AuthorizedOrgData['access'];
  requestAuth: GetAuthResponse;
  /** Aborts the resolver between awaits so a timed-out SSR prefetch issues no further reads. */
  signal?: AbortSignal;
}): Promise<OrganizationTrialStatusPayload> {
  signal?.throwIfAborted();
  if (requestAuth.user === null) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Organization trial status requires a signed-in user',
    });
  }

  const requestContext = organizationRestAccessContext(requestAuth, {
    headers: new Headers(),
    surface: 'server-component',
  }) as unknown as TRPCContext;

  let billingOrganization: Organization;
  let classification: OrganizationEntitlementClassification;
  if (!organization.parent_organization_id && hasRowLevelEntitlementBypass(organization)) {
    billingOrganization = organization;
    classification = classifyOrganizationEntitlement({
      organization,
      latestSeatPurchaseStatus: null,
      now: new Date(),
    });
  } else {
    const entitlement = await readCachedOrganizationEntitlement(organization.id);
    signal?.throwIfAborted();
    if (!entitlement) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
    }
    if (!entitlement.billingOrganization) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Billing organization unavailable' });
    }
    billingOrganization = entitlement.billingOrganization;
    classification = entitlement;
  }

  const isParentManaged = billingOrganization.id !== organizationId.toLowerCase();
  let canCheckout = false;
  if (access.kind === 'member') {
    if (!isParentManaged) {
      canCheckout = canManageOrganizationBilling(access.role);
    } else if (classification.displayStatus !== 'subscribed') {
      try {
        signal?.throwIfAborted();
        const roles = await getOrganizationsAccessRoles(requestContext, [billingOrganization.id]);
        signal?.throwIfAborted();
        if (canManageOrganizationBilling(roles.get(billingOrganization.id))) {
          await assertOrganizationSso(requestContext, billingOrganization.id);
          canCheckout = true;
        }
      } catch (error) {
        if (!(error instanceof TRPCError) || error.code !== 'FORBIDDEN') throw error;
      }
    }
  }

  return buildOrganizationTrialStatus({
    organizationId,
    billingOrganization,
    classification,
    canCheckout,
  });
}
