import { KiloPassCadence } from '@kilocode/app-shared/commerce';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KiloPassReferralScreen } from '@/components/kilo-pass/kilo-pass-referral-screen';
import { type KiloPassReferralSummary } from '@/lib/kilo-pass/referrals';
import { act, TestRenderer } from '@/test/renderer';

const router = vi.hoisted(() => ({ back: vi.fn(), push: vi.fn() }));

const queryState = vi.hoisted(() => ({
  data: undefined as KiloPassReferralSummary | undefined,
  isError: false,
  isPending: false,
  refetch: vi.fn(),
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  View: 'View',
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1, scale: 2 }),
}));

vi.mock('expo-router', () => ({
  useRouter: () => router,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/i18n', () => ({
  i18n: {
    language: 'en',
    t: (key: string) => key,
  },
  getLanguageSnapshot: () => 'en',
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: queryState.data,
    isError: queryState.isError,
    isPending: queryState.isPending,
    refetch: queryState.refetch,
  }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    kiloPass: {
      getReferralRewardSummary: {
        queryOptions: () => ({ queryKey: ['kiloPass', 'getReferralRewardSummary'] }),
      },
    },
  }),
}));

vi.mock('@/lib/form-sheet', () => ({
  modalSheetSurfaceClass: () => 'bg-background dark:bg-card',
}));

vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({ Sparkles: 'Sparkles' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/section-header-skeleton', () => ({
  SectionHeaderSkeleton: 'SectionHeaderSkeleton',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

const mountedRenderers: TestRenderer.ReactTestRenderer[] = [];

function reward(
  overrides: Partial<KiloPassReferralSummary['rewards'][number]> = {}
): KiloPassReferralSummary['rewards'][number] {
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
      totalRewards: 2,
      pendingRewards: 1,
      appliedRewards: 1,
      totalRewardAmountUsd: 49,
      pendingRewardAmountUsd: 24.5,
      appliedRewardAmountUsd: 24.5,
    },
    referrerCap: { grantedRewards: 2, limit: 5, reached: false },
    rewards: [
      reward(),
      reward({
        id: 'reward-2',
        role: 'referee',
        status: 'pending',
        appliedAt: null,
        expiresAt: '2027-06-10T12:00:00.000Z',
        sourceTier: 'tier_19',
      }),
    ],
    ...overrides,
  };
}

async function renderScreen(): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    holder.current = TestRenderer.create(createElement(KiloPassReferralScreen));
    await Promise.resolve();
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('Failed to create test renderer');
  }
  mountedRenderers.push(renderer);
  return renderer;
}

function nodesOfType(
  renderer: TestRenderer.ReactTestRenderer,
  type: string
): TestRenderer.ReactTestInstance[] {
  return renderer.root.findAll(node => String(node.type) === type);
}

function nodesWithTestIdPrefix(
  renderer: TestRenderer.ReactTestRenderer,
  prefix: string
): TestRenderer.ReactTestInstance[] {
  return renderer.root.findAll(
    node =>
      typeof node.type === 'string' &&
      typeof node.props.testID === 'string' &&
      node.props.testID.startsWith(prefix)
  );
}

function renderedText(renderer: TestRenderer.ReactTestRenderer): string {
  const parts: string[] = [];
  const walk = (node: TestRenderer.ReactTestInstance): void => {
    for (const child of node.children) {
      if (typeof child === 'string') {
        parts.push(child);
      } else if (typeof child === 'number') {
        parts.push(String(child));
      } else {
        walk(child);
      }
    }
  };
  walk(renderer.root);
  return parts.join(' ');
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  queryState.data = undefined;
  queryState.isError = false;
  queryState.isPending = false;
  queryState.refetch.mockClear();
  router.back.mockClear();
  router.push.mockClear();
});

afterEach(() => {
  act(() => {
    for (const renderer of mountedRenderers) {
      renderer.unmount();
    }
  });
  mountedRenderers.length = 0;
});

