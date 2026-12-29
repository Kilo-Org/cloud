import {
  isKiloPassSubscriptionEndedStatus,
  KILO_PASS_TIER_CONFIG,
  KiloPassCadence,
  type KiloPassTierValue,
} from '@kilocode/app-shared/commerce';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { i18n } from '@/i18n';
import { formatDate, formatNumber, formatPrefixedMoney, UNMEASURED_VALUE } from '@/lib/format';
import { kiloPassTierLabel } from '@/lib/kilo-pass/state';
import { parseTimestamp } from '@/lib/utils';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

export type KiloPassReferralSummary = RouterOutputs['kiloPass']['getReferralRewardSummary'];
type KiloPassReferralReward = KiloPassReferralSummary['rewards'][number];

type KiloPassReferralSubscriptionContext = KiloPassReferralSummary['subscriptionContext'];

type KiloPassReferralEligibility = {
  kind: 'no-subscription' | 'yearly' | 'canceling-or-paused' | 'inactive' | 'ready';
  title: string;
  description: string;
  details: string | null;
};

export type KiloPassReferralCapProgress = {
  grantedRewards: number;
  limit: number;
  reached: boolean;
  ratio: number;
  percent: number;
  segments: number;
  segmentCount: number;
};

type KiloPassReferralTotalTile = {
  id: 'total' | 'pending' | 'applied' | 'totalAmount' | 'pendingAmount' | 'appliedAmount';
  label: string;
  value: string;
};

type KiloPassReferralStatusTone = 'good' | 'warn' | 'muted' | 'danger';

type KiloPassReferralStatusPresentation = {
  label: string;
  tone: KiloPassReferralStatusTone;
};

export type KiloPassReferralRewardPresentation = {
  id: string;
  roleLabel: string;
  tierLabel: string;
  statusLabel: string;
  statusTone: KiloPassReferralStatusTone;
  amountLabel: string;
  earnedLabel: string;
  detailLabel: string | null;
};

type KiloPassReferralScreenState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; summary: KiloPassReferralSummary };

