/* eslint-disable max-lines -- list states, quota rows, and row navigation share one mounted harness. */
import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { type CodingPlansListState, deriveCodingPlansListState } from '@/lib/billing/coding-plans';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { CodingPlansListView } from './coding-plans-screen';
import { formatTimestamp, subscription, texts } from './coding-plans-screen.test-helpers';

vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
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
vi.mock('@/components/ui/icons', () => ({ Code: 'Code' }));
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
vi.mock('@/components/ui/row-frame', () => ({
  RowFrame: (props: { children?: ReactNode; footer?: ReactNode; onPress?: () => void }) =>
    createElement(
      'RowFrame',
      { onPress: props.onPress },
      props.children ?? null,
      props.footer ?? null
    ),
}));
vi.mock('@/components/coding-plans/coding-plan-usage', () => ({
  CodingPlanUsage: 'CodingPlanUsage',
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    codingPlans: { listSubscriptions: { queryOptions: () => ({}) } },
  }),
}));
vi.mock('@/lib/hooks/use-manual-refresh', () => ({
  useManualRefresh: () => [false, vi.fn<() => void>()],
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

type ViewProps = {
  state: CodingPlansListState;
  errorVariant?: 'neutral' | 'offline' | 'permission';
  isPermanentError?: boolean;
  isRetrying?: boolean;
  onRetry?: () => void;
  refreshing?: boolean;
  onRefresh?: () => void;
  onOpenSubscription?: (subscriptionId: string) => void;
};

function renderView(props: ViewProps) {
  const onRetry = props.onRetry ?? vi.fn<() => void>();
  const onRefresh = props.onRefresh ?? vi.fn<() => void>();
  return renderWithProviders(
    createElement(CodingPlansListView, {
      state: props.state,
      errorVariant: props.errorVariant ?? 'neutral',
      isPermanentError: props.isPermanentError ?? false,
      isRetrying: props.isRetrying ?? false,
      onRetry,
      refreshing: props.refreshing ?? false,
      onRefresh,
      onOpenSubscription: props.onOpenSubscription,
    })
  );
}

describe('CodingPlansListView', () => {
  it('renders the loading state as RowSkeleton rows inside a RowGroup', async () => {
    const { renderer, unmount } = await renderView({ state: { kind: 'loading' } });

    expect(renderer.root.findAllByType('RowGroup')).toHaveLength(1);
    expect(renderer.root.findAllByType('RowSkeleton')).toHaveLength(3);
    expect(renderer.root.findAllByType('QueryError')).toHaveLength(0);
    expect(renderer.root.findAllByType('EmptyState')).toHaveLength(0);
    expect(renderer.root.findAllByType('RowFrame')).toHaveLength(0);
    unmount();
  });

  it('renders the empty state without a purchase action', async () => {
    const { renderer, unmount } = await renderView({ state: { kind: 'empty', stale: false } });

    const empty = renderer.root.findByType('EmptyState');
    expect(empty.props.title).toBe(i18n.t('codingPlans.emptyTitle'));
    expect(empty.props.description).toBe(i18n.t('codingPlans.emptyDescription'));
    expect(empty.props.action).toBeUndefined();
    expect(renderer.root.findAllByType('RowFrame')).toHaveLength(0);
    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
    unmount();
  });

  it('shows the retryable error state with its connectivity variant and retry', async () => {
    const onRetry = vi.fn<() => void>();
    const { renderer, unmount } = await renderView({
      state: { kind: 'error' },
      errorVariant: 'offline',
      onRetry,
    });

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
      errorVariant: 'permission',
      isPermanentError: true,
    });

    const error = renderer.root.findByType('QueryError');
    expect(error.props.variant).toBe('permission');
    expect(error.props.onRetry).toBeUndefined();
    unmount();
  });

  it('groups live and ended subscriptions with statuses, dates, notes, and route labels', async () => {
    const active = subscription({
      id: 'sub-active',
      status: 'active',
      creditRenewalAt: '2026-02-20T12:00:00.000Z',
    });
    const cancelling = subscription({
      id: 'sub-cancelling',
      planName: 'Token Plan Max',
      cancelAtPeriodEnd: true,
      currentPeriodEnd: '2026-01-31T12:00:00.000Z',
    });
    const pastDue = subscription({
      id: 'sub-past-due',
      providerName: 'BytePlus',
      planName: 'Enterprise Coding Plan Lite',
      routeLabel: 'BytePlus via Kilo Gateway',
      status: 'past_due',
      paymentGraceExpiresAt: '2026-01-15T12:00:00.000Z',
    });
    const canceled = subscription({
      id: 'sub-canceled',
      providerName: 'BytePlus',
      planName: 'Enterprise Coding Plan Pro',
      routeLabel: 'BytePlus via Kilo Gateway',
      canQueryUsage: false,
      status: 'canceled',
      canceledAt: '2026-01-02T12:00:00.000Z',
      creditRenewalAt: '2026-03-20T12:00:00.000Z',
    });
    const state = deriveCodingPlansListState({
      isPending: false,
      isError: false,
      data: [active, cancelling, pastDue, canceled],
    });
    const onRefresh = vi.fn<() => void>();
    const { renderer, unmount } = await renderView({ state, onRefresh });

    const rendered = texts(renderer);
    expect(renderer.root.findAllByType('RowFrame')).toHaveLength(4);
    expect(renderer.root.findAllByType('CodingPlanUsage')).toHaveLength(3);
    expect(renderer.root.findAllByType('Section').map(node => node.props.label)).toEqual([
      'Active plans',
      'Ended plans',
    ]);
    expect(rendered).toContain('MiniMax Token Plan Plus');
    expect(rendered).toContain('MiniMax Token Plan Max');
    expect(rendered).toContain('BytePlus Enterprise Coding Plan Lite');
    expect(rendered).toContain('BytePlus Enterprise Coding Plan Pro');
    expect(rendered).toContain(
      i18n.t('codingPlans.priceMonthly', { amount: isolateLtrBidiText('$20') })
    );
    expect(rendered).toContain(i18n.t('kiloPass.statusActive'));
    expect(rendered).toContain(i18n.t('organization.kiloPass.canceling'));
    expect(rendered).toContain(i18n.t('kiloPass.statusPastDue'));
    expect(rendered).toContain(i18n.t('codingPlans.statusCanceled'));
    expect(rendered).toContain('MiniMax via Kilo Gateway');
    expect(rendered).toContain('BytePlus via Kilo Gateway');
    const classNames = renderer.root
      .findAll(node => typeof node.type === 'string')
      .map(node => String(node.props.className ?? ''))
      .join(' ');
    expect(classNames).toContain('bg-good-tile-bg');
    expect(classNames).toContain('bg-warn-tile-bg');
    expect(classNames).toContain('bg-danger-tile-bg');
    expect(classNames).toContain('bg-hair-soft');

    const activeDate = formatTimestamp('2026-02-20T12:00:00.000Z');
    const cancellingDate = formatTimestamp('2026-01-31T12:00:00.000Z');
    const graceDate = formatTimestamp('2026-01-15T12:00:00.000Z');
    const canceledDate = formatTimestamp('2026-01-02T12:00:00.000Z');
    expect(rendered).toContain(`${i18n.t('codingPlans.billingDateRenewsAt')} ${activeDate}`);
    expect(rendered).toContain(`${i18n.t('codingPlans.billingDateAccessEnds')} ${cancellingDate}`);
    expect(rendered).toContain(`${i18n.t('codingPlans.billingDateGraceExpires')} ${graceDate}`);
    expect(rendered).toContain(`${i18n.t('codingPlans.billingDateEndedAt')} ${canceledDate}`);
    expect(rendered).not.toContain(formatTimestamp('2026-03-20T12:00:00.000Z'));
    expect(rendered).toContain(
      i18n.t('codingPlans.attentionPendingCancellation', { date: cancellingDate })
    );
    expect(rendered).toContain(i18n.t('codingPlans.attentionPastDue', { date: graceDate }));
    expect(
      renderer.root
        .findAllByType('AccessibleStatus')
        .map(node => [node.props.message, node.props.tone])
    ).toEqual([
      [i18n.t('codingPlans.attentionPastDue', { date: graceDate }), 'error'],
      [i18n.t('codingPlans.attentionPendingCancellation', { date: cancellingDate }), 'warn'],
    ]);

    const scroll = renderer.root.findByType('TabScreenScrollView');
    const refresh = scroll.props.refreshControl as {
      type: string;
      props: { onRefresh?: () => void };
    };
    expect(refresh.type).toBe('RefreshControl');
    act(() => {
      refresh.props.onRefresh?.();
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // The list is read-only: no purchase, checkout, or external billing path.
    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
    expect(rendered.join(' ')).not.toMatch(/buy|purchase|checkout|manage on web|external/i);
    unmount();
  });

  it('opens the detail route for a pressed subscription row', async () => {
    const onOpenSubscription = vi.fn<(subscriptionId: string) => void>();
    const state = deriveCodingPlansListState({
      isPending: false,
      isError: false,
      data: [subscription({ id: 'sub-active' })],
    });
    const { renderer, unmount } = await renderView({ state, onOpenSubscription });

    const row = renderer.root.findByType('RowFrame');
    act(() => {
      (row.props.onPress as () => void)();
    });
    expect(onOpenSubscription).toHaveBeenCalledWith('sub-active');
    unmount();
  });

  it('shows a stale notice and Retry above an empty list after a failed refresh', async () => {
    const state = deriveCodingPlansListState({ isPending: false, isError: true, data: [] });
    const onRetry = vi.fn<() => void>();
    const { renderer, unmount } = await renderView({ state, onRetry });

    const empty = renderer.root.findByType('EmptyState');
    expect(empty.props.title).toBe(i18n.t('codingPlans.emptyTitle'));
    expect(empty.props.description).toBe(i18n.t('codingPlans.emptyDescription'));
    expect(texts(renderer)).toContain(i18n.t('codingPlans.staleRefresh'));
    expect(renderer.root.findAllByType('RefreshProgress')).toHaveLength(1);
    const retry = renderer.root.findByType('Button');
    expect(retry.props.accessibilityLabel).toBe(i18n.t('common.retry'));
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('keeps retained rows on a stale refresh and offers Retry inline', async () => {
    const active = subscription();
    const state = deriveCodingPlansListState({
      isPending: false,
      isError: true,
      data: [active],
    });
    const onRetry = vi.fn<() => void>();
    const { renderer, unmount } = await renderView({ state, onRetry });

    expect(renderer.root.findAllByType('RowFrame')).toHaveLength(1);
    expect(texts(renderer)).toContain(i18n.t('codingPlans.staleRefresh'));
    const retry = renderer.root.findByType('Button');
    expect(retry.props.accessibilityLabel).toBe(i18n.t('common.retry'));
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('renders non-monthly and fractional credit pricing', async () => {
    const quarterly = subscription({
      id: 'sub-quarterly',
      billingPeriodDays: 90,
      costKiloCredits: 20,
    });
    const fractional = subscription({
      id: 'sub-fractional',
      planName: 'Token Plan Max',
      billingPeriodDays: 30,
      costKiloCredits: 12.5,
    });
    const state = deriveCodingPlansListState({
      isPending: false,
      isError: false,
      data: [quarterly, fractional],
    });
    const { renderer, unmount } = await renderView({ state });

    const rendered = texts(renderer);
    const joined = rendered.join(' ');
    const twenty = isolateLtrBidiText('$20');
    const twelveFifty = isolateLtrBidiText('$12.50');
    expect(rendered).toContain(i18n.t('codingPlans.priceForDays', { amount: twenty, days: 90 }));
    expect(joined).toContain(`${twenty} every 90 days`);
    expect(joined).not.toContain(`${twenty} per month`);
    expect(rendered).toContain(i18n.t('codingPlans.priceMonthly', { amount: twelveFifty }));
    expect(joined).toContain(`${twelveFifty} per month`);
    expect(joined).not.toContain(`${isolateLtrBidiText('$12.5')} per month`);
    unmount();
  });
});
