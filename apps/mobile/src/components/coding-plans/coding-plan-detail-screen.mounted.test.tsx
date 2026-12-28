/* eslint-disable max-lines -- one suite covers the detail views, quota and billing rows, and query wiring. */
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { subscription, texts } from './coding-plans-screen.test-helpers';
import { CodingPlanDetailScreen, CodingPlanDetailView } from './coding-plan-detail-screen';

const queries = vi.hoisted(() => ({
  detail: vi.fn<() => Promise<unknown>>(),
  usage: vi.fn<() => Promise<unknown>>(),
  billing: vi.fn<(input: { subscriptionId: string; cursor?: string }) => Promise<unknown>>(),
}));

type FixturePage = { hasMore: boolean; cursor: string | null };

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('@/components/ui/refresh-progress', () => ({ RefreshProgress: 'RefreshProgress' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: ({ message, tone }: { message: string | null; tone?: string }) =>
    message === null
      ? null
      : createElement('AccessibleStatus', { message, tone }, createElement('Text', null, message)),
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-frame', () => ({
  RowFrame: (props: { children?: ReactNode }) => createElement('RowFrame', props, props.children),
}));
vi.mock('@/components/ui/kv-row', () => ({
  KvRow: (props: { label: string; value: string; trailing?: ReactNode }) =>
    createElement('KvRow', props, props.label, props.value, props.trailing ?? null),
}));
vi.mock('@/components/ui/icons', () => ({
  Code: 'Code',
  Gauge: 'Gauge',
  KeyRound: 'KeyRound',
  Receipt: 'Receipt',
}));
vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: 'min-h-[48px]' }));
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
      getSubscriptionDetail: {
        queryOptions: (input: { subscriptionId: string }) => ({
          queryKey: ['codingPlans', 'getSubscriptionDetail', input],
          queryFn: () => queries.detail(),
        }),
      },
      getUsage: {
        queryOptions: (input: { subscriptionId: string }) => ({
          queryKey: ['codingPlans', 'getUsage', input],
          queryFn: () => queries.usage(),
        }),
      },
      getBillingHistory: {
        infiniteQueryOptions: (
          input: { subscriptionId: string },
          options: { getNextPageParam: (page: FixturePage) => string | undefined }
        ) => ({
          queryKey: ['codingPlans', 'getBillingHistory', input],
          queryFn: ({ pageParam }: { pageParam: string | undefined }) =>
            queries.billing({ ...input, cursor: pageParam }),
          initialPageParam: undefined,
          ...options,
        }),
      },
    },
  }),
}));
vi.mock('@/lib/hooks/use-manual-refresh', () => ({
  useManualRefresh: () => [false, vi.fn<() => void>()],
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => 'online',
}));

const noop = () => undefined;
const control = {
  errorVariant: 'neutral' as const,
  isPermanentError: false,
  isRetrying: false,
  onRetry: noop,
};

function usage(remainingPercent = 42) {
  return {
    schemaVersion: 1 as const,
    fetchedAt: '2026-01-15T12:00:00.000Z',
    subscription: {
      id: 'sub-1',
      planId: 'minimax-token-plan-plus' as const,
      planName: 'Token Plan Plus',
      providerId: 'minimax' as const,
      providerName: 'MiniMax',
      windows: [
        {
          id: 'five_hour',
          remainingPercent,
          resetsAt: '2026-01-15T17:00:00.000Z',
          period: { unit: 'hour' as const, value: 5 },
        },
      ],
    },
  };
}

function entry(id: string, description: string) {
  return {
    kind: 'credits' as const,
    id,
    date: '2026-01-05T12:00:00.000Z',
    amountMicrodollars: 20_000_000,
    description,
  };
}

type ViewProps = Parameters<typeof CodingPlanDetailView>[0];