function formatReferralDate(iso: string | null | undefined): string | null {
  if (!iso) {
    return null;
  }
  const date = parseTimestamp(iso);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return formatDate(date, i18n.language, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export function getKiloPassReferralEligibility(
  subscriptionContext: KiloPassReferralSubscriptionContext
): KiloPassReferralEligibility {
  if (!subscriptionContext || isKiloPassSubscriptionEndedStatus(subscriptionContext.status)) {
    return {
      kind: 'no-subscription',
      title: i18n.t('kiloPass.referrals.eligibilityNoSubscriptionTitle'),
      description: i18n.t('kiloPass.referrals.eligibilityNoSubscriptionDescription'),
      details: i18n.t('kiloPass.referrals.eligibilityNoSubscriptionDetails'),
    };
  }

  if (subscriptionContext.cadence === KiloPassCadence.Yearly) {
    return {
      kind: 'yearly',
      title: i18n.t('kiloPass.referrals.eligibilityYearlyTitle'),
      description: i18n.t('kiloPass.referrals.eligibilityYearlyDescription'),
      details: null,
    };
  }

  if (subscriptionContext.cancelAtPeriodEnd || subscriptionContext.status === 'paused') {
    return {
      kind: 'canceling-or-paused',
      title: i18n.t('kiloPass.referrals.eligibilityCancelingTitle'),
      description: i18n.t('kiloPass.referrals.eligibilityCancelingDescription'),
      details: null,
    };
  }

  if (subscriptionContext.status !== 'active') {
    return {
      kind: 'inactive',
      title: i18n.t('kiloPass.referrals.eligibilityInactiveTitle'),
      description: i18n.t('kiloPass.referrals.eligibilityInactiveDescription'),
      details: null,
    };
  }

  return {
    kind: 'ready',
    title: i18n.t('kiloPass.referrals.eligibilityReadyTitle'),
    description: i18n.t('kiloPass.referrals.eligibilityReadyDescription'),
    details: null,
  };
}

export function getKiloPassReferralCapProgress(
  referrerCap: KiloPassReferralSummary['referrerCap']
): KiloPassReferralCapProgress {
  const grantedRewards = Math.max(0, referrerCap.grantedRewards);
  const limit = Math.max(0, referrerCap.limit);
  let ratio = 0;
  if (limit > 0) {
    ratio = Math.min(1, grantedRewards / limit);
  } else if (referrerCap.reached) {
    ratio = 1;
  }
  const reached = referrerCap.reached || (limit > 0 && grantedRewards >= limit);
  const segmentCount = limit > 0 ? limit : 1;
  let segments = 0;
  if (limit > 0) {
    segments = Math.min(grantedRewards, limit);
  } else if (reached) {
    segments = 1;
  }
  return {
    grantedRewards,
    limit,
    reached,
    ratio,
    percent: Math.round(ratio * 100),
    segments,
    segmentCount,
  };
}

function getReferralRoleLabel(role: KiloPassReferralReward['role']): string {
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

function getReferralTierLabel(sourceTier: string | null): string {
  if (sourceTier && Object.hasOwn(KILO_PASS_TIER_CONFIG, sourceTier)) {
    return i18n.t('kiloPass.referrals.tierLabel', {
      tier: kiloPassTierLabel(sourceTier as KiloPassTierValue),
    });
  }
  return i18n.t('kiloPass.referrals.tierFallback');
}

function getReferralStatusPresentation(
  status: KiloPassReferralReward['status']
): KiloPassReferralStatusPresentation {
  switch (status) {
    case 'applied': {
      return { tone: 'good', label: i18n.t('kiloPass.referrals.statusApplied') };
    }
    case 'earned':
    case 'pending': {
      return { tone: 'warn', label: i18n.t('kiloPass.referrals.statusPending') };
    }
    case 'expired': {
      return { tone: 'muted', label: i18n.t('kiloPass.referrals.statusExpired') };
    }
    case 'canceled': {
      return { tone: 'muted', label: i18n.t('kiloPass.referrals.statusCanceled') };
    }
    case 'reversed': {
      return { tone: 'danger', label: i18n.t('kiloPass.referrals.statusReversed') };
    }
    case 'review_required': {
      return { tone: 'warn', label: i18n.t('kiloPass.referrals.statusNeedsReview') };
    }
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

function getReferralDetailLabel(reward: KiloPassReferralReward): string | null {
  const appliedAt = formatReferralDate(reward.appliedAt);
  if (appliedAt) {
    return i18n.t('kiloPass.referrals.appliedOn', { date: appliedAt });
  }
  const expiresAt = formatReferralDate(reward.expiresAt);
  if (expiresAt) {
    return i18n.t('kiloPass.referrals.expiresOn', { date: expiresAt });
  }
  if (reward.status === 'review_required') {
    return i18n.t('kiloPass.referrals.reviewRequired');
  }
  if (reward.status === 'pending' || reward.status === 'earned') {
    return i18n.t('kiloPass.referrals.pendingHint');
  }
  return null;
}

export function getKiloPassReferralRewardPresentation(
  reward: KiloPassReferralReward
): KiloPassReferralRewardPresentation {
  const status = getReferralStatusPresentation(reward.status);
  const earnedAt = formatReferralDate(reward.earnedAt) ?? UNMEASURED_VALUE;
  return {
    id: reward.id,
    roleLabel: getReferralRoleLabel(reward.role),
    tierLabel: getReferralTierLabel(reward.sourceTier),
    statusLabel: status.label,
    statusTone: status.tone,
    amountLabel: formatPrefixedMoney(reward.rewardAmountUsd, i18n.language),
    earnedLabel: i18n.t('kiloPass.referrals.earnedOn', { date: earnedAt }),
    detailLabel: getReferralDetailLabel(reward),
  };
}

export function getKiloPassReferralTotalTiles(
  summary: KiloPassReferralSummary
): KiloPassReferralTotalTile[] {
  const totals = summary.totals;
  return [
    {
      id: 'total',
      label: i18n.t('kiloPass.referrals.totalRewards'),
      value: formatNumber(totals.totalRewards, i18n.language),
    },
    {
      id: 'pending',
      label: i18n.t('kiloPass.referrals.pendingRewards'),
      value: formatNumber(totals.pendingRewards, i18n.language),
    },
    {
      id: 'applied',
      label: i18n.t('kiloPass.referrals.appliedRewards'),
      value: formatNumber(totals.appliedRewards, i18n.language),
    },
    {
      id: 'totalAmount',
      label: i18n.t('kiloPass.referrals.totalRewardAmount'),
      value: formatPrefixedMoney(totals.totalRewardAmountUsd, i18n.language),
    },
    {
      id: 'pendingAmount',
      label: i18n.t('kiloPass.referrals.pendingRewardAmount'),
      value: formatPrefixedMoney(totals.pendingRewardAmountUsd, i18n.language),
    },
    {
      id: 'appliedAmount',
      label: i18n.t('kiloPass.referrals.appliedRewardAmount'),
      value: formatPrefixedMoney(totals.appliedRewardAmountUsd, i18n.language),
    },
  ];
}

export function getKiloPassReferralScreenState(params: {
  summary: KiloPassReferralSummary | null | undefined;
  isError: boolean;
  isPending: boolean;
}): KiloPassReferralScreenState {
  if (params.summary) {
    return { kind: 'ready', summary: params.summary };
  }
  if (params.isError) {
    return { kind: 'error' };
  }
  if (params.isPending) {
    return { kind: 'loading' };
  }
  return { kind: 'error' };
}
