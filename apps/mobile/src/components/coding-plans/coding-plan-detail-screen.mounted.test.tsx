/* oxlint-disable max-lines -- detail states, quota treatment, and query wiring share one mounted suite */
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  type CodingPlanBillingEntry,
  type CodingPlanBillingHistoryState,
  type CodingPlanQuotaWindow,
  type CodingPlanUsageState,
  formatCodingPlanQuotaPeriod,
} from '@/lib/billing/coding-plans';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatDate, formatPercent, formatPrefixedMoney } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { CodingPlanDetailScreen, CodingPlanDetailView } from './coding-plan-detail-screen';
import { subscription, texts } from './coding-plans-screen.test-helpers';

const queryState = vi.hoisted(() => ({
  detail: vi.fn<() => Promise<unknown>>(),
  usage: vi.fn<() => Promise<unknown>>(),
  billing: vi.fn<() => Promise<unknown>>(),
  foregroundRefresh: vi.fn(),
}));

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: ({ message, tone }: { message: string | null; tone?: string }) =>
    message === null
      ? null
      : createElement('AccessibleStatus', { message, tone }, createElement('Text', null, message)),
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/icons', () => ({
  Code: 'Code',
  Gauge: 'Gauge',
  Receipt: 'Receipt',
}));
vi.mock('@/components/ui/section', () => ({
  Section: ({ label, children }: { label?: string; children?: ReactNode }) =>
    createElement(
      'Section',
      { label },
      label === undefined ? null : createElement('Text', null, label),
      children
    ),
}));
vi.mock('@/components/ui/kv-row', () => ({
  KvRow: (props: {
    label: string;
    value?: string;
    trailing?: ReactNode;
    valueContent?: ReactNode;
  }) =>
    createElement(
      'KvRow',
      { label: props.label, value: props.value },
      createElement('Text', null, props.label),
      props.valueContent ?? createElement('Text', null, props.value ?? ''),
      props.trailing ?? null
    ),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    codingPlans: {
      getSubscriptionDetail: {
        queryOptions: () => ({
          queryKey: ['codingPlans', 'getSubscriptionDetail'],
          queryFn: () => queryState.detail(),
        }),
      },
      getUsage: {
        queryOptions: () => ({
          queryKey: ['codingPlans', 'getUsage'],
          queryFn: () => queryState.usage(),
        }),
      },
      getBillingHistory: {
        infiniteQueryOptions: (
          _input: unknown,
          options: { getNextPageParam?: (lastPage: unknown) => unknown }
        ) => ({
          queryKey: ['codingPlans', 'getBillingHistory'],
          queryFn: () => queryState.billing(),
          initialPageParam: undefined,
          ...options,
        }),
      },
    },
  }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => 'online',
}));
vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: queryState.foregroundRefresh,
}));

function quotaWindow(overrides: Partial<CodingPlanQuotaWindow> = {}): CodingPlanQuotaWindow {
  return {
    id: 'five_hour',
    remainingPercent: 82,
    resetsAt: '2026-02-01T17:00:00.000Z',
    period: { unit: 'hour', value: 5 },
    ...overrides,
  };
}

function billingEntry(overrides: Partial<CodingPlanBillingEntry> = {}): CodingPlanBillingEntry {
  return {
    kind: 'credits',
    id: 'billing-entry-1',
    date: '2026-01-01T00:00:00.000Z',
    amountMicrodollars: 20_000_000,
    description: 'Coding plan: MiniMax Token Plan Plus',
    ...overrides,
  };
}

type ViewProps = Parameters<typeof CodingPlanDetailView>[0];

