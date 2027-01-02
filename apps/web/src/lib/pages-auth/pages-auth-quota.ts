import 'server-only';

import type { EffectiveOrganizationSsoPolicy } from '@kilocode/app-shared/organizations/sso-policy';
import type { OrganizationEntitlementSettings } from '@kilocode/organization-entitlement';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { getKiloPassStateForUser } from '@kilocode/web-shared/lib/kilo-pass/state';
import { isKiloPassSubscriptionEndedStatus } from '@kilocode/worker-utils/kilo-pass-bonus-projection';
import { classifyOrganizationEntitlement } from '@kilocode/web-shared/lib/organizations/trial-utils';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

export const PAGES_PAID_OR_SSO_ORG_PAGE_LIMIT = 1000;
export const PAGES_KILO_PASS_PAGE_LIMIT = 500;

export type PagesAuthQuotaSignals = {
  hasActiveKiloPass: boolean;
  paidOrganizationIds: ReadonlySet<string>;
};

/**
 * The subset of a profile organization row needed to classify its paid status.
 * Structurally compatible with `ProfileOrganizationRow`.
 */
export type ProfileOrganizationEntitlementRow = {
  organization: { id: string };
  billingEntitlement: {
    created_at: string;
    free_trial_end_at: string | null;
    require_seats: boolean;
    settings?: OrganizationEntitlementSettings | null;
  } | null;
  latestSeatPurchaseStatus: string | null;
};

/**
 * Loads the user's Kilo Pass status. Fails open so a transient database error
 * never blocks Pages sign-in or token exchange.
 */
export async function loadHasActiveKiloPass(
  userId: string,
  fromDb: DrizzleConnection = db
): Promise<boolean> {
  try {
    const state = await getKiloPassStateForUser(fromDb, userId);
    return state !== null && !isKiloPassSubscriptionEndedStatus(state.status);
  } catch (error) {
    warnExceptInTest(
      '[pages-auth/quota] Kilo Pass lookup failed; continuing without Kilo Pass tier:',
      error instanceof Error ? error.name : 'UnknownError'
    );
    return false;
  }
}

/**
 * Classifies paid organizations from rows already fetched by
 * `readProfileOrganizationRows`, avoiding a second primary-database join.
 */
export function paidOrganizationIdsFromProfileRows(
  rows: readonly ProfileOrganizationEntitlementRow[],
  now: Date = new Date()
): ReadonlySet<string> {
  const paidIds = new Set<string>();
  for (const row of rows) {
    const billingEntitlement = row.billingEntitlement;
    if (billingEntitlement === null) {
      continue;
    }
    const entitlement = classifyOrganizationEntitlement({
      organization: {
        ...billingEntitlement,
        settings: billingEntitlement.settings ?? {},
      },
      latestSeatPurchaseStatus: row.latestSeatPurchaseStatus,
      now,
    });
    if (entitlement.displayStatus === 'subscribed') {
      paidIds.add(row.organization.id.toLowerCase());
    }
  }
  return paidIds;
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
