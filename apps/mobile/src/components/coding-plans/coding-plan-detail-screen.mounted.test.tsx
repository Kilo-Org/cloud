import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { CodingPlanDetailScreen } from './coding-plan-detail-screen';
import { subscription, texts } from './coding-plans-screen.test-helpers';

const state = vi.hoisted(() => ({
  detail: vi.fn<(input?: unknown) => Promise<unknown>>(),
  usage: vi.fn<(input?: unknown) => Promise<unknown>>(),
  billing: vi.fn<(cursor?: string) => Promise<unknown>>(),
  foregroundRefresh: vi.fn(),
}));

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: Record<string, unknown>) => createElement('ScreenHeader', props),
}));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: (props: { children?: ReactNode; refreshControl?: ReactNode }) =>
    createElement('TabScreenScrollView', null, props.refreshControl ?? null, props.children),
}));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('@/components/ui/refresh-progress', () => ({ RefreshProgress: 'RefreshProgress' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/button', () => ({
  Button: (props: { children?: ReactNode; onPress?: () => void; accessibilityLabel?: string }) =>
    createElement(
      'Button',
      { onPress: props.onPress, accessibilityLabel: props.accessibilityLabel },
      props.children
    ),
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ Receipt: 'Receipt', TriangleAlert: 'TriangleAlert' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ destructive: '#b0483a' }),
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: { title?: string }) => createElement('EmptyState', null, props.title),
}));
vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: (props: { message: string | null }) =>
    props.message === null ? null : createElement('AccessibleStatus', props, props.message),
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/section', () => ({
  Section: ({ label, children }: { label?: string; children?: ReactNode }) =>
    createElement('Section', { label }, label ?? null, children),
}));
vi.mock('@/components/ui/row-frame', () => ({
  RowFrame: (props: { children?: ReactNode }) =>
    createElement('RowFrame', null, props.children ?? null),
}));
vi.mock('@/components/ui/kv-row', () => ({
  KvRow: (props: { label: string; value: string; trailing?: ReactNode }) =>
    createElement(
      'KvRow',
      null,
      createElement('Text', null, props.label),
      createElement('Text', null, props.value),
      props.trailing ?? null
    ),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    codingPlans: {
      getSubscriptionDetail: {
        queryOptions: () => ({
          queryKey: ['codingPlans', 'getSubscriptionDetail'],
          queryFn: () => state.detail(),
        }),
      },
      getUsage: {
        queryOptions: () => ({
          queryKey: ['codingPlans', 'getUsage'],
          queryFn: () => state.usage(),
        }),
      },
      getBillingHistory: {
        infiniteQueryOptions: (
          _input: unknown,
          opts: { getNextPageParam: (page: { hasMore: boolean; cursor: string | null }) => unknown }
        ) => ({
          queryKey: ['codingPlans', 'getBillingHistory'],
          initialPageParam: undefined,
          queryFn: ({ pageParam }: { pageParam?: string }) => state.billing(pageParam),
          getNextPageParam: opts.getNextPageParam,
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
vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: state.foregroundRefresh,
}));

type Mounted = Awaited<ReturnType<typeof renderWithProviders>>;
let mounted: Mounted | undefined = undefined;

function usage(remainingPercent: number) {
  return {
    schemaVersion: 1,
    fetchedAt: '2026-01-01T12:00:00.000Z',
    subscription: {
      id: 'sub-1',
      planId: 'minimax-token-plan-plus',
      planName: 'Token Plan Plus',
      providerId: 'minimax',
      providerName: 'MiniMax',
      windows: [
        {
          id: 'five_hour',
          remainingPercent,
          resetsAt: '2026-01-01T17:00:00.000Z',
          period: { unit: 'hour', value: 5 },
        },
      ],
    },
  };
}

function billingPage(
  entries: readonly [string, string][],
  cursor: string | null,
  hasMore: boolean
) {
  return {
    entries: entries.map(([id, description]) => ({
      kind: 'credits' as const,
      id,
      date: '2026-01-01T00:00:00.000Z',
      amountMicrodollars: 20_000_000,
      description,
    })),
    cursor,
    hasMore,
  };
}

async function mountScreen(): Promise<Mounted> {
  mounted = await renderWithProviders(
    createElement(CodingPlanDetailScreen, { subscriptionId: 'sub-1' })
  );
  return mounted;
}

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  state.detail.mockReset();
  state.usage.mockReset();
  state.billing.mockReset();
  state.foregroundRefresh.mockReset();
});

describe('CodingPlanDetailScreen', () => {
  it('renders the loading skeleton while the detail read is pending', async () => {
    state.detail.mockReturnValue(new Promise(() => undefined));
    state.usage.mockResolvedValue(usage(80));
    state.billing.mockResolvedValue(billingPage([], null, false));
    const view = await mountScreen();

    expect(view.renderer.root.findByType('ScreenHeader').props.title).toBe(
      i18n.t('codingPlans.detailTitle')
    );
    expect(view.renderer.root.findAllByType('RowSkeleton').length).toBeGreaterThan(0);
    expect(view.renderer.root.findAllByType('KvRow')).toHaveLength(0);
  });

  it('shows the error state and omits Retry for permanent failures', async () => {
    state.detail.mockRejectedValue({
      name: 'TRPCClientError',
      data: { code: 'NOT_FOUND', message: 'missing' },
    });
    state.usage.mockResolvedValue(usage(80));
    state.billing.mockResolvedValue(billingPage([], null, false));
    const view = await mountScreen();
    await waitFor(() => view.renderer.root.findAllByType('QueryError').length === 1);

    const error = view.renderer.root.findByType('QueryError');
    expect(error.props.variant).toBe('not-found');
    expect(error.props.onRetry).toBeUndefined();
  });

  it('renders the plan summary, quota windows, key routing, and billing history', async () => {
    state.detail.mockResolvedValue(subscription());
    state.usage.mockResolvedValue(usage(82));
    state.billing.mockResolvedValue(
      billingPage([['billing-1', 'Coding plan: MiniMax Token Plan Plus']], null, false)
    );
    const view = await mountScreen();
    await waitFor(() => {
      const rendered = texts(view.renderer);
      return rendered.includes('82%') && rendered.includes('Coding plan: MiniMax Token Plan Plus');
    });

    const rendered = texts(view.renderer);
    expect(view.renderer.root.findByType('ScreenHeader').props.title).toBe(
      'MiniMax Token Plan Plus'
    );
    expect(rendered).toContain(i18n.t('codingPlans.sectionSummary'));
    expect(rendered).toContain(i18n.t('codingPlans.sectionQuota'));
    expect(rendered).toContain(i18n.t('profile.providerKeys.apiKeyLabel'));
    expect(rendered).toContain(i18n.t('kiloPass.manage.billingHistory'));
    expect(rendered).toContain(i18n.t('codingPlans.priceMonthly', { amount: '$20' }));
    expect(rendered).toContain(i18n.t('profile.credits'));
    expect(rendered).toContain('MiniMax via Kilo Gateway');
    expect(rendered).toContain(i18n.t('codingPlans.installedByok'));
    expect(rendered).toContain('82%');
    expect(rendered).toContain(i18n.t('codingPlans.remaining'));
    expect(rendered).toContain('Coding plan: MiniMax Token Plan Plus');
    expect(view.renderer.root.findAllByType('RefreshControl')).toHaveLength(1);
    expect(
      view.renderer.root.findAllByType('AccessibleStatus').map(node => node.props.message)
    ).not.toContain(i18n.t('codingPlans.quotaLow'));
    expect(rendered.join(' ')).not.toMatch(/buy|purchase|checkout|cancel subscription/i);
    expect(view.renderer.root.findAllByType('Button')).toHaveLength(0);
  });

  it('shows low-quota treatment at ten percent with a remaining-quota bar', async () => {
    state.detail.mockResolvedValue(subscription());
    const lowUsage = usage(10);
    const [firstWindow] = lowUsage.subscription.windows;
    if (firstWindow === undefined) {
      throw new Error('Expected a quota window');
    }
    const weekly = { ...firstWindow, id: 'weekly', remainingPercent: 5 };
    lowUsage.subscription.windows.push(weekly);
    state.usage.mockResolvedValue(lowUsage);
    state.billing.mockResolvedValue(billingPage([], null, false));
    const view = await mountScreen();
    await waitFor(() => texts(view.renderer).includes(i18n.t('codingPlans.quotaLow')));

    const warnings = view.renderer.root
      .findAllByType('AccessibleStatus')
      .filter(node => node.props.message === i18n.t('codingPlans.quotaLow'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.props.tone).toBe('error');
    const progress = view.renderer.root.findAllByProps({ accessibilityRole: 'progressbar' });
    expect(progress).toHaveLength(2);
    expect(progress[0]?.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 10 });
    expect(progress[1]?.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 5 });
    const destructive = view.renderer.root.findAll(node =>
      String(node.props.className ?? '').includes('bg-destructive')
    );
    expect(destructive).toHaveLength(2);
  });

  it('shows the empty billing history and missing managed key copy', async () => {
    state.detail.mockResolvedValue(subscription({ hasInstalledByokKey: false }));
    state.usage.mockResolvedValue(usage(82));
    state.billing.mockResolvedValue(billingPage([], null, false));
    const view = await mountScreen();
    await waitFor(() =>
      texts(view.renderer).includes(i18n.t('kiloPass.manage.billingHistoryEmpty'))
    );

    const rendered = texts(view.renderer);
    expect(view.renderer.root.findAllByType('EmptyState')).toHaveLength(1);
    expect(rendered).toContain(i18n.t('codingPlans.noInstalledByok', { provider: 'MiniMax' }));
    expect(rendered).toContain(i18n.t('codingPlans.noManagedRouting'));
  });

  it('loads the next billing page by cursor and deduplicates entries by id', async () => {
    state.detail.mockResolvedValue(subscription());
    state.usage.mockResolvedValue(usage(82));
    state.billing
      .mockResolvedValueOnce(
        billingPage(
          [
            ['entry-a', 'Entry A'],
            ['entry-b', 'Entry B'],
          ],
          '2',
          true
        )
      )
      .mockResolvedValueOnce(
        billingPage(
          [
            ['entry-b', 'Entry B'],
            ['entry-c', 'Entry C'],
          ],
          null,
          false
        )
      );
    const view = await mountScreen();
    await waitFor(() => texts(view.renderer).includes('Entry B'));

    const loadMore = view.renderer.root
      .findAllByType('Button')
      .find(node => node.props.accessibilityLabel === i18n.t('common.loadMore'));
    if (loadMore === undefined) {
      throw new Error('Expected the load-more button to be rendered');
    }
    act(() => {
      (loadMore.props.onPress as () => void)();
    });
    await waitFor(() => texts(view.renderer).includes('Entry C'));

    expect(state.billing).toHaveBeenNthCalledWith(1, undefined);
    expect(state.billing).toHaveBeenNthCalledWith(2, '2');
    expect(texts(view.renderer).filter(text => text === 'Entry B')).toHaveLength(1);
    expect(
      view.renderer.root
        .findAllByType('Button')
        .some(node => node.props.accessibilityLabel === i18n.t('common.loadMore'))
    ).toBe(false);
  });
});
