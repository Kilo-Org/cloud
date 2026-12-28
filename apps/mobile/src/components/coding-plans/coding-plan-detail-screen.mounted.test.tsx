/* eslint-disable max-lines -- one mounted suite covers every detail, quota, routing, and billing-history state of the screen */
import { type ComponentProps, createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  type CodingPlanBillingHistory,
  type CodingPlanBillingHistoryViewState,
  type CodingPlanUsage,
  type CodingPlanUsageState,
  deriveCodingPlanUsageState,
} from '@/lib/billing/coding-plans';
import { formatDate, formatPercent, formatPrefixedMoney } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { CodingPlanDetailView } from './coding-plan-detail-screen';
import { subscription, texts } from './coding-plans-screen.test-helpers';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: ({ message, tone }: { message: string | null; tone?: string }) =>
    message === null
      ? null
      : createElement('AccessibleStatus', { message, tone }, createElement('Text', null, message)),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({
  Card: ({ children }: { children?: ReactNode }) => createElement('Card', null, children),
}));
vi.mock('@/components/ui/kv-row', () => ({
  KvRow: (props: { label: string; value: string; trailing?: ReactNode }) =>
    createElement(
      'KvRow',
      { label: props.label, value: props.value },
      createElement('Text', null, props.label),
      createElement('Text', null, props.value),
      props.trailing ?? null
    ),
}));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/section-header-skeleton', () => ({
  SectionHeaderSkeleton: 'SectionHeaderSkeleton',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/section', () => ({
  Section: ({ label, children }: { label?: string; children?: ReactNode }) =>
    createElement(
      'Section',
      { label },
      label === undefined ? null : createElement('Text', null, label),
      children
    ),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    codingPlans: {
      getSubscriptionDetail: { queryOptions: () => ({}) },
      getUsage: { queryOptions: () => ({}) },
      getBillingHistory: { infiniteQueryOptions: () => ({}) },
    },
  }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => 'online',
}));
vi.mock('@/lib/organization-invoice-error-variant', () => ({
  selectInvoiceErrorVariant: () => 'neutral',
}));

type ViewProps = ComponentProps<typeof CodingPlanDetailView>;

const ENTRY: CodingPlanBillingHistory['entries'][number] = {
  kind: 'credits',
  id: 'billing-1',
  date: '2026-01-01T12:00:00.000Z',
  amountMicrodollars: 20_000_000,
  description: 'Coding plan: MiniMax Token Plan Plus',
};

const READY_USAGE: CodingPlanUsage = {
  schemaVersion: 1,
  fetchedAt: '2026-01-15T12:00:00.000Z',
  subscription: {
    id: 'sub-active',
    planId: 'minimax-token-plan-plus',
    planName: 'Token Plan Plus',
    providerId: 'minimax',
    providerName: 'MiniMax',
    windows: [
      {
        id: 'hourly',
        remainingPercent: 45,
        resetsAt: '2026-01-15T17:00:00.000Z',
        period: { unit: 'hour', value: 5 },
      },
      {
        id: 'daily',
        remainingPercent: 72,
        resetsAt: '2026-01-16T00:00:00.000Z',
        period: { unit: 'day', value: 1 },
      },
    ],
  },
};

const LOW_QUOTA_USAGE: CodingPlanUsage = {
  ...READY_USAGE,
  subscription: {
    ...READY_USAGE.subscription,
    windows: [
      {
        id: 'daily',
        remainingPercent: 5,
        resetsAt: '2026-01-16T00:00:00.000Z',
        period: { unit: 'day', value: 1 },
      },
    ],
  },
};

function usageProp(state: CodingPlanUsageState, onRetry = vi.fn<() => void>()) {
  return {
    state,
    errorVariant: 'neutral' as const,
    isPermanentError: false,
    isRetrying: false,
    onRetry,
  };
}

function billingProp(
  state: CodingPlanBillingHistoryViewState,
  overrides: Partial<ViewProps['billingHistory']> = {}
): ViewProps['billingHistory'] {
  return {
    state,
    errorVariant: 'neutral',
    isPermanentError: false,
    isRetrying: false,
    onRetry: vi.fn<() => void>(),
    onLoadMore: vi.fn<() => void>(),
    onRetryLoadMore: vi.fn<() => void>(),
    ...overrides,
  };
}

function rowsState(
  overrides: Partial<Extract<CodingPlanBillingHistoryViewState, { kind: 'rows' }>> = {}
): CodingPlanBillingHistoryViewState {
  return {
    kind: 'rows',
    entries: [ENTRY],
    hasMore: false,
    cursor: null,
    loadingMore: false,
    loadMoreFailed: false,
    ...overrides,
  };
}

function renderView(overrides: Partial<ViewProps> = {}) {
  const props: ViewProps = {
    state: { kind: 'ready', subscription: subscription() },
    errorVariant: 'neutral',
    isPermanentError: false,
    isRetrying: false,
    onRetry: vi.fn<() => void>(),
    usage: usageProp(deriveCodingPlanUsageState({ isPending: false, data: READY_USAGE })),
    billingHistory: billingProp(rowsState()),
    ...overrides,
  };
  return renderWithProviders(createElement(CodingPlanDetailView, props));
}

