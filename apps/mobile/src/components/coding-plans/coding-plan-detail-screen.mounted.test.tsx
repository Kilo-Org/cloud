/* eslint-disable max-lines -- detail states, quota gating, and paged billing share one mounted harness. */
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import {
  type CodingPlanBillingHistoryEntry,
  type CodingPlanSubscription,
  formatCodingPlanBillingAmount,
} from '@/lib/billing/coding-plans';
import { formatPrefixedUsd } from '@/lib/format';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { CodingPlanDetailScreen, CodingPlanDetailView } from './coding-plan-detail-screen';

const props = vi.hoisted(() => ({
  detailInputs: [] as unknown[],
  billingInputs: [] as unknown[],
  billingOptions: [] as Record<string, unknown>[],
  detail: {
    isPending: false,
    isError: false,
    data: undefined as CodingPlanSubscription | undefined,
    isFetching: false,
    error: undefined as unknown,
    refetch: vi.fn(),
  },
  billing: {
    isPending: false,
    isError: false,
    data: undefined as
      | {
          pages: {
            entries: CodingPlanBillingHistoryEntry[];
            hasMore: boolean;
            cursor: string | null;
          }[];
        }
      | undefined,
    isFetching: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    hasNextPage: false,
    error: undefined as unknown,
    refetch: vi.fn(),
    fetchNextPage: vi.fn(),
  },
}));

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: unknown) => {
    props.detailInputs.push(options);
    return props.detail;
  },
  useInfiniteQuery: (options: Record<string, unknown>) => {
    props.billingOptions.push(options);
    return props.billing;
  },
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    codingPlans: {
      getSubscriptionDetail: {
        queryOptions: (input: unknown) => {
          props.detailInputs.push(input);
          return { queryKey: ['codingPlans', 'getSubscriptionDetail', input] };
        },
      },
      getBillingHistory: {
        infiniteQueryOptions: (input: unknown, options: Record<string, unknown>) => {
          props.billingInputs.push(input);
          props.billingOptions.push(options);
          return { queryKey: ['codingPlans', 'getBillingHistory', input], ...options };
        },
      },
    },
  }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => 'online',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ destructive: '#ff0000' }),
}));
vi.mock('@/components/coding-plans/coding-plan-usage', () => ({
  CodingPlanUsage: 'CodingPlanUsage',
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({
  Card: ({ children }: { children?: ReactNode }) => createElement('Card', null, children),
}));
vi.mock('@/components/ui/icons', () => ({ AlertCircle: 'AlertCircle', Receipt: 'Receipt' }));
vi.mock('@/components/ui/kv-row', () => ({
  KvRow: (rowProps: Record<string, unknown>) => createElement('KvRow', rowProps),
}));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: ({ children }: { children?: ReactNode }) => createElement('RowGroup', null, children),
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({
  Section: ({ label, children }: { label?: string; children?: ReactNode }) =>
    createElement('Section', { label }, label, children),
}));
vi.mock('@/components/ui/section-header-skeleton', () => ({
  SectionHeaderSkeleton: 'SectionHeaderSkeleton',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

function subscription(overrides: Partial<CodingPlanSubscription> = {}): CodingPlanSubscription {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    planId: 'minimax-token-plan-plus',
    planName: 'Token Plan Plus',
    providerName: 'MiniMax',
    providerId: 'minimax',
    routeLabel: 'MiniMax via Kilo Gateway',
    features: [],
    canQueryUsage: true,
    hasInstalledByokKey: true,
    status: 'active',
    billingPeriodDays: 30,
    currentPeriodStart: '2026-01-01T00:00:00.000Z',
    currentPeriodEnd: '2026-01-31T00:00:00.000Z',
    creditRenewalAt: '2026-02-20T12:00:00.000Z',
    cancelAtPeriodEnd: false,
    paymentGraceExpiresAt: null,
    canceledAt: null,
    cancellationReason: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    costKiloCredits: 20,
    ...overrides,
  };
}

function creditEntry(
  overrides: Partial<CodingPlanBillingHistoryEntry> = {}
): CodingPlanBillingHistoryEntry {
  return {
    kind: 'credits',
    id: 'tx-1',
    date: '2026-01-15T12:00:00.000Z',
    amountMicrodollars: 1_500_000,
    description: 'Coding plan: MiniMax Token Plan Plus',
    ...overrides,
  };
}

function billingPages(entries: CodingPlanBillingHistoryEntry[], hasMore = false) {
  return { pages: [{ entries, hasMore, cursor: hasMore ? 'cursor-2' : null }] };
}

async function renderScreen(subscriptionId = '00000000-0000-4000-8000-000000000001') {
  const mounted: { renderer?: ReactTestRenderer } = {};
  await act(async () => {
    mounted.renderer = TestRenderer.create(
      createElement(CodingPlanDetailScreen, { subscriptionId })
    );
    await Promise.resolve();
  });
  if (mounted.renderer === undefined) {
    throw new Error('detail screen did not mount');
  }
  return mounted.renderer;
}

function kvRows(renderer: ReactTestRenderer) {
  return renderer.root.findAllByType('KvRow');
}

function rowByLabel(renderer: ReactTestRenderer, label: string) {
  return kvRows(renderer).find(node => node.props.label === label);
}

function textContents(renderer: ReactTestRenderer): string[] {
  return renderer.root
    .findAllByType('Text')
    .map(node =>
      node.children.filter((child): child is string => typeof child === 'string').join('')
    );
}

beforeEach(() => {
  props.detailInputs.length = 0;
  props.billingInputs.length = 0;
  props.billingOptions.length = 0;
  props.detail.isPending = false;
  props.detail.isError = false;
  props.detail.data = undefined;
  props.detail.isFetching = false;
  props.detail.error = undefined;
  props.detail.refetch.mockReset();
  props.billing.isPending = false;
  props.billing.isError = false;
  props.billing.data = billingPages([]);
  props.billing.isFetching = false;
  props.billing.isFetchingNextPage = false;
  props.billing.isFetchNextPageError = false;
  props.billing.hasNextPage = false;
  props.billing.error = undefined;
  props.billing.refetch.mockReset();
  props.billing.fetchNextPage.mockReset();
});

let rendered: ReactTestRenderer | undefined = undefined;
afterEach(() => {
  rendered?.unmount();
  rendered = undefined;
});

describe('CodingPlanDetailView', () => {
  it('renders the subscription overview and billing section without query hooks', async () => {
    const noop = vi.fn<() => void>();
    const mounted: { view?: ReactTestRenderer } = {};
    await act(async () => {
      mounted.view = TestRenderer.create(
        createElement(CodingPlanDetailView, {
          subscription: subscription(),
          billingState: { kind: 'empty', stale: false },
          billingHasMore: false,
          billingIsRetentionLimited: false,
          billingIsLoadingMore: false,
          billingIsFetchNextPageError: false,
          billingIsPermanentError: false,
          onRetryBilling: noop,
          onLoadMoreBilling: noop,
          onRetryNextBillingPage: noop,
        })
      );
      await Promise.resolve();
    });
    rendered = mounted.view;

    expect(rendered?.root.findByType('ScreenHeader').props.title).toBe('MiniMax Token Plan Plus');
    expect(rendered?.root.findByType('ScreenHeader').props.subtitle).toBeUndefined();
    expect(rendered && textContents(rendered)).toContain(
      i18n.t('kiloPass.manage.billingHistoryEmpty')
    );
  });
});

describe('CodingPlanDetailScreen', () => {
  it('queries detail and billing by subscription id and shows the loading skeleton', async () => {
    props.detail.isPending = true;
    props.billing.isPending = true;
    props.billing.data = undefined;
    rendered = await renderScreen();

    expect(props.detailInputs).toContainEqual({
      subscriptionId: '00000000-0000-4000-8000-000000000001',
    });
    expect(props.billingInputs).toContainEqual({
      subscriptionId: '00000000-0000-4000-8000-000000000001',
    });
    const nextPageOption = props.billingOptions.find(
      options => typeof options.getNextPageParam === 'function' && 'maxPages' in options
    );
    expect(nextPageOption?.maxPages).toBe(5);
    const nextPageParam = nextPageOption?.getNextPageParam as
      | ((
          page: { hasMore: boolean; cursor: string | null },
          pages: unknown[]
        ) => string | undefined)
      | undefined;
    expect(nextPageParam?.({ hasMore: true, cursor: 'cursor-2' }, [{}])).toBe('cursor-2');
    expect(nextPageParam?.({ hasMore: false, cursor: 'cursor-2' }, [{}])).toBeUndefined();
    expect(
      nextPageParam?.({ hasMore: true, cursor: 'cursor-2' }, [{}, {}, {}, {}, {}])
    ).toBeUndefined();
    expect(rendered.root.findByType('ScreenHeader').props.title).toBe(
      i18n.t('codingPlans.detailTitle')
    );
    expect(rendered.root.findAllByType('RowSkeleton').length).toBeGreaterThan(0);
    expect(rendered.root.findAllByType('SectionHeaderSkeleton')).toHaveLength(2);
  });

  it('shows a retryable error that refetches detail and a failed billing read', async () => {
    props.detail.isError = true;
    props.detail.error = new Error('network');
    props.billing.isError = true;
    props.billing.data = undefined;
    props.billing.error = new Error('network');
    rendered = await renderScreen();

    const error = rendered.root.findByType('QueryError');
    expect(error.props.variant).toBe('neutral');
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(props.detail.refetch).toHaveBeenCalledTimes(1);
    expect(props.billing.refetch).toHaveBeenCalledTimes(1);
  });

  it('omits retry for a permanent permission error', async () => {
    props.detail.isError = true;
    props.detail.error = { name: 'TRPCClientError', data: { code: 'FORBIDDEN', message: 'no' } };
    rendered = await renderScreen();

    const error = rendered.root.findByType('QueryError');
    expect(error.props.variant).toBe('permission');
    expect(error.props.onRetry).toBeUndefined();
  });

  it('renders status, price, billing date, attention note, quota, and API key setup', async () => {
    props.detail.data = subscription({ status: 'past_due' });
    props.billing.data = billingPages([creditEntry()]);
    rendered = await renderScreen();

    const header = rendered.root.findByType('ScreenHeader');
    expect(header.props.title).toBe('MiniMax Token Plan Plus');
    expect(header.props.subtitle).toBeUndefined();
    expect(header.props.backFallback).toBe('/(app)/(tabs)/(3_profile)/coding-plans');

    const price = formatPrefixedUsd(20, i18n.language, {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    });
    expect(rowByLabel(rendered, i18n.t('common.status'))?.props.value).toBe(
      i18n.t('kiloPass.statusPastDue')
    );
    expect(rowByLabel(rendered, i18n.t('codingPlans.priceLabel'))?.props.value).toBe(
      i18n.t('codingPlans.priceMonthly', { amount: isolateLtrBidiText(price) })
    );
    expect(
      rowByLabel(rendered, i18n.t('codingPlans.billingDateGraceExpires'))?.props.value
    ).toBeDefined();
    expect(rendered.root.findByType('AccessibleStatus').props.message).toBe(
      i18n.t('codingPlans.attentionPastDue', {
        date: rowByLabel(rendered, i18n.t('codingPlans.billingDateGraceExpires'))?.props.value,
      })
    );

    const usage = rendered.root.findByType('CodingPlanUsage');
    expect(usage.props.subscriptionId).toBe('00000000-0000-4000-8000-000000000001');
    expect(usage.props.variant).toBe('full');
    expect(rowByLabel(rendered, i18n.t('codingPlans.setupLabel'))?.props.value).toBe(
      i18n.t('codingPlans.setupConfigured')
    );
    expect(rowByLabel(rendered, i18n.t('codingPlans.routingLabel'))?.props.value).toBe(
      'MiniMax via Kilo Gateway'
    );

    const billingRow = rowByLabel(rendered, creditEntry().description);
    expect(billingRow?.props.value).toBe(
      isolateLtrBidiText(formatCodingPlanBillingAmount(1_500_000, i18n.language))
    );
  });

  it('does not query or render quota when canQueryUsage is false', async () => {
    props.detail.data = subscription({
      canQueryUsage: false,
      hasInstalledByokKey: false,
    });
    rendered = await renderScreen();

    expect(rendered.root.findAllByType('CodingPlanUsage')).toEqual([]);
    expect(rowByLabel(rendered, i18n.t('codingPlans.setupLabel'))?.props.value).toBe(
      i18n.t('codingPlans.setupNotConfigured', { plan: 'MiniMax Coding Plan' })
    );
    expect(rowByLabel(rendered, i18n.t('codingPlans.routingLabel'))?.props.value).toBe(
      i18n.t('codingPlans.routingNotConfigured')
    );
  });

  it('shows empty, first-page error, and retry for billing history', async () => {
    props.detail.data = subscription();
    props.billing.data = billingPages([]);
    rendered = await renderScreen();
    expect(textContents(rendered)).toContain(i18n.t('kiloPass.manage.billingHistoryEmpty'));
    rendered.unmount();

    props.billing.isError = true;
    props.billing.data = undefined;
    props.billing.error = new Error('network');
    rendered = await renderScreen();
    expect(rendered.root.findByType('AccessibleStatus').props.message).toBe(
      i18n.t('kiloPass.manage.billingHistoryError')
    );
    const retry = rendered.root.findByType('Button');
    expect(retry.props.accessibilityLabel).toBe(i18n.t('common.retry'));
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(props.billing.refetch).toHaveBeenCalledTimes(1);
  });

  it('loads the next billing page and keeps entries when that page fails', async () => {
    props.detail.data = subscription();
    props.billing.data = billingPages([creditEntry()], true);
    props.billing.hasNextPage = true;
    rendered = await renderScreen();

    const loadMore = rendered.root.findByType('Button');
    expect(loadMore.props.accessibilityLabel).toBe(i18n.t('common.loadMore'));
    act(() => {
      (loadMore.props.onPress as () => void)();
    });
    expect(props.billing.fetchNextPage).toHaveBeenCalledTimes(1);

    rendered.unmount();
    props.billing.isFetchNextPageError = true;
    props.billing.isError = true;
    props.billing.error = new Error('network');
    rendered = await renderScreen();

    expect(rowByLabel(rendered, creditEntry().description)).toBeDefined();
    expect(rendered.root.findByType('AccessibleStatus').props.message).toBe(
      i18n.t('common.couldNotLoadMore')
    );
    const retry = rendered.root.findByType('Button');
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(props.billing.fetchNextPage).toHaveBeenCalledTimes(2);
  });

  it('reports a permanent next-page error without a Load more or Retry action', async () => {
    props.detail.data = subscription();
    props.billing.data = billingPages([creditEntry()], true);
    props.billing.hasNextPage = true;
    props.billing.isFetchNextPageError = true;
    props.billing.isError = true;
    props.billing.error = { name: 'TRPCClientError', data: { code: 'FORBIDDEN', message: 'no' } };
    rendered = await renderScreen();

    expect(rendered.root.findByType('AccessibleStatus').props.message).toBe(
      i18n.t('common.couldNotLoadMore')
    );
    expect(rendered.root.findAllByType('Button')).toEqual([]);
  });

  it('names the retention limit when billing history stops at the page bound', async () => {
    props.detail.data = subscription();
    props.billing.data = {
      pages: Array.from({ length: 5 }, (_, index) => ({
        entries: [creditEntry({ id: `tx-${index}` })],
        hasMore: index === 4,
        cursor: index === 4 ? 'cursor-6' : `cursor-${index + 2}`,
      })),
    };
    props.billing.hasNextPage = false;
    rendered = await renderScreen();

    expect(textContents(rendered)).toContain(i18n.t('codingPlans.billingHistoryRetentionLimit'));
    expect(rendered.root.findAllByType('Button')).toEqual([]);
  });
});