describe('KiloPassReferralScreen mounted', () => {
  it('renders the loading skeleton while the referral query is pending', async () => {
    queryState.isPending = true;
    const renderer = await renderScreen();

    expect(nodesOfType(renderer, 'Skeleton').length).toBeGreaterThan(0);
    expect(nodesOfType(renderer, 'EmptyState')).toHaveLength(0);
  });

  it('renders the error state and retries the referral query', async () => {
    queryState.isError = true;
    const renderer = await renderScreen();

    expect(nodesOfType(renderer, 'CenteredState')).toHaveLength(1);
    const button = nodesOfType(renderer, 'Button')[0];
    expect(button?.props.accessibilityLabel).toBe('kiloPass.referrals.retryLoading');
    act(() => {
      (button?.props.onPress as (() => void) | undefined)?.();
    });
    expect(queryState.refetch).toHaveBeenCalledTimes(1);
  });

  it('renders the empty history state with the eligibility guidance and six tiles', async () => {
    queryState.data = summary({
      rewards: [],
      referrerCap: { grantedRewards: 0, limit: 5, reached: false },
    });
    const renderer = await renderScreen();

    const empty = nodesOfType(renderer, 'EmptyState');
    expect(empty).toHaveLength(1);
    expect(empty[0]?.props.title).toBe('kiloPass.referrals.historyEmptyTitle');
    expect(nodesWithTestIdPrefix(renderer, 'referral-tile-')).toHaveLength(6);
    expect(nodesWithTestIdPrefix(renderer, 'referral-reward-')).toHaveLength(0);
    const progress = renderer.root.findByProps({ accessibilityRole: 'progressbar' });
    expect(progress.props.accessibilityValue).toEqual({ min: 0, max: 5, now: 0 });
    expect(renderedText(renderer)).toContain('kiloPass.referrals.eligibilityReadyTitle');
    expect(nodesOfType(renderer, 'Button')).toHaveLength(0);
  });

  it('renders eligibility, cap progress, totals, and reward history for the happy state', async () => {
    queryState.data = summary();
    const renderer = await renderScreen();

    expect(nodesWithTestIdPrefix(renderer, 'referral-tile-')).toHaveLength(6);
    expect(nodesWithTestIdPrefix(renderer, 'referral-reward-')).toHaveLength(2);
    const progress = renderer.root.findByProps({ accessibilityRole: 'progressbar' });
    expect(progress.props.accessible).toBe(true);
    expect(progress.props.accessibilityValue).toEqual({ min: 0, max: 5, now: 2 });
    const text = renderedText(renderer);
    expect(text).toContain('kiloPass.referrals.eligibilityReadyTitle');
    expect(text).toContain('kiloPass.referrals.totalRewards');
    expect(text).toContain('kiloPass.referrals.roleReferrer');
    expect(text).not.toContain('kiloPass.referrals.capReachedTitle');
    expect(nodesOfType(renderer, 'Button')).toHaveLength(0);
  });

  it('renders the cap-reached notice and full progress when the referrer cap is reached', async () => {
    queryState.data = summary({
      referrerCap: { grantedRewards: 5, limit: 5, reached: true },
    });
    const renderer = await renderScreen();

    const progress = renderer.root.findByProps({ accessibilityRole: 'progressbar' });
    expect(progress.props.accessibilityValue).toEqual({ min: 0, max: 5, now: 5 });
    expect(renderedText(renderer)).toContain('kiloPass.referrals.capReachedTitle');
  });

  it('renders the no-subscription guidance for an ineligible account', async () => {
    queryState.data = summary({
      subscriptionContext: null,
      rewards: [],
      referrerCap: { grantedRewards: 0, limit: 5, reached: false },
    });
    const renderer = await renderScreen();

    expect(renderedText(renderer)).toContain('kiloPass.referrals.eligibilityNoSubscriptionTitle');
  });
});
