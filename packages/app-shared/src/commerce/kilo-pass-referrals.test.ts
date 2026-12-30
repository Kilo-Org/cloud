import { describe, expect, it } from 'vitest';

import {
  KILO_PASS_REFERRAL_REWARD_STATUS_KINDS,
  KILO_PASS_REFERRAL_REWARD_STATUS_VALUES,
  classifyKiloPassReferralEligibility,
  isKiloPassReferralCapReached,
  normalizeKiloPassReferralRewardStatus,
  type KiloPassReferralRewardStatusKind,
  type KiloPassReferralRewardStatusValue,
  type KiloPassReferralSubscriptionContextLike,
} from './kilo-pass-referrals';

function context(
  overrides: Partial<KiloPassReferralSubscriptionContextLike> = {}
): KiloPassReferralSubscriptionContextLike {
  return {
    status: 'active',
    cadence: 'monthly',
    cancelAtPeriodEnd: false,
    ...overrides,
  };
}

describe('classifyKiloPassReferralEligibility', () => {
  it('classifies missing and ended passes as no-pass', () => {
    for (const input of [
      null,
      undefined,
      context({ status: 'canceled' }),
      context({ status: 'unpaid' }),
      context({ status: 'incomplete_expired' }),
    ]) {
      expect(classifyKiloPassReferralEligibility(input)).toBe('no-pass');
    }
  });

  it('classifies yearly passes separately from monthly', () => {
    expect(classifyKiloPassReferralEligibility(context({ cadence: 'yearly' }))).toBe('yearly');
  });

  it('classifies paused or canceling monthly passes', () => {
    expect(classifyKiloPassReferralEligibility(context({ status: 'paused' }))).toBe(
      'paused-or-canceling'
    );
    expect(classifyKiloPassReferralEligibility(context({ cancelAtPeriodEnd: true }))).toBe(
      'paused-or-canceling'
    );
  });

  it('classifies other non-active monthly passes as inactive', () => {
    for (const status of ['past_due', 'incomplete', 'trialing']) {
      expect(classifyKiloPassReferralEligibility(context({ status }))).toBe('inactive');
    }
  });

  it('classifies active monthly passes for future issuance', () => {
    expect(classifyKiloPassReferralEligibility(context())).toBe('active-monthly');
  });
});

describe('normalizeKiloPassReferralRewardStatus', () => {
  const expected: Record<KiloPassReferralRewardStatusValue, KiloPassReferralRewardStatusKind> = {
    pending: 'pending',
    earned: 'pending',
    applied: 'applied',
    expired: 'expired',
    canceled: 'canceled',
    reversed: 'reversed',
    review_required: 'review_required',
  };

  it('groups earned with pending and preserves every other status', () => {
    for (const status of KILO_PASS_REFERRAL_REWARD_STATUS_VALUES) {
      expect(normalizeKiloPassReferralRewardStatus(status)).toBe(expected[status]);
    }
    expect(new Set(Object.values(expected))).toEqual(
      new Set(KILO_PASS_REFERRAL_REWARD_STATUS_KINDS)
    );
  });
});

describe('isKiloPassReferralCapReached', () => {
  it('is true at the limit or when flagged by the server', () => {
    expect(isKiloPassReferralCapReached({ reached: false, grantedRewards: 4, limit: 5 })).toBe(
      false
    );
    expect(isKiloPassReferralCapReached({ reached: false, grantedRewards: 5, limit: 5 })).toBe(
      true
    );
    expect(isKiloPassReferralCapReached({ reached: false, grantedRewards: 6, limit: 5 })).toBe(
      true
    );
    expect(isKiloPassReferralCapReached({ reached: true, grantedRewards: 1, limit: 5 })).toBe(true);
  });
});