function viewProps(overrides: Partial<ViewProps> = {}): ViewProps {
  return {
    state: { kind: 'ready', subscription: subscription(), stale: false },
    errorVariant: 'neutral',
    isPermanentError: false,
    isRetrying: false,
    onRetry: vi.fn<() => void>(),
    usageState: {
      kind: 'windows',
      windows: [quotaWindow()],
      fetchedAt: '2026-02-01T12:00:00.000Z',
      stale: false,
    },
    usageErrorVariant: 'neutral',
    isRetryingUsage: false,
    onRetryUsage: vi.fn<() => void>(),
    billingState: {
      kind: 'entries',
      entries: [billingEntry()],
      hasMore: true,
      stale: false,
    },
    billingErrorVariant: 'neutral',
    isRetryingBilling: false,
    onRetryBilling: vi.fn<() => void>(),
    onLoadMoreBilling: vi.fn<() => void>(),
    isLoadingMoreBilling: false,
    ...overrides,
  };
}

function renderView(overrides: Partial<ViewProps> = {}) {
  return renderWithProviders(createElement(CodingPlanDetailView, viewProps(overrides)));
}

type MountedScreen = Awaited<ReturnType<typeof renderWithProviders>>;
let mountedScreen: MountedScreen | undefined = undefined;

afterEach(() => {
  mountedScreen?.unmount();
  mountedScreen = undefined;
  queryState.detail.mockReset();
  queryState.usage.mockReset();
  queryState.billing.mockReset();
  queryState.foregroundRefresh.mockReset();
});

