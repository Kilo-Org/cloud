/**
 * Canonical Kilo Pass referral domain classification.
 *
 * Web and mobile both render the same eligibility, reward status, and
 * beneficiary role rules; keep platform copy, styling, and i18n keys in the
 * owning surface. This module imports only sibling commerce helpers.
 */

import { KiloPassCadence } from './kilo-pass-literals';
import { isKiloPassSubscriptionEndedStatus } from './purchase-presentation';

export const KILO_PASS_REFERRAL_ELIGIBILITY_KINDS = [
  'no-pass',
  'yearly',
  'paused-or-canceling',
  'inactive',
  'active-monthly',
] as const;
export type KiloPassReferralEligibilityKind = (typeof KILO_PASS_REFERRAL_ELIGIBILITY_KINDS)[number];

const YEARLY_CADENCE: string = KiloPassCadence.Yearly;

export type KiloPassReferralSubscriptionContextLike = {
  status: string;
  cadence: string;
  cancelAtPeriodEnd: boolean;
};

export function classifyKiloPassReferralEligibility(
  subscriptionContext: KiloPassReferralSubscriptionContextLike | null | undefined
): KiloPassReferralEligibilityKind {
  if (!subscriptionContext || isKiloPassSubscriptionEndedStatus(subscriptionContext.status)) {
    return 'no-pass';
  }
  if (subscriptionContext.cadence === YEARLY_CADENCE) {
    return 'yearly';
  }
  if (subscriptionContext.cancelAtPeriodEnd || subscriptionContext.status === 'paused') {
    return 'paused-or-canceling';
  }
  if (subscriptionContext.status !== 'active') {
    return 'inactive';
  }
  return 'active-monthly';
}

export const KILO_PASS_REFERRAL_REWARD_STATUS_VALUES = [
  'pending',
  'earned',
  'applied',
  'expired',
  'canceled',
  'reversed',
  'review_required',
] as const;
export type KiloPassReferralRewardStatusValue =
  (typeof KILO_PASS_REFERRAL_REWARD_STATUS_VALUES)[number];

export const KILO_PASS_REFERRAL_REWARD_STATUS_KINDS = [
  'pending',
  'applied',
  'expired',
  'canceled',
  'reversed',
  'review_required',
] as const;
export type KiloPassReferralRewardStatusKind =
  (typeof KILO_PASS_REFERRAL_REWARD_STATUS_KINDS)[number];

const REWARD_STATUS_KIND_BY_STATUS: Record<
  KiloPassReferralRewardStatusValue,
  KiloPassReferralRewardStatusKind
> = {
  pending: 'pending',
  earned: 'pending',
  applied: 'applied',
  expired: 'expired',
  canceled: 'canceled',
  reversed: 'reversed',
  review_required: 'review_required',
};

export function normalizeKiloPassReferralRewardStatus(
  status: KiloPassReferralRewardStatusValue
): KiloPassReferralRewardStatusKind {
  return REWARD_STATUS_KIND_BY_STATUS[status];
}

export const KILO_PASS_REFERRAL_BENEFICIARY_ROLE_VALUES = ['referrer', 'referee'] as const;
export type KiloPassReferralBeneficiaryRoleValue =
  (typeof KILO_PASS_REFERRAL_BENEFICIARY_ROLE_VALUES)[number];

export type KiloPassReferralCapLike = {
  reached: boolean;
  grantedRewards: number;
  limit: number;
};

export function isKiloPassReferralCapReached(referrerCap: KiloPassReferralCapLike): boolean {
  return referrerCap.reached || referrerCap.grantedRewards >= referrerCap.limit;
}
