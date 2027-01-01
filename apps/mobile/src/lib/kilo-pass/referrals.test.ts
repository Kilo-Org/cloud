import { KiloPassCadence } from '@kilocode/app-shared/commerce';
import { afterEach, describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import {
  getKiloPassReferralCapProgress,
  getKiloPassReferralEligibility,
  getKiloPassReferralRewardPresentation,
  getKiloPassReferralScreenState,
  getKiloPassReferralTotalTiles,
  type KiloPassReferralSummary,
} from './referrals';

type KiloPassReferralReward = KiloPassReferralSummary['rewards'][number];

function reward(overrides: Partial<KiloPassReferralReward> = {}): KiloPassReferralReward {
  return {
    id: 'reward-1',
    role: 'referrer',
    status: 'applied',
    rewardAmountUsd: 24.5,
    earnedAt: '2026-11-05T12:00:00.000Z',
    appliedAt: '2026-12-05T12:00:00.000Z',
    expiresAt: null,
    sourceTier: 'tier_49',
    reviewReason: null,
    ...overrides,
  };
}

function summary(overrides: Partial<KiloPassReferralSummary> = {}): KiloPassReferralSummary {
  return {
    subscriptionContext: {
      status: 'active',
      cadence: KiloPassCadence.Monthly,
      cancelAtPeriodEnd: false,
    },
    totals: {
      totalRewards: 0,
      pendingRewards: 0,
      appliedRewards: 0,
      totalRewardAmountUsd: 0,
      pendingRewardAmountUsd: 0,
      appliedRewardAmountUsd: 0,
    },
    referrerCap: { grantedRewards: 0, limit: 5, reached: false },
    rewards: [],
    ...overrides,
  };
}

afterEach(async () => {
  await i18n.changeLanguage('en');
});

describe('getKiloPassReferralEligibility', () => {
  it('treats a missing subscription as unable to consume rewards yet', () => {
    const eligibility = getKiloPassReferralEligibility(null);
    expect(eligibility.kind).toBe('no-subscription');
    expect(eligibility.title).toBe(i18n.t('kiloPass.referrals.eligibilityNoSubscriptionTitle'));
    expect(eligibility.details).toBe(i18n.t('kiloPass.referrals.eligibilityNoSubscriptionDetails'));
  });

  it('treats an ended subscription as unable to consume rewards', () => {
    const eligibility = getKiloPassReferralEligibility({
      status: 'canceled',
      cadence: KiloPassCadence.Monthly,
      cancelAtPeriodEnd: false,
    });
    expect(eligibility.kind).toBe('no-subscription');
  });

  it('explains that a yearly subscription cannot consume reward', () => {
    const eligibility = getKiloPassReferralEligibility({
      status: 'active',
      cadence: KiloPassCadence.Yearly,
      cancelAtPeriodEnd: false,
    });
    expect(eligibility.kind).toBe('yearly');
    expect(eligibility.title).toBe(i18n.t('kiloPass.referrals.eligibilityYearlyTitle'));
  });

  it('explains a canceling or paused subscription', () => {
    expect(
      getKiloPassReferralEligibility({
        status: 'active',
        cadence: KiloPassCadence.Monthly,
        cancelAtPeriodEnd: true,
      }).kind
    ).toBe('canceling-or-paused');
    expect(
      getKiloPassReferralEligibility({
        status: 'paused',
        cadence: KiloPassCadence.Monthly,
        cancelAtPeriodEnd: false,
      }).kind
    ).toBe('canceling-or-paused');
  });

  it('explains a non-active monthly subscription', () => {
    const eligibility = getKiloPassReferralEligibility({
      status: 'past_due',
      cadence: KiloPassCadence.Monthly,
      cancelAtPeriodEnd: false,
    });
    expect(eligibility.kind).toBe('inactive');
    expect(eligibility.title).toBe(i18n.t('kiloPass.referrals.eligibilityInactiveTitle'));
  });

  it('marks an active monthly subscription as ready', () => {
    const eligibility = getKiloPassReferralEligibility({
      status: 'active',
      cadence: KiloPassCadence.Monthly,
      cancelAtPeriodEnd: false,
    });
    expect(eligibility.kind).toBe('ready');
    expect(eligibility.title).toBe(i18n.t('kiloPass.referrals.eligibilityReadyTitle'));
  });
});

describe('getKiloPassReferralCapProgress', () => {
  it('clamps a partial count to its ratio and reachable segments', () => {
    const progress = getKiloPassReferralCapProgress({
      grantedRewards: 2,
      limit: 5,
      reached: false,
    });
    expect(progress).toMatchObject({
      grantedRewards: 2,
      limit: 5,
      reached: false,
      ratio: 0.4,
      percent: 40,
      segments: 2,
      segmentCount: 5,
    });
  });

  it('clamps an over-limit count to full progress', () => {
    const progress = getKiloPassReferralCapProgress({
      grantedRewards: 8,
      limit: 5,
      reached: false,
    });
    expect(progress).toMatchObject({
      reached: true,
      ratio: 1,
      percent: 100,
      segments: 5,
      segmentCount: 5,
    });
  });

  it('keeps negative grant counts at zero and handles a zero limit', () => {
    expect(
      getKiloPassReferralCapProgress({ grantedRewards: -2, limit: 5, reached: false })
    ).toMatchObject({
      grantedRewards: 0,
      ratio: 0,
      percent: 0,
      segments: 0,
      segmentCount: 5,
    });
    expect(
      getKiloPassReferralCapProgress({ grantedRewards: 0, limit: 0, reached: false })
    ).toMatchObject({
      ratio: 0,
      percent: 0,
      segments: 0,
      segmentCount: 1,
      reached: false,
    });
    expect(
      getKiloPassReferralCapProgress({ grantedRewards: 1, limit: 0, reached: true })
    ).toMatchObject({
      ratio: 1,
      percent: 100,
      segments: 1,
      segmentCount: 1,
      reached: true,
    });
  });
});

describe('getKiloPassReferralRewardPresentation', () => {
  it('formats an applied reward with its role, tier, status, amount, and dates', () => {
    const presentation = getKiloPassReferralRewardPresentation(reward());
    expect(presentation).toMatchObject({
      id: 'reward-1',
      roleLabel: i18n.t('kiloPass.referrals.roleReferrer'),
      tierLabel: i18n.t('kiloPass.referrals.tierLabel', {
        tier: i18n.t('kiloPass.tierPro'),
      }),
      statusLabel: i18n.t('kiloPass.referrals.statusApplied'),
      statusTone: 'good',
      amountLabel: '$24.50',
      detailLabel: i18n.t('kiloPass.referrals.appliedOn', { date: 'Dec 5, 2026' }),
    });
    expect(presentation.earnedLabel).toContain('Nov 5, 2026');
  });

  it('prefers review hints over dates and expiry over pending hints', () => {
    const expiring = getKiloPassReferralRewardPresentation(
      reward({
        status: 'pending',
        appliedAt: null,
        expiresAt: '2027-06-10T12:00:00.000Z',
        sourceTier: 'tier_19',
      })
    );
    expect(expiring.statusTone).toBe('warn');
    expect(expiring.roleLabel).toBe(i18n.t('kiloPass.referrals.roleReferrer'));
    expect(expiring.detailLabel).toBe(
      i18n.t('kiloPass.referrals.expiresOn', { date: 'Jun 10, 2027' })
    );
    expect(expiring.tierLabel).toBe(
      i18n.t('kiloPass.referrals.tierLabel', { tier: i18n.t('kiloPass.tierStarter') })
    );

    const review = getKiloPassReferralRewardPresentation(
      reward({
        status: 'review_required',
        appliedAt: '2026-12-05T12:00:00.000Z',
        expiresAt: '2027-11-05T12:00:00.000Z',
      })
    );
    expect(review.statusTone).toBe('warn');
    expect(review.detailLabel).toBe(i18n.t('kiloPass.referrals.reviewRequired'));
  });

  it('covers every reward status and the referee role', () => {
    const cases = [
      ['applied', 'statusApplied', 'good'],
      ['earned', 'statusPending', 'warn'],
      ['pending', 'statusPending', 'warn'],
      ['expired', 'statusExpired', 'muted'],
      ['canceled', 'statusCanceled', 'muted'],
      ['reversed', 'statusReversed', 'danger'],
      ['review_required', 'statusNeedsReview', 'warn'],
    ] as const;
    for (const [status, key, tone] of cases) {
      const presentation = getKiloPassReferralRewardPresentation(
        reward({ status, role: 'referee', sourceTier: null, appliedAt: null, expiresAt: null })
      );
      expect(presentation.statusLabel).toBe(i18n.t(`kiloPass.referrals.${key}`));
      expect(presentation.statusTone).toBe(tone);
      expect(presentation.roleLabel).toBe(i18n.t('kiloPass.referrals.roleReferee'));
      expect(presentation.tierLabel).toBe(i18n.t('kiloPass.referrals.tierFallback'));
      let expectedDetail: string | null = null;
      if (status === 'review_required') {
        expectedDetail = i18n.t('kiloPass.referrals.reviewRequired');
      } else if (status === 'pending' || status === 'earned') {
        expectedDetail = i18n.t('kiloPass.referrals.pendingHint');
      }
      expect(presentation.detailLabel).toBe(expectedDetail);
    }
  });
});

describe('getKiloPassReferralTotalTiles', () => {
  it('builds all six count and value tiles from the summary totals', () => {
    const tiles = getKiloPassReferralTotalTiles(
      summary({
        totals: {
          totalRewards: 3,
          pendingRewards: 2,
          appliedRewards: 1,
          totalRewardAmountUsd: 73.5,
          pendingRewardAmountUsd: 49,
          appliedRewardAmountUsd: 24.5,
        },
      })
    );
    expect(tiles.map(tile => tile.id)).toEqual([
      'total',
      'pending',
      'applied',
      'totalAmount',
      'pendingAmount',
      'appliedAmount',
    ]);
    expect(tiles.map(tile => tile.value)).toEqual(['3', '2', '1', '$73.50', '$49.00', '$24.50']);
  });
});

describe('getKiloPassReferralScreenState', () => {
  it('reports loading while pending without data', () => {
    expect(
      getKiloPassReferralScreenState({ summary: undefined, isError: false, isPending: true })
    ).toEqual({ kind: 'loading' });
  });

  it('reports an error for an empty failed query', () => {
    expect(
      getKiloPassReferralScreenState({ summary: undefined, isError: true, isPending: false })
    ).toEqual({ kind: 'error' });
  });

  it('keeps cached summary data during a refetch failure', () => {
    const cached = summary();
    expect(
      getKiloPassReferralScreenState({ summary: cached, isError: true, isPending: false })
    ).toEqual({ kind: 'ready', summary: cached });
  });
});
