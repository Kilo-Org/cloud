import {
  isKiloPassSubscriptionEndedStatus,
  KiloPassCadence,
  type KiloPassTierValue,
} from '@kilocode/app-shared/commerce';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { i18n } from '@/i18n';
import { formatDate, formatPrefixedMoney } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

export type KiloPassReferralRewardSummary = RouterOutputs['kiloPass']['getReferralRewardSummary'];

export type KiloPassReferralSubscriptionContext =
  KiloPassReferralRewardSummary['subscriptionContext'];

export type KiloPassReferralReward = KiloPassReferralRewardSummary['rewards'][number];

type KiloPassReferralEligibilityKind =
  | 'no-pass'
  | 'yearly'
  | 'paused-or-canceling'
  | 'inactive'
  | 'active-monthly';

type KiloPassReferralEligibilityPresentation = {
  kind: KiloPassReferralEligibilityKind;
  title: string;
  description: string;
};

type KiloPassReferralRewardStatusTone = 'good' | 'warn' | 'danger' | 'muted';

type KiloPassReferralRewardStatusPresentation = {
  label: string;
  tone: KiloPassReferralRewardStatusTone;
};

const TIER_LABEL_KEYS = {
  tier_19: 'kiloPass.tierStarter',
  tier_49: 'kiloPass.tierPro',
  tier_199: 'kiloPass.tierExpert',
} as const satisfies Record<KiloPassTierValue, string>;

/**
 * Guidance for how a referral reward is consumed, without any purchase,
 * checkout, or web billing action: the mobile app sells no pass and links to no
 * web billing surface.
 */
export function getKiloPassReferralEligibilityPresentation(
  subscriptionContext: KiloPassReferralSubscriptionContext
): KiloPassReferralEligibilityPresentation {
  if (!subscriptionContext || isKiloPassSubscriptionEndedStatus(subscriptionContext.status)) {
    return {
      kind: 'no-pass',
      title: i18n.t('kiloPass.referrals.eligibilityNoPassTitle'),
      description: i18n.t('kiloPass.referrals.eligibilityNoPassDescription'),
    };
  }

  if (subscriptionContext.cadence === KiloPassCadence.Yearly) {
    return {
      kind: 'yearly',
      title: i18n.t('kiloPass.referrals.eligibilityYearlyTitle'),
      description: i18n.t('kiloPass.referrals.eligibilityYearlyDescription'),
    };
  }

  if (subscriptionContext.cancelAtPeriodEnd || subscriptionContext.status === 'paused') {
    return {
      kind: 'paused-or-canceling',
      title: i18n.t('kiloPass.referrals.eligibilityPausedTitle'),
      description: i18n.t('kiloPass.referrals.eligibilityPausedDescription'),
    };
  }

  if (subscriptionContext.status !== 'active') {
    return {
      kind: 'inactive',
      title: i18n.t('kiloPass.referrals.eligibilityInactiveTitle'),
      description: i18n.t('kiloPass.referrals.eligibilityInactiveDescription'),
    };
  }

  return {
    kind: 'active-monthly',
    title: i18n.t('kiloPass.referrals.eligibilityActiveTitle'),
    description: i18n.t('kiloPass.referrals.eligibilityActiveDescription'),
  };
}

/** Whether the account has reached its referrer reward cap. */
export function isReferrerCapReached(
  referrerCap: KiloPassReferralRewardSummary['referrerCap']
): boolean {
  return referrerCap.reached || referrerCap.grantedRewards >= referrerCap.limit;
}

export function getKiloPassReferralRewardStatusPresentation(
  status: KiloPassReferralReward['status']
): KiloPassReferralRewardStatusPresentation {
  switch (status) {
    case 'applied': {
      return { label: i18n.t('kiloPass.referrals.statusApplied'), tone: 'good' };
    }
    case 'pending':
    case 'earned': {
      return { label: i18n.t('kiloPass.referrals.statusPending'), tone: 'warn' };
    }
    case 'expired': {
      return { label: i18n.t('kiloPass.referrals.statusExpired'), tone: 'muted' };
    }
    case 'canceled': {
      return { label: i18n.t('kiloPass.referrals.statusCanceled'), tone: 'muted' };
    }
    case 'reversed': {
      return { label: i18n.t('kiloPass.referrals.statusReversed'), tone: 'danger' };
    }
    case 'review_required': {
      return { label: i18n.t('kiloPass.referrals.statusReviewRequired'), tone: 'warn' };
    }
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

export function getKiloPassReferralRoleLabel(role: KiloPassReferralReward['role']): string {
  switch (role) {
    case 'referrer': {
      return i18n.t('kiloPass.referrals.roleReferrer');
    }
    case 'referee': {
      return i18n.t('kiloPass.referrals.roleReferee');
    }
    default: {
      const exhaustive: never = role;
      return exhaustive;
    }
  }
}

export function getKiloPassReferralTierLabel(tier: string | null): string {
  if (tier && Object.hasOwn(TIER_LABEL_KEYS, tier)) {
    return i18n.t(TIER_LABEL_KEYS[tier as KiloPassTierValue]);
  }
  return i18n.t('kiloPass.referrals.tierUnknown');
}

export function formatKiloPassReferralDate(value: string | null): string | null {
  if (!value) {
    return null;
  }
  const date = parseTimestamp(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return formatDate(date, i18n.language, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export function formatKiloPassReferralUsd(amount: number): string {
  return formatPrefixedMoney(amount, i18n.language);
}
