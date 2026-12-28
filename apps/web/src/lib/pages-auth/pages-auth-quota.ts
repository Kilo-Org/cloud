import 'server-only';

import { and, eq, isNull, sql } from 'drizzle-orm';
import { organization_memberships, organizations } from '@kilocode/db/schema';
import {
  billingOrganization,
  billingOrganizationJoin,
  latestBillingOrganizationSeatPurchaseStatus,
} from '@kilocode/db/organization-entitlement';
import type { EffectiveOrganizationSsoPolicy } from '@kilocode/app-shared/organizations/sso-policy';
import type { OrganizationEntitlementSettings } from '@kilocode/organization-entitlement';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { getKiloPassStateForUser } from '@kilocode/web-shared/lib/kilo-pass/state';
import { isStripeSubscriptionEnded } from '@kilocode/web-shared/lib/kilo-pass/stripe-subscription-status';
import { classifyOrganizationEntitlement } from '@kilocode/web-shared/lib/organizations/trial-utils';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

export const PAGES_PAID_OR_SSO_ORG_PAGE_LIMIT = 1000;
export const PAGES_KILO_PASS_PAGE_LIMIT = 500;

export type PagesAuthQuotaSignals = {
  hasActiveKiloPass: boolean;
  paidOrganizationIds: ReadonlySet<string>;
};

export const EMPTY_PAGES_AUTH_QUOTA_SIGNALS: PagesAuthQuotaSignals = {
  hasActiveKiloPass: false,
  paidOrganizationIds: new Set<string>(),
};

async function readHasActiveKiloPass(userId: string, fromDb: DrizzleConnection): Promise<boolean> {
  try {
    const state = await getKiloPassStateForUser(fromDb, userId);
    return state !== null && !isStripeSubscriptionEnded(state.status);
  } catch (error) {
    warnExceptInTest(
      '[pages-auth/quota] Kilo Pass lookup failed; continuing without Kilo Pass tier:',
      error instanceof Error ? error.name : 'UnknownError'
    );
    return false;
  }
}

async function readPaidOrganizationIdsForUser(
  userId: string,
  fromDb: DrizzleConnection,
  now: Date
): Promise<ReadonlySet<string>> {
  try {
    const billingEntitlementSettings = sql<OrganizationEntitlementSettings>`CASE
      WHEN ${billingOrganization.id} IS NULL THEN NULL
      ELSE jsonb_strip_nulls(jsonb_build_object(
        'oss_sponsorship_tier', ${billingOrganization.settings}->'oss_sponsorship_tier',
        'suppress_trial_messaging', ${billingOrganization.settings}->'suppress_trial_messaging'
      ))
    END`;

    const rows = await fromDb
      .select({
        organizationId: organizations.id,
        billingOrganizationId: billingOrganization.id,
        billingCreatedAt: billingOrganization.created_at,
        billingFreeTrialEndAt: billingOrganization.free_trial_end_at,
        billingRequireSeats: billingOrganization.require_seats,
        billingSettings: billingEntitlementSettings,
        latestSeatPurchaseStatus: latestBillingOrganizationSeatPurchaseStatus(),
      })
      .from(organization_memberships)
      .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
      .leftJoin(billingOrganization, billingOrganizationJoin())
      .where(
        and(eq(organization_memberships.kilo_user_id, userId), isNull(organizations.deleted_at))
      );

    const paidIds = new Set<string>();
    for (const row of rows) {
      if (
        row.billingOrganizationId === null ||
        row.billingCreatedAt === null ||
        row.billingRequireSeats === null
      ) {
        continue;
      }
      const entitlement = classifyOrganizationEntitlement({
        organization: {
          created_at: row.billingCreatedAt,
          free_trial_end_at: row.billingFreeTrialEndAt,
          require_seats: row.billingRequireSeats,
          settings: row.billingSettings ?? {},
        },
        latestSeatPurchaseStatus: row.latestSeatPurchaseStatus,
        now,
      });
      if (entitlement.displayStatus === 'subscribed') {
        paidIds.add(row.organizationId.toLowerCase());
      }
    }
    return paidIds;
  } catch (error) {
    warnExceptInTest(
      '[pages-auth/quota] Organization entitlement lookup failed; continuing without paid org tier:',
      error instanceof Error ? error.name : 'UnknownError'
    );
    return new Set<string>();
  }
}

/**
 * Loads the user's Kilo Pass status and paid organization memberships in parallel.
 * Both lookups fail open so a transient database error never blocks Pages sign-in
 * or token exchange.
 */
export async function loadPagesAuthQuotaSignals(
  userId: string,
  fromDb: DrizzleConnection = db,
  now: Date = new Date()
): Promise<PagesAuthQuotaSignals> {
  const [hasActiveKiloPass, paidOrganizationIds] = await Promise.all([
    readHasActiveKiloPass(userId, fromDb),
    readPaidOrganizationIdsForUser(userId, fromDb, now),
  ]);
  return { hasActiveKiloPass, paidOrganizationIds };
}

/**
 * Resolves the optional `page_limit` integer for `POST /api/pages-auth/exchange`.
 *
 * Highest applicable tier wins:
 * - `1000` when the user belongs to at least one admitted paid or SSO organization.
 * - `500` when the user holds an active Kilo Pass subscription.
 * - `undefined` on the free tier so Pages applies its own default quota.
 */
export function resolvePagesAuthPageLimit(params: {
  admittedOrganizations: readonly { id: string }[];
  ssoPolicies: ReadonlyMap<string, EffectiveOrganizationSsoPolicy>;
  signals: PagesAuthQuotaSignals;
}): number | undefined {
  const { admittedOrganizations, ssoPolicies, signals } = params;

  const hasPaidOrSsoOrg = admittedOrganizations.some(organization => {
    const normalizedId = organization.id.toLowerCase();
    if (signals.paidOrganizationIds.has(normalizedId)) return true;
    return ssoPolicies.get(normalizedId)?.status === 'required';
  });

  if (hasPaidOrSsoOrg) {
    return PAGES_PAID_OR_SSO_ORG_PAGE_LIMIT;
  }

  if (signals.hasActiveKiloPass) {
    return PAGES_KILO_PASS_PAGE_LIMIT;
  }

  return undefined;
}
