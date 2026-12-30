import {
  classifyKiloPassReferralEligibility,
  isKiloPassReferralCapReached,
  type KiloPassReferralBeneficiaryRoleValue,
  type KiloPassReferralEligibilityKind,
  type KiloPassReferralRewardStatusKind,
  type KiloPassTierValue,
  normalizeKiloPassReferralRewardStatus,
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

const ELIGIBILITY_COPY_KEYS = {
  'no-pass': {
    title: 'kiloPass.referrals.eligibilityNoPassTitle',
    description: 'kiloPass.referrals.eligibilityNoPassDescription',
  },
  yearly: {
    title: 'kiloPass.referrals.eligibilityYearlyTitle',
    description: 'kiloPass.referrals.eligibilityYearlyDescription',
  },
  'paused-or-canceling': {
    title: 'kiloPass.referrals.eligibilityPausedTitle',
    description: 'kiloPass.referrals.eligibilityPausedDescription',
  },
  inactive: {
    title: 'kiloPass.referrals.eligibilityInactiveTitle',
    description: 'kiloPass.referrals.eligibilityInactiveDescription',
  },
  'active-monthly': {
    title: 'kiloPass.referrals.eligibilityActiveTitle',
    description: 'kiloPass.referrals.eligibilityActiveDescription',
  },
} as const satisfies Record<
  KiloPassReferralEligibilityKind,
  { title: string; description: string }
>;

const REWARD_STATUS_PRESENTATIONS = {
  applied: { label: 'kiloPass.referrals.statusApplied', tone: 'good' },
  pending: { label: 'kiloPass.referrals.statusPending', tone: 'warn' },
  expired: { label: 'kiloPass.referrals.statusExpired', tone: 'muted' },
  canceled: { label: 'kiloPass.referrals.statusCanceled', tone: 'muted' },
  reversed: { label: 'kiloPass.referrals.statusReversed', tone: 'danger' },
  review_required: { label: 'kiloPass.referrals.statusReviewRequired', tone: 'warn' },
} as const satisfies Record<
  KiloPassReferralRewardStatusKind,
  { label: string; tone: KiloPassReferralRewardStatusTone }
>;

const ROLE_LABEL_KEYS = {
  referrer: 'kiloPass.referrals.roleReferrer',
  referee: 'kiloPass.referrals.roleReferee',
} as const satisfies Record<KiloPassReferralBeneficiaryRoleValue, string>;

/**
 * Guidance for how a referral reward is consumed, without any purchase,
 * checkout, or web billing action: the mobile app sells no pass and links to no
 * web billing surface.
 */
export function getKiloPassReferralEligibilityPresentation(
  subscriptionContext: KiloPassReferralSubscriptionContext
): KiloPassReferralEligibilityPresentation {
  const kind = classifyKiloPassReferralEligibility(subscriptionContext);
  const copy = ELIGIBILITY_COPY_KEYS[kind];
  return {
    kind,
    title: i18n.t(copy.title),
    description: i18n.t(copy.description),
  };
}

/** Whether the account has reached its referrer reward cap. */
export function isReferrerCapReached(
  referrerCap: KiloPassReferralRewardSummary['referrerCap']
): boolean {
  return isKiloPassReferralCapReached(referrerCap);
}

export function getKiloPassReferralRewardStatusPresentation(
  status: KiloPassReferralReward['status']
): KiloPassReferralRewardStatusPresentation {
  const presentation = REWARD_STATUS_PRESENTATIONS[normalizeKiloPassReferralRewardStatus(status)];
  return { label: i18n.t(presentation.label), tone: presentation.tone };
}

export function getKiloPassReferralRoleLabel(role: KiloPassReferralReward['role']): string {
  return i18n.t(ROLE_LABEL_KEYS[role]);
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