describe('CodingPlanDetailView', () => {
  it('renders loading, empty, and error detail states', async () => {
    const loading = await renderView({ state: { kind: 'loading' } });
    expect(loading.renderer.root.findAllByType('Section').map(node => node.props.label)).toEqual([
      i18n.t('codingPlans.summarySection'),
      i18n.t('codingPlans.quotaSection'),
      i18n.t('kiloPass.manage.billingHistory'),
      i18n.t('profile.providerKeys.apiKeyLabel'),
    ]);
    expect(loading.renderer.root.findAllByType('RowSkeleton')).toHaveLength(13);
    expect(loading.renderer.root.findAllByType('QueryError')).toHaveLength(0);
    loading.unmount();

    const empty = await renderView({ state: { kind: 'empty' } });
    expect(empty.renderer.root.findByType('EmptyState').props.title).toBe(
      i18n.t('codingPlans.detailEmptyTitle')
    );
    empty.unmount();

    const onRetry = vi.fn<() => void>();
    const error = await renderView({
      state: { kind: 'error' },
      errorVariant: 'offline',
      onRetry,
    });
    const queryError = error.renderer.root.findByType('QueryError');
    expect(queryError.props.variant).toBe('offline');
    act(() => {
      (queryError.props.onRetry as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    error.unmount();

    const permanent = await renderView({
      state: { kind: 'error' },
      errorVariant: 'not-found',
      isPermanentError: true,
    });
    expect(permanent.renderer.root.findByType('QueryError').props.onRetry).toBeUndefined();
    permanent.unmount();
  });

  it('renders the plan summary, quota windows, API key routing, and billing history', async () => {
    const onLoadMoreBilling = vi.fn<() => void>();
    const { renderer, unmount } = await renderView({ onLoadMoreBilling });

    const rendered = texts(renderer);
    expect(renderer.root.findAllByType('Section').map(node => node.props.label)).toEqual([
      i18n.t('codingPlans.summarySection'),
      i18n.t('codingPlans.quotaSection'),
      i18n.t('kiloPass.manage.billingHistory'),
      i18n.t('profile.providerKeys.apiKeyLabel'),
    ]);
    expect(rendered).toContain('MiniMax');
    expect(rendered).toContain('Token Plan Plus');
    expect(rendered).toContain(
      i18n.t('codingPlans.priceMonthly', { amount: isolateLtrBidiText('$20') })
    );
    expect(rendered).toContain(i18n.t('profile.credits'));
    expect(rendered).toContain(i18n.t('kiloPass.statusActive'));
    expect(rendered).toContain(
      i18n.t('codingPlans.quotaPeriodHour', {
        value: formatCodingPlanQuotaPeriod({ unit: 'hour', value: 5 }, i18n.language),
      })
    );
    expect(rendered).toContain(
      i18n.t('codingPlans.quotaRemaining', {
        percent: formatPercent(82, i18n.language),
      })
    );
    expect(rendered).toContain(
      i18n.t('codingPlans.quotaResets', {
        date: formatDate(parseTimestamp('2026-02-01T17:00:00.000Z'), i18n.language, {
          dateStyle: 'medium',
          timeStyle: 'short',
        }),
      })
    );
    const progressbar = renderer.root.find(node => node.props.accessibilityRole === 'progressbar');
    expect(progressbar.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 82 });
    const filledSegments = renderer.root.findAll(
      node =>
        typeof node.type === 'string' && String(node.props.className ?? '').includes('bg-primary')
    );
    expect(filledSegments).toHaveLength(1);
    expect(String(filledSegments[0]?.props.className)).toContain('w-[80%]');
    expect(rendered).toContain(i18n.t('codingPlans.apiKeyConfigured'));
    expect(rendered).toContain('MiniMax via Kilo Gateway');
    expect(rendered).toContain('Coding plan: MiniMax Token Plan Plus');
    expect(rendered).toContain(formatPrefixedMoney(20, i18n.language));
    expect(rendered).toContain(
      formatDate(parseTimestamp('2026-01-01T00:00:00.000Z'), i18n.language, {
        dateStyle: 'medium',
      })
    );

    const loadMore = renderer.root.findByType('Button');
    expect(loadMore.props.accessibilityLabel).toBe(i18n.t('common.loadMore'));
    act(() => {
      (loadMore.props.onPress as () => void)();
    });
    expect(onLoadMoreBilling).toHaveBeenCalledTimes(1);

    // Read-only: no purchase, upgrade, or cancellation controls.
    expect(renderer.root.findAllByType('Button')).toHaveLength(1);
    expect(rendered.join(' ')).not.toMatch(/buy|purchase|checkout|upgrade|cancel/i);
    unmount();
  });

  it('marks low-quota windows with a destructive progress bar and accessible status', async () => {
    const usageState: CodingPlanUsageState = {
      kind: 'windows',
      windows: [
        quotaWindow({ id: 'five_hour', remainingPercent: 10 }),
        quotaWindow({ id: 'weekly', remainingPercent: 4, period: { unit: 'week', value: 1 } }),
      ],
      fetchedAt: '2026-02-01T12:00:00.000Z',
      stale: false,
    };
    const { renderer, unmount } = await renderView({ usageState });

    const classes = renderer.root
      .findAll(node => typeof node.type === 'string')
      .map(node => String(node.props.className ?? ''))
      .join(' ');
    expect(classes).toContain('bg-destructive');
    expect(classes).not.toContain('bg-primary');
    const progressbars = renderer.root.findAll(
      node => node.props.accessibilityRole === 'progressbar'
    );
    expect(progressbars.map(node => node.props.accessibilityValue)).toEqual([
      { min: 0, max: 100, now: 10 },
      { min: 0, max: 100, now: 4 },
    ]);
    const destructiveSegments = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        String(node.props.className ?? '').includes('bg-destructive')
    );
    expect(destructiveSegments).toHaveLength(2);
    expect(destructiveSegments.map(node => String(node.props.className))).toEqual([
      expect.stringContaining('w-[10%]'),
      expect.stringContaining('w-[10%]'),
    ]);
    const statuses = renderer.root
      .findAllByType('AccessibleStatus')
      .map(node => node.props.message);
    expect(statuses).toEqual([i18n.t('codingPlans.quotaLow'), i18n.t('codingPlans.quotaLow')]);
    unmount();
  });

  it('hides the quota section when the plan cannot query usage', async () => {
    const { renderer, unmount } = await renderView({
      state: {
        kind: 'ready',
        subscription: subscription({ canQueryUsage: false }),
        stale: false,
      },
    });

    expect(renderer.root.findAllByType('Section').map(node => node.props.label)).not.toContain(
      i18n.t('codingPlans.quotaSection')
    );
    unmount();
  });

  it('renders independent usage and billing loading, empty, error, and retry states', async () => {
    const onRetryUsage = vi.fn<() => void>();
    const onRetryBilling = vi.fn<() => void>();
    const loadingUsage: CodingPlanUsageState = { kind: 'loading' };
    const emptyBilling: CodingPlanBillingHistoryState = { kind: 'empty', stale: false };
    const loading = await renderView({
      usageState: loadingUsage,
      billingState: emptyBilling,
    });
    expect(loading.renderer.root.findAllByType('RowSkeleton')).toHaveLength(2);
    expect(loading.renderer.root.findByType('EmptyState').props.title).toBe(
      i18n.t('kiloPass.manage.billingHistoryEmpty')
    );
    loading.unmount();

    const error = await renderView({
      usageState: { kind: 'error' },
      usageErrorVariant: 'offline',
      onRetryUsage,
      billingState: { kind: 'error' },
      billingErrorVariant: 'server',
      onRetryBilling,
    });
    const errors = error.renderer.root.findAllByType('QueryError');
    expect(errors).toHaveLength(2);
    const retries = errors.map(node => node.props.onRetry as () => void);
    act(() => {
      for (const retry of retries) {
        retry();
      }
    });
    expect(onRetryUsage).toHaveBeenCalledTimes(1);
    expect(onRetryBilling).toHaveBeenCalledTimes(1);
    error.unmount();

    const empty = await renderView({
      usageState: { kind: 'empty', stale: false },
      billingState: { kind: 'empty', stale: false },
    });
    expect(empty.renderer.root.findAllByType('EmptyState')).toHaveLength(2);
    empty.unmount();
  });
});

describe('CodingPlanDetailScreen query wiring', () => {
  it('fetches quota only when the subscription can query usage', async () => {
    queryState.detail.mockResolvedValueOnce(subscription({ canQueryUsage: false }));
    queryState.billing.mockResolvedValue({ entries: [], hasMore: false, cursor: null });
    const view = await renderWithProviders(
      createElement(CodingPlanDetailScreen, { subscriptionId: 'sub-active' })
    );
    mountedScreen = view;
    await waitFor(() => texts(view.renderer).includes('MiniMax'));
    await waitFor(() => queryState.billing.mock.calls.length === 1);

    expect(queryState.detail).toHaveBeenCalledTimes(1);
    expect(queryState.usage).not.toHaveBeenCalled();
    expect(queryState.billing).toHaveBeenCalledTimes(1);
    expect(queryState.foregroundRefresh).toHaveBeenCalledWith([[['codingPlans']]]);
  });

  it('fetches quota when the subscription can query usage and loads more billing pages', async () => {
    queryState.detail.mockResolvedValueOnce(subscription({ canQueryUsage: true }));
    queryState.usage.mockResolvedValueOnce({
      schemaVersion: 1,
      fetchedAt: '2026-02-01T12:00:00.000Z',
      subscription: {
        id: 'sub-active',
        planId: 'minimax-token-plan-plus',
        planName: 'Token Plan Plus',
        providerId: 'minimax',
        providerName: 'MiniMax',
        windows: [quotaWindow()],
      },
    });
    queryState.billing.mockResolvedValueOnce({
      entries: [billingEntry()],
      hasMore: true,
      cursor: '25',
    });
    const view = await renderWithProviders(
      createElement(CodingPlanDetailScreen, { subscriptionId: 'sub-active' })
    );
    mountedScreen = view;
    await waitFor(() => texts(view.renderer).includes('Coding plan: MiniMax Token Plan Plus'));

    expect(queryState.usage).toHaveBeenCalledTimes(1);
    expect(texts(view.renderer)).toContain(
      i18n.t('codingPlans.quotaRemaining', { percent: formatPercent(82, i18n.language) })
    );
    const loadMore = view.renderer.root.findByType('Button');
    queryState.billing.mockResolvedValueOnce({ entries: [], hasMore: false, cursor: null });
    act(() => {
      (loadMore.props.onPress as () => void)();
    });
    await waitFor(() => queryState.billing.mock.calls.length === 2);
  });
});
