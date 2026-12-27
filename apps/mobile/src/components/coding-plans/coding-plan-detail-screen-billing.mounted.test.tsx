import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  type CodingPlanBillingHistoryState,
  type CodingPlanDetail,
  type CodingPlanDetailState,
  type CodingPlanUsageState,
} from '@/lib/billing/coding-plans';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { CodingPlanDetailScreen, CodingPlanDetailView } from './coding-plan-detail-screen';
import { subscription, texts } from './coding-plans-screen.test-helpers';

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

type ViewProps = {
  detailState?: CodingPlanDetailState;
  usageState?: CodingPlanUsageState;
  billingState?: CodingPlanBillingHistoryState;
  onRetryBilling?: () => void;
  onLoadMoreBilling?: () => void;
};

async function renderView(props: ViewProps = {}) {
  const onRetryBilling = props.onRetryBilling ?? vi.fn<() => void>();
  const onLoadMoreBilling = props.onLoadMoreBilling ?? vi.fn<() => void>();
  const result = await renderWithProviders(
    createElement(CodingPlanDetailView, {
      detailState: props.detailState ?? { kind: 'ready', subscription: SUBSCRIPTION },
      errorVariant: 'neutral',
      isPermanentError: false,
      isRetryingDetail: false,
      onRetryDetail: vi.fn<() => void>(),
      usageState: props.usageState ?? { kind: 'empty' },
      usageRetryable: true,
      isRetryingUsage: false,
      onRetryUsage: vi.fn<() => void>(),
      billingState: props.billingState ?? { kind: 'empty', hasMore: false },
      billingRetryable: true,
      onRetryBilling,
      onLoadMoreBilling,
    })
  );
  return { ...result, onRetryBilling, onLoadMoreBilling };
}

describe('CodingPlanDetailView billing states', () => {
  it('renders billing history loading, empty, error, and load-more error states', async () => {
    const loading = await renderView({ billingState: { kind: 'loading' } });
    expect(loading.renderer.root.findAllByType('RowSkeleton')).toHaveLength(2);
    loading.unmount();

    const empty = await renderView({ billingState: { kind: 'empty', hasMore: false } });
    expect(texts(empty.renderer)).toContain(i18n.t('kiloPass.manage.billingHistoryEmpty'));
    empty.unmount();

    const onRetryBilling = vi.fn<() => void>();
    const failed = await renderView({ billingState: { kind: 'error' }, onRetryBilling });
    expect(texts(failed.renderer)).toContain(i18n.t('kiloPass.manage.billingHistoryError'));
    const retry = failed.renderer.root.findByType('Button');
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(onRetryBilling).toHaveBeenCalledTimes(1);
    failed.unmount();

    const onLoadMoreBilling = vi.fn<() => void>();
    const loadMoreFailed = await renderView({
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
        isLoadMoreError: true,
      },
      onLoadMoreBilling,
    });
    expect(texts(loadMoreFailed.renderer)).toContain(i18n.t('common.couldNotLoadMore'));
    const loadMore = loadMoreFailed.renderer.root.findByType('Button');
    act(() => {
      (loadMore.props.onPress as () => void)();
    });
    expect(onLoadMoreBilling).toHaveBeenCalledTimes(1);
    loadMoreFailed.unmount();
  });

  it('renders a safe not-found error for a missing or malformed subscription id', async () => {
    const rendered = await Promise.all(
      [undefined, '', 'not-a-uuid', ['a', 'b']].map(subscriptionId =>
        renderWithProviders(createElement(CodingPlanDetailScreen, { subscriptionId }))
      )
    );
    for (const { renderer, unmount } of rendered) {
      const error = renderer.root.findByType('QueryError');
      expect(error.props.variant).toBe('not-found');
      expect(error.props.onRetry).toBeUndefined();
      unmount();
    }
  });
});