function allClassNames(renderer: Awaited<ReturnType<typeof renderWithProviders>>['renderer']) {
  return renderer.root
    .findAll(node => typeof node.type === 'string')
    .map(node => String(node.props.className ?? ''))
    .join(' ');
}

describe('CodingPlanDetailView', () => {
  it('renders the loading skeleton without error or summary states', async () => {
    const { renderer, unmount } = await renderView({
      state: { kind: 'loading' },
      usage: null,
      billingHistory: billingProp({ kind: 'loading' }),
    });

    expect(renderer.root.findByType('ScreenHeader').props.title).toBe(
      i18n.t('codingPlans.planDetails')
    );
    expect(renderer.root.findAllByType('Skeleton')).toHaveLength(18);
    expect(renderer.root.findAllByType('SectionHeaderSkeleton')).toHaveLength(2);
    expect(renderer.root.findAllByType('QueryError')).toHaveLength(0);
    expect(renderer.root.findAllByType('KvRow')).toHaveLength(0);
    unmount();
  });

  it('shows the retryable error state and calls Retry', async () => {
    const onRetry = vi.fn<() => void>();
    const { renderer, unmount } = await renderView({
      state: { kind: 'error' },
      errorVariant: 'offline',
      onRetry,
      usage: null,
    });

    expect(renderer.root.findByType('ScreenHeader').props.title).toBe(
      i18n.t('codingPlans.planDetails')
    );
    const error = renderer.root.findByType('QueryError');
    expect(error.props.variant).toBe('offline');
    expect(error.props.onRetry).toBe(onRetry);
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('omits Retry from a permanent error state', async () => {
    const { renderer, unmount } = await renderView({
      state: { kind: 'error' },
      errorVariant: 'not-found',
      isPermanentError: true,
      usage: null,
    });

    expect(renderer.root.findByType('QueryError').props.onRetry).toBeUndefined();
    unmount();
  });

  it('renders the plan summary, API key routing, and billing history without purchase actions', async () => {
    const active = subscription({
      id: 'sub-active',
      status: 'active',
      hasInstalledByokKey: true,
    });
    const { renderer, unmount } = await renderView({
      state: { kind: 'ready', subscription: active },
    });

    const rendered = texts(renderer);
    const joined = rendered.join(' ');
    expect(renderer.root.findByType('ScreenHeader').props.title).toBe('MiniMax Token Plan Plus');
    expect(rendered).toContain('MiniMax');
    expect(rendered).toContain('Token Plan Plus');
    expect(rendered).toContain(i18n.t('codingPlans.priceMonthly', { amount: '$20' }));
    expect(rendered).toContain(i18n.t('codingPlans.paymentSourceCredits'));
    expect(rendered).toContain(i18n.t('kiloPass.statusActive'));
    expect(rendered).toContain(i18n.t('codingPlans.keyConfigured'));
    expect(rendered).toContain('MiniMax via Kilo Gateway');
    expect(rendered).toContain(i18n.t('codingPlans.billingHistoryTitle'));
    expect(rendered).toContain(ENTRY.description);
    expect(rendered).toContain(formatPrefixedMoney(20, i18n.language));
    expect(allClassNames(renderer)).toContain('bg-good-tile-bg');
    expect(joined).not.toMatch(/buy|purchase|checkout|subscribe|cancel|manage on web|external/i);
    unmount();
  });

  it('renders quota windows with reset labels and non-destructive styling above the low threshold', async () => {
    const { renderer, unmount } = await renderView();

    const rendered = texts(renderer);
    expect(rendered).toContain(i18n.t('codingPlans.currentQuota'));
    expect(rendered).toContain(i18n.t('codingPlans.quotaDescription'));
    expect(rendered).toContain(i18n.t('codingPlans.quotaPeriodHour', { value: 5 }));
    expect(rendered).toContain(i18n.t('codingPlans.quotaPeriodDay', { value: 1 }));
    expect(rendered).toContain(formatPercent(45, i18n.language));
    expect(rendered).toContain(formatPercent(72, i18n.language));
    const fills = renderer.root
      .findAll(
        node =>
          typeof node.type === 'string' &&
          (node.props.style as { width?: unknown } | undefined)?.width !== undefined
      )
      .map(node => (node.props.style as { width?: unknown }).width);
    expect(fills).toEqual(expect.arrayContaining(['45%', '72%']));
    expect(allClassNames(renderer)).toContain('bg-muted-soft');
    const resets = formatDate(parseTimestamp('2026-01-15T17:00:00.000Z'), i18n.language, {
      dateStyle: 'medium',
      timeStyle: 'short',
    });
    expect(rendered).toContain(i18n.t('codingPlans.quotaResetsAt', { date: resets }));
    expect(rendered).not.toContain(i18n.t('codingPlans.quotaLow'));
    expect(allClassNames(renderer)).not.toContain('bg-destructive');
    expect(allClassNames(renderer)).not.toContain('text-destructive');
    unmount();
  });

  it('applies destructive low-quota treatment at or below ten percent remaining', async () => {
    const { renderer, unmount } = await renderView({
      usage: usageProp(deriveCodingPlanUsageState({ isPending: false, data: LOW_QUOTA_USAGE })),
    });

    const rendered = texts(renderer);
    expect(rendered).toContain(formatPercent(5, i18n.language));
    expect(rendered).toContain(i18n.t('codingPlans.quotaLow'));
    expect(allClassNames(renderer)).toContain('bg-destructive');
    expect(allClassNames(renderer)).toContain('text-destructive');
    const fills = renderer.root
      .findAll(
        node =>
          typeof node.type === 'string' &&
          (node.props.style as { width?: unknown } | undefined)?.width !== undefined
      )
      .map(node => (node.props.style as { width?: unknown }).width);
    expect(fills).toContain('5%');
    unmount();
  });

  it('omits the quota section when the provider reports no windows', async () => {
    const emptyUsage: CodingPlanUsage = {
      ...READY_USAGE,
      subscription: { ...READY_USAGE.subscription, windows: [] },
    };
    const { renderer, unmount } = await renderView({
      usage: usageProp({ kind: 'ready', usage: emptyUsage }),
    });

    const rendered = texts(renderer);
    expect(rendered).not.toContain(i18n.t('codingPlans.currentQuota'));
    expect(rendered).not.toContain(i18n.t('codingPlans.quotaDescription'));
    expect(renderer.root.findAllByType('Card')).toHaveLength(0);
    unmount();
  });

  it('omits the quota section when usage is not offered for the subscription', async () => {
    const { renderer, unmount } = await renderView({ usage: null });

    const rendered = texts(renderer);
    expect(rendered).not.toContain(i18n.t('codingPlans.currentQuota'));
    expect(rendered).not.toContain(i18n.t('codingPlans.quotaDescription'));
    unmount();
  });

  it('shows the quota error with Retry independently of the summary', async () => {
    const onRetry = vi.fn<() => void>();
    const { renderer, unmount } = await renderView({
      usage: usageProp({ kind: 'error' }, onRetry),
    });

    const errors = renderer.root.findAllByType('QueryError');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.props.message).toBe(i18n.t('codingPlans.quotaUnavailable'));
    expect(errors[0]?.props.onRetry).toBe(onRetry);
    expect(texts(renderer)).toContain('Token Plan Plus');
    unmount();
  });

  it('renders billing history loading, empty, and error states independently', async () => {
    const loading = await renderView({
      billingHistory: billingProp({ kind: 'loading' }),
    });
    expect(loading.renderer.root.findAllByType('Skeleton')).toHaveLength(6);
    expect(texts(loading.renderer)).toContain('Token Plan Plus');
    loading.unmount();

    const empty = await renderView({
      billingHistory: billingProp({ kind: 'empty' }),
    });
    expect(texts(empty.renderer)).toContain(i18n.t('codingPlans.billingHistoryEmpty'));
    expect(texts(empty.renderer)).not.toContain(ENTRY.description);
    empty.unmount();

    const onRetry = vi.fn<() => void>();
    const error = await renderView({
      billingHistory: billingProp({ kind: 'error' }, { onRetry }),
    });
    const errorNode = error.renderer.root.findByType('QueryError');
    expect(errorNode.props.message).toBe(i18n.t('codingPlans.billingHistoryError'));
    act(() => {
      (errorNode.props.onRetry as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(texts(error.renderer)).toContain('Token Plan Plus');
    error.unmount();
  });

  it('shows Load more only when hasMore is true and cursor is non-null', async () => {
    const onLoadMore = vi.fn<() => void>();
    const withCursor = await renderView({
      billingHistory: billingProp(rowsState({ hasMore: true, cursor: '1' }), { onLoadMore }),
    });
    const loadMore = withCursor.renderer.root.findByType('Button');
    expect(loadMore.props.accessibilityLabel).toBe(i18n.t('common.loadMore'));
    act(() => {
      (loadMore.props.onPress as () => void)();
    });
    expect(onLoadMore).toHaveBeenCalledTimes(1);
    withCursor.unmount();

    for (const state of [
      rowsState({ hasMore: true, cursor: null }),
      rowsState({ hasMore: false, cursor: '1' }),
    ]) {
      // eslint-disable-next-line no-await-in-loop -- the mounted renderer supports one active tree at a time
      const noButton = await renderView({ billingHistory: billingProp(state) });
      expect(noButton.renderer.root.findAllByType('Button')).toHaveLength(0);
      noButton.unmount();
    }
  });

  it('offers retry for a failed Load more page instead of another Load more button', async () => {
    const onRetryLoadMore = vi.fn<() => void>();
    const { renderer, unmount } = await renderView({
      billingHistory: billingProp(rowsState({ hasMore: true, cursor: '1', loadMoreFailed: true }), {
        onRetryLoadMore,
      }),
    });

    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
    const error = renderer.root.findByType('QueryError');
    expect(error.props.message).toBe(i18n.t('common.couldNotLoadMore'));
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(onRetryLoadMore).toHaveBeenCalledTimes(1);
    unmount();
  });
});
