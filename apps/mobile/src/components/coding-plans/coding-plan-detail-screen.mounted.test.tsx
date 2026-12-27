import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  type CodingPlanBillingHistoryState,
  type CodingPlanDetail,
  type CodingPlanDetailState,
  type CodingPlanUsage,
  type CodingPlanUsageState,
} from '@/lib/billing/coding-plans';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { CodingPlanDetailView } from './coding-plan-detail-screen';
import { formatTimestamp, subscription, texts } from './coding-plans-screen.test-helpers';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  useAnimatedStyle: (factory: () => object) => factory(),
  useSharedValue: (value: number) => ({ value }),
}));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: ({ message, tone }: { message: string | null; tone?: string }) =>
    message === null
      ? null
      : createElement('AccessibleStatus', { message, tone }, createElement('Text', null, message)),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({ Gauge: 'Gauge' }));
vi.mock('@/components/ui/kv-row', () => ({
  KvRow: (props: { label: string; value: string; trailing?: ReactNode }) =>
    createElement(
      'KvRow',
      props,
      createElement('Text', null, props.label),
      createElement('Text', null, props.value),
      props.trailing ?? null
    ),
}));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({
  Section: ({ label, children }: { label?: string; children?: ReactNode }) =>
    createElement(
      'Section',
      { label },
      label === undefined ? null : createElement('Text', null, label),
      children
    ),
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: 'muted' }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => 'online',
}));
vi.mock('@/lib/trpc', () => ({ useTRPC: () => ({ codingPlans: {} }) }));
vi.mock('@/lib/trpc-error', () => ({ isRetryableTrpcError: () => true }));
vi.mock('@/lib/organization-invoice-error-variant', () => ({
  selectInvoiceErrorVariant: () => 'neutral',
}));

const SUBSCRIPTION: CodingPlanDetail = subscription({
  id: '00000000-0000-4000-8000-000000000001',
});

function usage(remainingPercentances: readonly number[]): CodingPlanUsage {
  return {
    schemaVersion: 1,
    fetchedAt: '2026-01-15T12:00:00.000Z',
    subscription: {
      id: SUBSCRIPTION.id,
      planId: 'minimax-token-plan-plus',
      planName: SUBSCRIPTION.planName,
      providerId: 'minimax',
      providerName: SUBSCRIPTION.providerName,
      windows: remainingPercentances.map((remainingPercent, index) => ({
        id: `window-${index}`,
        remainingPercent,
        resetsAt: '2026-01-16T00:00:00.000Z',
        period: { unit: 'day', value: 1 },
      })),
    },
  };
}

type ViewProps = {
  detailState?: CodingPlanDetailState;
  errorVariant?: 'neutral' | 'not-found';
  isPermanentError?: boolean;
  isRetryingDetail?: boolean;
  onRetryDetail?: () => void;
  usageState?: CodingPlanUsageState;
  usageRetryable?: boolean;
  isRetryingUsage?: boolean;
  onRetryUsage?: () => void;
  billingState?: CodingPlanBillingHistoryState;
  billingRetryable?: boolean;
  onRetryBilling?: () => void;
  onLoadMoreBilling?: () => void;
};

async function renderView(props: ViewProps = {}) {
  const onRetryDetail = props.onRetryDetail ?? vi.fn<() => void>();
  const onRetryUsage = props.onRetryUsage ?? vi.fn<() => void>();
  const onRetryBilling = props.onRetryBilling ?? vi.fn<() => void>();
  const onLoadMoreBilling = props.onLoadMoreBilling ?? vi.fn<() => void>();
  const result = await renderWithProviders(
    createElement(CodingPlanDetailView, {
      detailState: props.detailState ?? { kind: 'ready', subscription: SUBSCRIPTION },
      errorVariant: props.errorVariant ?? 'neutral',
      isPermanentError: props.isPermanentError ?? false,
      isRetryingDetail: props.isRetryingDetail ?? false,
      onRetryDetail,
      usageState: props.usageState ?? {
        kind: 'windows',
        windows: usage([75]).subscription.windows,
      },
      usageRetryable: props.usageRetryable ?? true,
      isRetryingUsage: props.isRetryingUsage ?? false,
      onRetryUsage,
      billingState: props.billingState ?? { kind: 'empty', hasMore: false },
      billingRetryable: props.billingRetryable ?? true,
      onRetryBilling,
      onLoadMoreBilling,
    })
  );
  return { ...result, onRetryDetail, onRetryUsage, onRetryBilling, onLoadMoreBilling };
}

function classNames(renderer: Awaited<ReturnType<typeof renderView>>['renderer']): string {
  return renderer.root
    .findAll(node => typeof node.type === 'string')
    .map(node => String(node.props.className ?? ''))
    .join(' ');
}

