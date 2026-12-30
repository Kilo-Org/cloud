import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import {
  formatKiloPassReferralUsd,
  type KiloPassReferralRewardSummary,
} from '@/lib/kilo-pass/referrals';

import KiloPassReferralsRoute from './kilo-pass-referrals';

const mockRouter = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), back: vi.fn() }));
const mocks = vi.hoisted(() => ({
  summary: {
    data: undefined as unknown,
    isPending: false,
    refetch: vi.fn(),
  },
}));

vi.mock('expo-router', () => ({ useRouter: () => mockRouter }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' }, View: 'View' }));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => mocks.summary,
}));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({ UserPlus: 'UserPlus' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/section-header-skeleton', () => ({
  SectionHeaderSkeleton: 'SectionHeaderSkeleton',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/form-sheet', () => ({
  modalSheetSurfaceClass: () => 'bg-background dark:bg-card',
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    kiloPass: {
      getReferralRewardSummary: { queryOptions: () => ({ key: 'referral-summary' }) },
    },
  }),
}));

type SubscriptionContext = NonNullable<KiloPassReferralRewardSummary['subscriptionContext']>;
type ReferralReward = KiloPassReferralRewardSummary['rewards'][number];

function summary(
  overrides: Partial<KiloPassReferralRewardSummary> = {}
): KiloPassReferralRewardSummary {
  const reward: ReferralReward = {
    id: 'reward-1',
    role: 'referrer' as ReferralReward['role'],
    status: 'applied' as ReferralReward['status'],
    rewardAmountUsd: 24.5,
    earnedAt: '2026-10-05T12:00:00.000Z',
    appliedAt: '2026-11-05T12:00:00.000Z',
    expiresAt: null,
    sourceTier: 'tier_49',
    reviewReason: null,
  };
  return {
    subscriptionContext: {
      status: 'active',
      cadence: 'monthly' as SubscriptionContext['cadence'],
      cancelAtPeriodEnd: false,
    },
    totals: {
      totalRewards: 1,
      pendingRewards: 0,
      appliedRewards: 1,
      totalRewardAmountUsd: 24.5,
      pendingRewardAmountUsd: 0,
      appliedRewardAmountUsd: 24.5,
    },
    referrerCap: {
      grantedRewards: 1,
      limit: 5,
      reached: false,
    },
    rewards: [reward],
    ...overrides,
  };
}

async function renderRoute(): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    holder.current = TestRenderer.create(createElement(KiloPassReferralsRoute));
    await Promise.resolve();
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('Failed to create test renderer');
  }
  return renderer;
}

function allText(renderer: TestRenderer.ReactTestRenderer): string {
  const texts: string[] = [];
  const walk = (instance: TestRenderer.ReactTestInstance): void => {
    for (const child of instance.children) {
      if (typeof child === 'string') {
        texts.push(child);
      } else if (typeof child === 'number') {
        texts.push(String(child));
      } else {
        walk(child);
      }
    }
  };
  walk(renderer.root);
  return texts.join(' ');
}

function nodesOfType(
  renderer: TestRenderer.ReactTestRenderer,
  type: string
): TestRenderer.ReactTestInstance[] {
  return renderer.root.findAll(node => String(node.type) === type);
}

let mounted: TestRenderer.ReactTestRenderer | undefined = undefined;

beforeEach(() => {
  mocks.summary.data = undefined;
  mocks.summary.isPending = false;
  mocks.summary.refetch.mockClear();
  mockRouter.back.mockClear();
  mockRouter.push.mockClear();
});

afterEach(() => {
  const renderer = mounted;
  mounted = undefined;
  if (renderer) {
    act(() => {
      renderer.unmount();
    });
  }
});

