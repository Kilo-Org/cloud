import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type CodingPlansListState, deriveCodingPlansListState } from '@/lib/billing/coding-plans';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { CodingPlansListView } from './coding-plans-screen';
import { formatTimestamp, subscription, texts } from './coding-plans-screen.test-helpers';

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
  AccessibleStatus: ({ message }: { message: string | null }) =>
    message === null
      ? null
      : createElement('AccessibleStatus', { message }, createElement('Text', null, message)),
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
  RowFrame: (props: { children?: ReactNode; footer?: ReactNode }) =>
    createElement('RowFrame', null, props.children ?? null, props.footer ?? null),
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
    expect(renderer.root.findAllByType('Section').map(node => node.props.label)).toEqual([
      'Active plans',
      'Ended plans',
    ]);
    expect(rendered).toContain('MiniMax Token Plan Plus');
    expect(rendered).toContain('MiniMax Token Plan Max');
    expect(rendered).toContain('BytePlus Enterprise Coding Plan Lite');
    expect(rendered).toContain('BytePlus Enterprise Coding Plan Pro');
    expect(rendered).toContain(i18n.t('codingPlans.priceMonthly', { amount: '$20' }));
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
    expect(rendered).toContain(i18n.t('codingPlans.priceForDays', { amount: '$20', days: 90 }));
    expect(joined).toContain('$20 every 90 days');
    expect(joined).not.toContain('$20 per month');
    expect(rendered).toContain(i18n.t('codingPlans.priceMonthly', { amount: '$12.50' }));
    expect(joined).toContain('$12.50 per month');
    expect(joined).not.toContain('$12.5 per month');
    unmount();
  });

  it('omits the ended section when only live subscriptions are present', async () => {
    const state = deriveCodingPlansListState({
      isPending: false,
      isError: false,
      data: [subscription()],
    });
    const { renderer, unmount } = await renderView({ state });

    expect(renderer.root.findAllByType('Section').map(node => node.props.label)).toEqual([
      i18n.t('codingPlans.sectionLive'),
    ]);
    expect(texts(renderer)).not.toContain(i18n.t('codingPlans.sectionEnded'));
    unmount();
  });

  it('omits the live section when only ended subscriptions are present', async () => {
    const ended = subscription({
      id: 'sub-ended',
      status: 'canceled',
      canceledAt: '2026-01-02T12:00:00.000Z',
    });
    const state = deriveCodingPlansListState({
      isPending: false,
      isError: false,
      data: [ended],
    });
    const { renderer, unmount } = await renderView({ state });

    expect(renderer.root.findAllByType('Section').map(node => node.props.label)).toEqual([
      i18n.t('codingPlans.sectionEnded'),
    ]);
    expect(texts(renderer)).not.toContain(i18n.t('codingPlans.sectionLive'));
    unmount();
  });

  it('keeps the stale empty state notice but hides Retry on a permanent error', async () => {
    const state = deriveCodingPlansListState({ isPending: false, isError: true, data: [] });
    const { renderer, unmount } = await renderView({
      state,
      errorVariant: 'permission',
      isPermanentError: true,
    });

    const empty = renderer.root.findByType('EmptyState');
    expect(empty.props.title).toBe(i18n.t('codingPlans.emptyTitle'));
    expect(texts(renderer)).toContain(i18n.t('codingPlans.staleRefresh'));
    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
    unmount();
  });

  it('keeps retained rows on a stale refresh but hides Retry on a permanent error', async () => {
    const state = deriveCodingPlansListState({
      isPending: false,
      isError: true,
      data: [subscription()],
    });
    const { renderer, unmount } = await renderView({
      state,
      errorVariant: 'not-found',
      isPermanentError: true,
    });

    expect(renderer.root.findAllByType('RowFrame')).toHaveLength(1);
    expect(texts(renderer)).toContain(i18n.t('codingPlans.staleRefresh'));
    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
    unmount();
  });
});