describe('CodingPlanDetailView', () => {
  it('renders skeleton placeholders while the plan detail loads', async () => {
    const { renderer, unmount } = await renderView({
      detailState: { kind: 'loading' },
      usageState: { kind: 'loading' },
      billingState: { kind: 'loading' },
    });

    expect(renderer.root.findAllByType('Skeleton').length).toBeGreaterThan(0);
    expect(renderer.root.findAllByType('RowSkeleton').length).toBeGreaterThan(0);
    expect(renderer.root.findAllByType('QueryError')).toHaveLength(0);
    unmount();
  });

  it('renders the detail error state with retry unless the failure is permanent', async () => {
    const onRetryDetail = vi.fn<() => void>();
    const retryable = await renderView({
      detailState: { kind: 'error' },
      errorVariant: 'neutral',
      onRetryDetail,
    });
    const error = retryable.renderer.root.findByType('QueryError');
    expect(error.props.variant).toBe('neutral');
    expect(error.props.onRetry).toBe(onRetryDetail);
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(onRetryDetail).toHaveBeenCalledTimes(1);
    retryable.unmount();

    const permanent = await renderView({
      detailState: { kind: 'error' },
      errorVariant: 'not-found',
      isPermanentError: true,
    });
    expect(permanent.renderer.root.findByType('QueryError').props.onRetry).toBeUndefined();
    permanent.unmount();
  });

  it('renders the read-only summary, quota, API key status, and billing history', async () => {
    const onLoadMoreBilling = vi.fn<() => void>();
    const { renderer, unmount } = await renderView({
      usageState: { kind: 'windows', windows: usage([75]).subscription.windows },
      billingState: {
        kind: 'entries',
        entries: [
          {
            kind: 'credits',
            id: 'billing-1',
            date: '2026-01-01T12:00:00.000Z',
            amountMicrodollars: 20_000_000,
            description: 'Coding plan renewal',
          },
        ],
        hasMore: true,
        isLoadingMore: false,
        isLoadMoreError: false,
      },
      onLoadMoreBilling,
    });

    const rendered = texts(renderer);
    expect(rendered).toContain('MiniMax Token Plan Plus');
    expect(rendered).toContain('MiniMax via Kilo Gateway');
    expect(rendered).toContain(i18n.t('kiloPass.statusActive'));
    expect(rendered).toContain(i18n.t('codingPlans.priceMonthly', { amount: '$20' }));
    expect(rendered).toContain(i18n.t('profile.credits'));
    expect(rendered).toContain('1-day window');
    expect(rendered).toContain('75%');
    expect(rendered).toContain(i18n.t('common.remaining'));
    expect(rendered).toContain(`${i18n.t('agentChat.contextUsage.used')} 25%`);
    expect(rendered).toContain(
      i18n.t('codingPlans.quotaResetsAt', {
        date: formatTimestamp('2026-01-16T00:00:00.000Z'),
      })
    );
    expect(rendered).toContain(
      i18n.t('codingPlans.apiKeySetupConfigured', { providerName: 'MiniMax' })
    );
    expect(rendered).toContain('Coding plan renewal');
    expect(rendered).toContain('$20');
    expect(rendered).toContain(formatTimestamp('2026-01-01T12:00:00.000Z'));

    const progress = renderer.root
      .findAll(node => node.props.accessibilityRole === 'progressbar')
      .at(0);
    expect(progress?.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 25 });

    const loadMore = renderer.root.findByType('Button');
    expect(loadMore.props.accessibilityLabel).toBe(i18n.t('common.loadMore'));
    act(() => {
      (loadMore.props.onPress as () => void)();
    });
    expect(onLoadMoreBilling).toHaveBeenCalledTimes(1);
    expect(rendered.join(' ')).not.toMatch(
      /buy|purchase|checkout|cancel subscription|manage on web/i
    );
    unmount();
  });

  it('emphasizes a window at exactly 10 percent remaining as low quota', async () => {
    const { renderer, unmount } = await renderView({
      usageState: { kind: 'windows', windows: usage([10, 11]).subscription.windows },
    });

    const rendered = texts(renderer);
    expect(rendered).toContain('10%');
    expect(rendered).toContain(i18n.t('codingPlans.quotaLow'));
    expect(renderer.root.findAllByType('AccessibleStatus').map(node => node.props.message)).toEqual(
      [i18n.t('codingPlans.quotaLow')]
    );
    expect(
      renderer.root
        .findAll(node => node.props.accessibilityRole === 'progressbar')
        .map(node => node.props.accessibilityValue)
    ).toEqual([
      { min: 0, max: 100, now: 90 },
      { min: 0, max: 100, now: 89 },
    ]);
    expect(classNames(renderer)).toContain('bg-destructive');
    expect(classNames(renderer)).toContain('text-destructive');
    unmount();
  });

  it('renders quota empty and error states with the retry callback', async () => {
    const empty = await renderView({ usageState: { kind: 'empty' } });
    expect(texts(empty.renderer)).toContain(i18n.t('codingPlans.quotaEmpty'));
    empty.unmount();

    const onRetryUsage = vi.fn<() => void>();
    const failed = await renderView({
      usageState: { kind: 'error' },
      onRetryUsage,
      billingState: { kind: 'empty', hasMore: false },
    });
    expect(texts(failed.renderer)).toContain(i18n.t('codingPlans.quotaUnavailable'));
    const retry = failed.renderer.root.findByType('Button');
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(onRetryUsage).toHaveBeenCalledTimes(1);
    failed.unmount();
  });
});