function viewProps(overrides: Partial<ViewProps> = {}): ViewProps {
  return {
    detail: { kind: 'happy', subscription: subscription(), stale: false },
    quota: { kind: 'happy', windows: usage().subscription.windows, stale: false },
    billing: {
      kind: 'rows',
      entries: [entry('tx-1', 'Credit grant')],
      hasMore: false,
      stale: false,
    },
    detailControl: control,
    quotaControl: control,
    billingControl: {
      ...control,
      isLoadingMore: false,
      isNextPageError: false,
      isNextPageRetryable: true,
      onLoadMore: noop,
      onRetryNextPage: noop,
    },
    refreshing: false,
    onRefresh: noop,
    ...overrides,
  };
}

type Mounted = Awaited<ReturnType<typeof renderWithProviders>>;
let mounted: Mounted | undefined = undefined;

async function mountScreen(): Promise<Mounted> {
  mounted = await renderWithProviders(
    createElement(CodingPlanDetailScreen, { subscriptionId: 'sub-1' })
  );
  return mounted;
}

beforeEach(() => {
  queries.detail.mockResolvedValue(subscription());
  queries.usage.mockResolvedValue(usage());
  queries.billing.mockResolvedValue({ entries: [], hasMore: false, cursor: null });
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  queries.detail.mockReset();
  queries.usage.mockReset();
  queries.billing.mockReset();
});

describe('CodingPlanDetailView', () => {
  it('renders loading, empty and error states', async () => {
    const loading = await renderWithProviders(
      createElement(CodingPlanDetailView, viewProps({ detail: { kind: 'loading' } }))
    );
    expect(loading.renderer.root.findAllByType('RowSkeleton')).toHaveLength(8);
    loading.unmount();

    const empty = await renderWithProviders(
      createElement(CodingPlanDetailView, viewProps({ detail: { kind: 'empty' } }))
    );
    expect(empty.renderer.root.findByType('EmptyState').props.title).toBe(
      i18n.t('codingPlans.detailEmptyTitle')
    );
    empty.unmount();

    const onRetry = vi.fn<() => void>();
    const error = await renderWithProviders(
      createElement(
        CodingPlanDetailView,
        viewProps({
          detail: { kind: 'error' },
          detailControl: { ...control, errorVariant: 'offline', onRetry },
        })
      )
    );
    const queryError = error.renderer.root.findByType('QueryError');
    expect(queryError.props.variant).toBe('offline');
    expect(queryError.props.onRetry).toBe(onRetry);
    error.unmount();
  });

  it('renders a full quota track and localized billing row labels', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        CodingPlanDetailView,
        viewProps({
          billing: {
            kind: 'rows',
            entries: [entry('tx-1', 'Coding plan: MiniMax Token Plan Plus')],
            hasMore: false,
            stale: false,
          },
        })
      )
    );
    const progress = renderer.root.findByProps({ accessibilityRole: 'progressbar' });
    const segments = progress
      .findAllByType('View')
      .filter(node => String(node.props.className ?? '').includes('h-1.5'));
    expect(segments).toHaveLength(10);
    expect(progress.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 42 });
    expect(
      segments.filter(node => String(node.props.className ?? '').includes('bg-primary'))
    ).toHaveLength(4);
    const unfilled = segments.filter(node =>
      String(node.props.className ?? '').includes('bg-muted-soft')
    );
    expect(unfilled).toHaveLength(6);
    expect(texts(renderer)).toContain(
      i18n.t('credits.history.deduction.codingPlan', {
        plan: isolateLtrBidiText('MiniMax Token Plan Plus'),
      })
    );
    unmount();
  });

  it('renders a low-quota warning, routing status and billing rows read-only', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(
        CodingPlanDetailView,
        viewProps({
          quota: { kind: 'happy', windows: usage(10).subscription.windows, stale: false },
        })
      )
    );
    const rendered = texts(renderer);
    const warning = i18n.t('codingPlans.quotaLowWarning', { percent: '10%' });
    expect(renderer.root.findByType('ScreenHeader').props.title).toBe('MiniMax Token Plan Plus');
    expect(rendered).toContain('5-hour window');
    expect(rendered).toContain(i18n.t('codingPlans.quotaRemaining', { percent: '10%' }));
    expect(rendered).toContain(warning);
    expect(rendered).toContain('MiniMax via Kilo Gateway');
    expect(rendered).toContain('Credit grant');
    expect(rendered).toContain('$20');
    const lowStatus = renderer.root
      .findAllByType('AccessibleStatus')
      .find(node => node.props.tone === 'warn');
    expect(lowStatus?.props.message).toBe(warning);
    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
    expect(rendered.join(' ')).not.toMatch(/buy|subscribe|cancel|checkout|manage on web/i);
    unmount();
  });
});