describe('KiloPassReferralsRoute', () => {
  it('shows the loading skeleton while the referral summary is pending', async () => {
    mocks.summary.isPending = true;
    const renderer = await renderRoute();
    mounted = renderer;
    const scroll = nodesOfType(renderer, 'DetailScreenScrollView')[0];
    expect(scroll?.props.accessibilityLabel).toBe(i18n.t('kiloPass.referrals.loadingLabel'));
    expect(nodesOfType(renderer, 'Skeleton').length).toBeGreaterThan(0);
  });

  it('shows the error state and retries the query', async () => {
    const renderer = await renderRoute();
    mounted = renderer;
    expect(allText(renderer)).toContain(i18n.t('kiloPass.referrals.errorTitle'));
    const retry = nodesOfType(renderer, 'Button')[0];
    expect(retry?.props.accessibilityLabel).toBe(i18n.t('common.retry'));
    if (!retry) {
      throw new Error('Expected retry button');
    }
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(mocks.summary.refetch).toHaveBeenCalledTimes(1);
  });

  it('shows eligibility, totals, and an empty history state without rewards', async () => {
    mocks.summary.data = summary({
      subscriptionContext: null,
      totals: {
        totalRewards: 0,
        pendingRewards: 0,
        appliedRewards: 0,
        totalRewardAmountUsd: 0,
        pendingRewardAmountUsd: 0,
        appliedRewardAmountUsd: 0,
      },
      rewards: [],
    });
    const renderer = await renderRoute();
    mounted = renderer;
    expect(allText(renderer)).toContain(i18n.t('kiloPass.referrals.eligibilityNoPassTitle'));
    const empty = nodesOfType(renderer, 'EmptyState')[0];
    expect(empty?.props.title).toBe(i18n.t('kiloPass.referrals.noRewardsTitle'));
    expect(nodesOfType(renderer, 'KvRow').some(row => row.props.value === '0')).toBe(true);
  });

  it('shows reward history with status, amount, and dates in the happy state', async () => {
    mocks.summary.data = summary();
    const renderer = await renderRoute();
    mounted = renderer;
    expect(allText(renderer)).toContain(i18n.t('kiloPass.referrals.eligibilityActiveTitle'));
    const rows = nodesOfType(renderer, 'KvRow');
    const rewardRow = rows.find(
      row => row.props.label === i18n.t('kiloPass.referrals.roleReferrer')
    );
    expect(rewardRow?.props.value).toBe(isolateLtrBidiText('$24.50'));
    const bonusLabels = [
      i18n.t('kiloPass.referrals.totalBonusValue'),
      i18n.t('kiloPass.referrals.pendingBonusValue'),
      i18n.t('kiloPass.referrals.appliedBonusValue'),
    ];
    const bonusRows = rows.filter(row => {
      const label: unknown = row.props.label;
      return typeof label === 'string' && bonusLabels.includes(label);
    });
    expect(bonusRows).toHaveLength(bonusLabels.length);
    expect(bonusRows.every(row => row.props.valueDirection === 'ltr')).toBe(true);
    expect(rewardRow?.props.valueStatus).toEqual({
      label: ` · ${i18n.t('kiloPass.referrals.statusApplied')}`,
      tone: 'good',
    });
    expect(rewardRow?.props.caption).toContain('Nov 5, 2026');
    expect(allText(renderer)).not.toContain(i18n.t('kiloPass.referrals.referrerCapReachedTitle'));
  });

  it('calls router.back once when the sheet close control finishes', async () => {
    mocks.summary.data = summary();
    const renderer = await renderRoute();
    mounted = renderer;
    const header = nodesOfType(renderer, 'SheetHeader')[0];
    expect(header).toBeDefined();
    if (!header) {
      throw new Error('Expected sheet header');
    }
    act(() => {
      (header.props.onDone as () => void)();
    });
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
  });

  it('maps each summary row to its own distinct totals and referrer cap fields', async () => {
    mocks.summary.data = summary({
      totals: {
        totalRewards: 7,
        pendingRewards: 3,
        appliedRewards: 4,
        totalRewardAmountUsd: 120.5,
        pendingRewardAmountUsd: 45.25,
        appliedRewardAmountUsd: 75.25,
      },
      referrerCap: {
        grantedRewards: 6,
        limit: 9,
        reached: false,
      },
    });
    const renderer = await renderRoute();
    mounted = renderer;
    const rows = nodesOfType(renderer, 'KvRow');
    const valueByLabel = new Map<unknown, unknown>();
    for (const row of rows) {
      valueByLabel.set(row.props.label, row.props.value);
    }

    expect(valueByLabel.get(i18n.t('kiloPass.referrals.totalRewards'))).toBe('7');
    expect(valueByLabel.get(i18n.t('kiloPass.referrals.pendingRewards'))).toBe('3');
    expect(valueByLabel.get(i18n.t('kiloPass.referrals.appliedRewards'))).toBe('4');
    expect(valueByLabel.get(i18n.t('kiloPass.referrals.totalBonusValue'))).toBe(
      formatKiloPassReferralUsd(120.5)
    );
    expect(valueByLabel.get(i18n.t('kiloPass.referrals.pendingBonusValue'))).toBe(
      formatKiloPassReferralUsd(45.25)
    );
    expect(valueByLabel.get(i18n.t('kiloPass.referrals.appliedBonusValue'))).toBe(
      formatKiloPassReferralUsd(75.25)
    );
    expect(valueByLabel.get(i18n.t('kiloPass.referrals.referrerRewardsGranted'))).toBe(
      i18n.t('kiloPass.referrals.referrerRewardsGrantedValue', { granted: 6, limit: 9 })
    );

    const bonusLabels = [
      i18n.t('kiloPass.referrals.totalBonusValue'),
      i18n.t('kiloPass.referrals.pendingBonusValue'),
      i18n.t('kiloPass.referrals.appliedBonusValue'),
    ];
    const bonusRows = rows.filter(row => {
      const label: unknown = row.props.label;
      return typeof label === 'string' && bonusLabels.includes(label);
    });
    expect(bonusRows).toHaveLength(bonusLabels.length);
    expect(bonusRows.every(row => row.props.valueDirection === 'ltr')).toBe(true);
  });

  it('renders expires, review-required, and earned fallback reward timing captions', async () => {
    const baseReward: ReferralReward = {
      id: 'reward-expires',
      role: 'referrer' as ReferralReward['role'],
      status: 'review_required' as ReferralReward['status'],
      rewardAmountUsd: 10,
      earnedAt: '2026-10-05T12:00:00.000Z',
      appliedAt: null,
      expiresAt: '2026-12-05T12:00:00.000Z',
      sourceTier: 'tier_49',
      reviewReason: null,
    };
    mocks.summary.data = summary({
      rewards: [
        baseReward,
        {
          ...baseReward,
          id: 'reward-review',
          status: 'review_required' as ReferralReward['status'],
          expiresAt: null,
        },
        {
          ...baseReward,
          id: 'reward-earned',
          status: 'earned' as ReferralReward['status'],
          expiresAt: null,
        },
      ],
    });
    const renderer = await renderRoute();
    mounted = renderer;
    const captions = nodesOfType(renderer, 'KvRow')
      .map(row => row.props.caption)
      .filter((caption): caption is string => typeof caption === 'string');

    expect(captions).toHaveLength(3);
    expect(captions[0]).toContain(
      i18n.t('kiloPass.referrals.rewardExpires', { date: 'Dec 5, 2026' })
    );
    expect(captions[0]).not.toContain(i18n.t('kiloPass.referrals.rewardReviewRequired'));
    expect(captions[1]).toContain(i18n.t('kiloPass.referrals.rewardReviewRequired'));
    expect(captions[2]).toContain(
      i18n.t('kiloPass.referrals.rewardEarned', { date: 'Oct 5, 2026' })
    );
  });

  it('shows the referrer cap reached banner when the cap is reached', async () => {
    mocks.summary.data = summary({
      referrerCap: {
        grantedRewards: 5,
        limit: 5,
        reached: true,
      },
    });
    const renderer = await renderRoute();
    mounted = renderer;
    expect(allText(renderer)).toContain(i18n.t('kiloPass.referrals.referrerCapReachedTitle'));
    expect(allText(renderer)).toContain(
      i18n.t('kiloPass.referrals.referrerCapReachedDescription', { granted: 5, limit: 5 })
    );
    const capRow = nodesOfType(renderer, 'KvRow').find(
      row => row.props.label === i18n.t('kiloPass.referrals.referrerRewardsGranted')
    );
    expect(capRow?.props.value).toBe('5 of 5');
  });
});
