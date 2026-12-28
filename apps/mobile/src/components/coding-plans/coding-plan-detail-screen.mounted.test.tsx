import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type CodingPlanUsageState } from '@/lib/billing/coding-plans';
import { formatDate, formatPercent, formatPrefixedMoney } from '@/lib/format';
import { CODING_PLANS_HREF } from '@/lib/profile-navigation';
import { parseTimestamp } from '@/lib/utils';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { CodingPlanDetailScreen } from './coding-plan-detail-screen';
import { renderCodingPlanDetailView } from './coding-plan-detail-screen.test-helpers';
import { formatTimestamp, subscription, texts } from './coding-plans-screen.test-helpers';

const state = vi.hoisted(() => ({
  detail: vi.fn<() => Promise<unknown>>(),
  usage: vi.fn<() => Promise<unknown>>(),
  billing: vi.fn<(cursor?: string) => Promise<unknown>>(),
}));

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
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
vi.mock('@/components/ui/card', () => ({
  Card: ({ children }: { children?: ReactNode }) => createElement('Card', null, children),
}));
vi.mock('@/components/ui/kv-row', () => ({
  KvRow: ({ label, value, trailing }: { label: string; value: string; trailing?: ReactNode }) =>
    createElement(
      'KvRow',
      { label, value },
      createElement('Text', null, label),
      createElement('Text', null, value),
      trailing
    ),
}));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: ({ children }: { children?: ReactNode }) => createElement('RowGroup', null, children),
}));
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
vi.mock('@/components/ui/section-header-skeleton', () => ({
  SectionHeaderSkeleton: 'SectionHeaderSkeleton',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/icons', () => ({ Code: 'Code' }));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    codingPlans: {
      getSubscriptionDetail: {
        queryOptions: (input: { subscriptionId: string }) => ({
          queryKey: ['codingPlans', 'getSubscriptionDetail', input.subscriptionId],
          queryFn: () => state.detail(),
        }),
      },
      getUsage: {
        queryOptions: (input: { subscriptionId: string }) => ({
          queryKey: ['codingPlans', 'getUsage', input.subscriptionId],
          queryFn: () => state.usage(),
        }),
      },
      getBillingHistory: {
        infiniteQueryOptions: (
          input: { subscriptionId: string },
          options: Record<string, unknown>
        ) => ({
          queryKey: ['codingPlans', 'getBillingHistory', input.subscriptionId],
          initialPageParam: undefined,
          queryFn: ({ pageParam }: { pageParam?: string }) => state.billing(pageParam),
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
  useRouteForegroundRefresh: () => undefined,
}));
vi.mock('@/lib/organization-invoice-error-variant', () => ({
  selectInvoiceErrorVariant: () => 'neutral',
}));

let mounted: Awaited<ReturnType<typeof renderWithProviders>> | undefined = undefined;

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  state.detail.mockReset();
  state.usage.mockReset();
  state.billing.mockReset();
});

describe('CodingPlanDetailView', () => {
  it('renders the loading skeleton with the Coding Plans back fallback', async () => {
    const { renderer, unmount } = await renderCodingPlanDetailView({
      state: { kind: 'loading' },
    });

    expect(renderer.root.findByType('ScreenHeader').props.backFallback).toBe(CODING_PLANS_HREF);
    expect(renderer.root.findAllByType('RowSkeleton').length).toBeGreaterThan(0);
    expect(renderer.root.findAllByType('Skeleton').length).toBeGreaterThan(0);
    unmount();
  });

  it('renders the empty state without purchase or billing actions', async () => {
    const { renderer, unmount } = await renderCodingPlanDetailView({
      state: { kind: 'empty' },
    });

    expect(renderer.root.findByType('ScreenHeader').props.backFallback).toBe(CODING_PLANS_HREF);
    const empty = renderer.root.findByType('EmptyState');
    expect(empty.props.title).toBe(i18n.t('codingPlans.detail.emptyTitle'));
    expect(empty.props.description).toBe(i18n.t('codingPlans.detail.emptyDescription'));
    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
    unmount();
  });

  it('shows retry on a retryable error and omits it for a permanent error', async () => {
    const onRetryDetail = vi.fn<() => void>();
    const first = await renderCodingPlanDetailView({
      state: { kind: 'error' },
      onRetryDetail,
    });

    const error = first.renderer.root.findByType('QueryError');
    expect(error.props.variant).toBe('neutral');
    expect(error.props.onRetry).toBe(onRetryDetail);
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(onRetryDetail).toHaveBeenCalledTimes(1);
    first.unmount();

    const second = await renderCodingPlanDetailView({
      state: { kind: 'error' },
      detailErrorVariant: 'permission',
      isPermanentDetailError: true,
    });
    expect(second.renderer.root.findByType('QueryError').props.onRetry).toBeUndefined();
    second.unmount();
  });

  it('renders the plan summary, key routing, quota windows, and paged billing history', async () => {
    const onLoadMoreBilling = vi.fn<() => void>();
    const { renderer, unmount } = await renderCodingPlanDetailView({ onLoadMoreBilling });
    const rendered = texts(renderer);
    const joined = rendered.join(' ');
    const billingDate = formatTimestamp('2026-02-20T12:00:00.000Z');
    const quotaReset = formatDate(parseTimestamp('2026-01-31T18:00:00.000Z'), i18n.language, {
      dateStyle: 'medium',
      timeStyle: 'short',
    });

    expect(renderer.root.findByType('ScreenHeader').props.backFallback).toBe(CODING_PLANS_HREF);
    expect(rendered).toContain('MiniMax Token Plan Plus');
    expect(rendered).toContain(i18n.t('agentChat.contextUsage.provider'));
    expect(rendered).toContain('MiniMax');
    expect(rendered).toContain(i18n.t('organization.hub.plan'));
    expect(rendered).toContain('Token Plan Plus');
    expect(rendered).toContain(i18n.t('codingPlans.priceMonthly', { amount: '$20' }));
    expect(rendered).toContain(i18n.t('codingPlans.detail.paymentSource'));
    expect(rendered).toContain(i18n.t('profile.credits'));
    expect(rendered).toContain(i18n.t('codingPlans.billingDateRenewsAt'));
    expect(rendered).toContain(billingDate);
    expect(rendered).toContain(i18n.t('codingPlans.detail.apiKeyConfiguration'));
    expect(rendered).toContain(i18n.t('codingPlans.detail.setup'));
    expect(rendered).toContain(i18n.t('codingPlans.detail.byokConfigured'));
    expect(rendered).toContain(i18n.t('codingPlans.detail.routing'));
    expect(rendered).toContain('MiniMax via Kilo Gateway');
    expect(rendered).toContain(i18n.t('codingPlans.detail.currentQuota'));
    expect(rendered).toContain(i18n.t('codingPlans.detail.quotaDescription'));
    expect(rendered).toContain(i18n.t('codingPlans.detail.quotaWindowHour', { value: 5 }));
    expect(rendered).toContain(formatPercent(62, i18n.language));
    expect(rendered).toContain(i18n.t('common.remaining'));
    expect(rendered).toContain(i18n.t('codingPlans.detail.quotaResetsAt', { date: quotaReset }));
    expect(rendered).toContain(i18n.t('kiloPass.manage.billingHistory'));
    expect(rendered).toContain('Coding Plan credits');
    expect(rendered).toContain(formatPrefixedMoney(20, i18n.language));
    expect(rendered).toContain(
      formatDate(parseTimestamp('2026-01-15T12:00:00.000Z'), i18n.language, {
        dateStyle: 'medium',
      })
    );
    expect(renderer.root.findAllByType('AccessibleStatus')).toHaveLength(0);

    const loadMore = renderer.root.findByType('Button');
    expect(loadMore.props.accessibilityLabel).toBe(i18n.t('common.loadMore'));
    act(() => {
      (loadMore.props.onPress as () => void)();
    });
    expect(onLoadMoreBilling).toHaveBeenCalledTimes(1);
    expect(joined).not.toMatch(/buy|purchase|checkout|manage on web|external/i);
    unmount();
  });

  it('highlights a low-quota window visually and accessibly', async () => {
    const lowUsage: CodingPlanUsageState = {
      kind: 'ready',
      windows: [
        {
          id: 'five_hour',
          remainingPercent: 10,
          resetsAt: '2026-01-31T18:00:00.000Z',
          period: { unit: 'hour', value: 5 },
        },
      ],
    };
    const { renderer, unmount } = await renderCodingPlanDetailView({ usage: lowUsage });
    const lowMessage = i18n.t('codingPlans.detail.lowQuota', {
      percent: formatPercent(10, i18n.language),
    });
    const classNames = renderer.root
      .findAll(node => typeof node.type === 'string')
      .map(node => String(node.props.className ?? ''))
      .join(' ');

    expect(classNames).toContain('bg-danger-tile-bg');
    expect(classNames).toContain('border-danger-tile-border');
    expect(classNames).toContain('text-destructive');
    expect(texts(renderer)).toContain(i18n.t('codingPlans.detail.lowQuotaLabel'));
    const status = renderer.root.findByType('AccessibleStatus');
    expect(status.props).toMatchObject({ message: lowMessage, tone: 'error' });
    expect(texts(renderer)).toContain(lowMessage);
    unmount();
  });

  it('keeps the plan summary visible with an inline billing history retry', async () => {
    const onRetryBilling = vi.fn<() => void>();
    const { renderer, unmount } = await renderCodingPlanDetailView({
      billing: { kind: 'error', retryable: true },
      onRetryBilling,
    });

    expect(texts(renderer)).toContain('MiniMax Token Plan Plus');
    expect(texts(renderer)).toContain(i18n.t('kiloPass.manage.billingHistoryError'));
    const retry = renderer.root.findByType('Button');
    expect(retry.props.accessibilityLabel).toBe(i18n.t('common.retry'));
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(onRetryBilling).toHaveBeenCalledTimes(1);
    unmount();
  });
});

describe('CodingPlanDetailScreen', () => {
  it('does not query usage when the subscription cannot query usage', async () => {
    state.detail.mockResolvedValueOnce(subscription({ canQueryUsage: false }));
    state.billing.mockResolvedValueOnce({ entries: [], hasMore: false, cursor: null });
    const view = await renderWithProviders(
      createElement(CodingPlanDetailScreen, { subscriptionId: 'sub-active' })
    );
    mounted = view;
    await waitFor(() => texts(view.renderer).includes('MiniMax Token Plan Plus'));

    expect(state.usage).not.toHaveBeenCalled();
    expect(state.billing).toHaveBeenCalledTimes(1);
  });

  it('shows an inline billing retry without blocking the plan summary', async () => {
    state.detail.mockResolvedValueOnce(subscription({ canQueryUsage: false }));
    state.billing.mockRejectedValueOnce(new Error('billing failed')).mockResolvedValueOnce({
      entries: [
        {
          kind: 'credits',
          id: 'tx-1',
          date: '2026-01-15T12:00:00.000Z',
          amountMicrodollars: 20_000_000,
          description: 'Coding Plan credits',
        },
      ],
      hasMore: false,
      cursor: null,
    });
    const view = await renderWithProviders(
      createElement(CodingPlanDetailScreen, { subscriptionId: 'sub-active' })
    );
    mounted = view;
    await waitFor(() => texts(view.renderer).includes('MiniMax Token Plan Plus'));
    await waitFor(() =>
      texts(view.renderer).includes(i18n.t('kiloPass.manage.billingHistoryError'))
    );
    expect(texts(view.renderer)).toContain('MiniMax Token Plan Plus');

    const retry = view.renderer.root.findByType('Button');
    act(() => {
      (retry.props.onPress as () => void)();
    });
    await waitFor(() => texts(view.renderer).includes('Coding Plan credits'));
    expect(state.billing).toHaveBeenCalledTimes(2);
  });
});