describe('CodingPlanDetailScreen mounted query wiring', () => {
  it('skips the usage read when usage cannot be queried and shows empty sections', async () => {
    queries.detail.mockResolvedValue(subscription({ canQueryUsage: false }));
    const view = await mountScreen();
    await waitFor(() => view.renderer.root.findAllByType('EmptyState').length > 0);

    expect(queries.usage).not.toHaveBeenCalled();
    const titles = view.renderer.root.findAllByType('EmptyState').map(node => node.props.title);
    expect(titles).toEqual(
      expect.arrayContaining([
        i18n.t('codingPlans.quotaEmptyTitle'),
        i18n.t('kiloPass.manage.billingHistoryEmpty'),
      ])
    );
  });

  it('fetches and renders provider quota windows when usage can be queried', async () => {
    queries.usage.mockResolvedValue(usage(8));
    const view = await mountScreen();
    const warning = i18n.t('codingPlans.quotaLowWarning', { percent: '8%' });
    await waitFor(() => texts(view.renderer).includes(warning));

    expect(queries.usage).toHaveBeenCalledTimes(1);
    expect(texts(view.renderer)).toContain('5-hour window');
  });

  it('appends a cursor page without duplicating existing billing entries', async () => {
    queries.detail.mockResolvedValue(subscription({ canQueryUsage: false }));
    queries.billing
      .mockResolvedValueOnce({
        entries: [entry('tx-1', 'First credit')],
        hasMore: true,
        cursor: 'next-page',
      })
      .mockResolvedValueOnce({
        entries: [entry('tx-1', 'First credit'), entry('tx-2', 'Second credit')],
        hasMore: false,
        cursor: null,
      });
    const view = await mountScreen();
    await waitFor(() =>
      view.renderer.root
        .findAllByType('Button')
        .some(node => node.props.accessibilityLabel === i18n.t('common.loadMore'))
    );
    const loadMore = view.renderer.root.findByType('Button');
    act(() => {
      (loadMore.props.onPress as () => void)();
    });
    await waitFor(() => texts(view.renderer).includes('Second credit'));

    expect(queries.billing.mock.lastCall?.[0]).toMatchObject({ cursor: 'next-page' });
    const rows = view.renderer.root.findAllByType('KvRow');
    expect(rows.filter(node => node.props.label === 'First credit')).toHaveLength(1);
    expect(rows.filter(node => node.props.label === 'Second credit')).toHaveLength(1);
  });

  it('keeps existing detail data visible when a background refresh fails', async () => {
    queries.detail.mockResolvedValueOnce(subscription({ canQueryUsage: false }));
    const view = await mountScreen();
    await waitFor(() =>
      view.renderer.root
        .findAllByType('Section')
        .some(node => node.props.label === i18n.t('codingPlans.sectionApiKey'))
    );
    queries.detail.mockRejectedValueOnce(new Error('network failed'));
    await act(async () => {
      await view.queryClient.refetchQueries({ queryKey: ['codingPlans'] });
    });
    await waitFor(() => texts(view.renderer).includes(i18n.t('codingPlans.staleRefresh')));

    expect(view.renderer.root.findByType('ScreenHeader').props.title).toBe(
      'MiniMax Token Plan Plus'
    );
    expect(view.renderer.root.findAllByType('QueryError')).toHaveLength(0);
  });
});
