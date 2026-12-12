import { TRPCError } from '@trpc/server';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import { getMostRecentSeatPurchase } from './organization-seat-purchases';
import { getOrganizationById } from './organizations';
import { classifyOrganizationEntitlement } from './trial-utils';

/** The organization's current classification, or null when no live row exists. */
async function readOrganizationEntitlementClassification(organizationId: string) {
  const organization = await getOrganizationById(organizationId);
  if (!organization) return null;

  const latestPurchase = await getMostRecentSeatPurchase(organizationId);
  return classifyOrganizationEntitlement({
    organization,
    latestSeatPurchaseStatus: latestPurchase?.subscription_status ?? null,
    now: new Date(),
  });
}

async function getOrganizationEntitlementClassification(organizationId: string) {
  const classification = await readOrganizationEntitlementClassification(organizationId);
  if (!classification) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
  }
  return classification;
}

/**
 * Whether the organization is access-blocked: its trial passed the enforcement
 * window and no paying seat purchase, sponsorship, suppressed trial messaging or
 * disabled seat requirement replaced it. This is the state the account profile
 * hides (`excludeAccessBlocked`), so a runtime cannot list the organization's
 * catalog and any session created for it cannot run a turn.
 *
 * Automation admission calls this before it starts a session. A missing
 * organization answers false: the caller's own existence and membership checks
 * own that refusal, and this verdict reports only the trial gate.
 */
export async function isOrganizationAccessBlocked(organizationId: string): Promise<boolean> {
  const classification = await readOrganizationEntitlementClassification(organizationId);
  return classification?.isTrialExpiredForEnforcement ?? false;
}

/**
 * Ensures organization has either active subscription or active trial
 * Throws error if trial has expired and no subscription exists
 *
 * @throws TRPCError with code FORBIDDEN if trial expired without subscription
 * @returns Object with isReadOnly flag and days remaining
 */
export async function requireActiveSubscriptionOrTrial(
  organizationId: string
): Promise<{ isReadOnly: boolean; daysRemaining: number }> {
  const classification = await getOrganizationEntitlementClassification(organizationId);

  if (classification.isTrialExpiredForEnforcement) {
    throw new TRPCError({ code: 'FORBIDDEN', message: ORGANIZATION_TRIAL_EXPIRED_MESSAGE });
  }

  return {
    isReadOnly: false,
    daysRemaining: classification.bypassReason == null ? classification.daysRemaining : Infinity,
  };
}

export async function requireOrganizationKiloClawComputeEntitlement(
  organizationId: string
): Promise<void> {
  const classification = await getOrganizationEntitlementClassification(organizationId);
  if (!classification.hasEntitlement) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Organization KiloClaw entitlement has expired.',
    });
  }
}
