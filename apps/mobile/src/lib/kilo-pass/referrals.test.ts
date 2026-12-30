import { describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import {
  formatKiloPassReferralDate,
  formatKiloPassReferralUsd,
  getKiloPassReferralEligibilityPresentation,
  getKiloPassReferralRewardStatusPresentation,
  getKiloPassReferralRoleLabel,
  getKiloPassReferralTierLabel,
  isReferrerCapReached,
  type KiloPassReferralRewardSummary,
} from './referrals';

type SubscriptionContext = NonNullable<KiloPassReferralRewardSummary['subscriptionContext']>;
type ReferrerCap = KiloPassReferralRewardSummary['referrerCap'];

function subscriptionContext(overrides: Partial<SubscriptionContext> = {}): SubscriptionContext {
  return {
    status: 'active',
    cadence: 'monthly' as SubscriptionContext['cadence'],
    cancelAtPeriodEnd: false,
    ...overrides,
  };
}

function referrerCap(overrides: Partial<ReferrerCap> = {}): ReferrerCap {
  return {
    grantedRewards: 0,
    limit: 5,
    reached: false,
    ...overrides,
  };
}

describe('getKiloPassReferralEligibilityPresentation', () => {
  it('treats a missing or ended pass as no active pass', () => {
    for (const context of [
      null,
      subscriptionContext({ status: 'canceled' }),
      subscriptionContext({ status: 'unpaid' }),
      subscriptionContext({ status: 'incomplete_expired' }),
    ]) {
      const presentation = getKiloPassReferralEligibilityPresentation(context);
      expect(presentation.kind).toBe('no-pass');
      expect(presentation.title).toBe(i18n.t('kiloPass.referrals.eligibilityNoPassTitle'));
      expect(presentation.description).toBe(
        i18n.t('kiloPass.referrals.eligibilityNoPassDescription')
      );
    }
  });

  it('classifies a yearly active pass separately from monthly', () => {
    const presentation = getKiloPassReferralEligibilityPresentation(
      subscriptionContext({ cadence: 'yearly' as SubscriptionContext['cadence'] })
    );
    expect(presentation.kind).toBe('yearly');
    expect(presentation.title).toBe(i18n.t('kiloPass.referrals.eligibilityYearlyTitle'));
  });

  it('classifies a paused or canceling monthly pass as needing a future issuance', () => {
    for (const context of [
      subscriptionContext({ status: 'paused' }),
      subscriptionContext({ cancelAtPeriodEnd: true }),
    ]) {
      const presentation = getKiloPassReferralEligibilityPresentation(context);
      expect(presentation.kind).toBe('paused-or-canceling');
      expect(presentation.title).toBe(i18n.t('kiloPass.referrals.eligibilityPausedTitle'));
    }
  });

  it('classifies an active monthly pass as ready for the next issuance', () => {
    const presentation = getKiloPassReferralEligibilityPresentation(subscriptionContext());
    expect(presentation.kind).toBe('active-monthly');
    expect(presentation.title).toBe(i18n.t('kiloPass.referrals.eligibilityActiveTitle'));
  });

  it('classifies a non-active monthly pass as pending activation', () => {
    for (const status of ['past_due', 'incomplete', 'trialing']) {
      const presentation = getKiloPassReferralEligibilityPresentation(
        subscriptionContext({ status })
      );
      expect(presentation.kind).toBe('inactive');
      expect(presentation.title).toBe(i18n.t('kiloPass.referrals.eligibilityInactiveTitle'));
    }
  });
});

describe('isReferrerCapReached', () => {
  it('is false below the cap', () => {
    expect(isReferrerCapReached(referrerCap({ grantedRewards: 4 }))).toBe(false);
  });

  it('is true at or above the granted limit even when the server did not flag it', () => {
    expect(isReferrerCapReached(referrerCap({ grantedRewards: 5 }))).toBe(true);
    expect(isReferrerCapReached(referrerCap({ grantedRewards: 6 }))).toBe(true);
  });

  it('is true when the server flags the cap as reached', () => {
    expect(isReferrerCapReached(referrerCap({ grantedRewards: 1, reached: true }))).toBe(true);
  });
});

describe('reward presentation helpers', () => {
  it('maps every reward status to a label and tone', () => {
    expect(getKiloPassReferralRewardStatusPresentation('applied')).toMatchObject({
      label: i18n.t('kiloPass.referrals.statusApplied'),
      tone: 'good',
    });
    expect(getKiloPassReferralRewardStatusPresentation('pending')).toMatchObject({
      label: i18n.t('kiloPass.referrals.statusPending'),
      tone: 'warn',
    });
    expect(getKiloPassReferralRewardStatusPresentation('earned')).toMatchObject({
      label: i18n.t('kiloPass.referrals.statusPending'),
      tone: 'warn',
    });
    expect(getKiloPassReferralRewardStatusPresentation('expired').tone).toBe('muted');
    expect(getKiloPassReferralRewardStatusPresentation('canceled').tone).toBe('muted');
    expect(getKiloPassReferralRewardStatusPresentation('reversed').tone).toBe('danger');
    expect(getKiloPassReferralRewardStatusPresentation('review_required').tone).toBe('warn');
  });

  it('maps reward roles and tiers to reader labels', () => {
    expect(getKiloPassReferralRoleLabel('referrer')).toBe(
      i18n.t('kiloPass.referrals.roleReferrer')
    );
    expect(getKiloPassReferralRoleLabel('referee')).toBe(i18n.t('kiloPass.referrals.roleReferee'));
    expect(getKiloPassReferralTierLabel('tier_49')).toBe(i18n.t('kiloPass.tierPro'));
    expect(getKiloPassReferralTierLabel(null)).toBe(i18n.t('kiloPass.referrals.tierUnknown'));
    expect(getKiloPassReferralTierLabel('unknown_tier')).toBe(
      i18n.t('kiloPass.referrals.tierUnknown')
    );
  });

  it('formats backend timestamps and amounts for the active locale', () => {
    expect(formatKiloPassReferralDate('2026-12-05T12:00:00.000Z')).toBe('Dec 5, 2026');
    expect(formatKiloPassReferralDate(null)).toBeNull();
    expect(formatKiloPassReferralDate('not-a-date')).toBeNull();
    expect(formatKiloPassReferralUsd(24.5)).toBe('$24.50');
  });
});
