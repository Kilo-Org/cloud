import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { type CodingPlanDetailState } from '@/lib/billing/coding-plans';
import { CodingPlanDetailView } from './coding-plan-detail-screen';
import { formatTimestamp, subscription, texts } from './coding-plans-screen.test-helpers';

const dialogState = vi.hoisted(() => ({ confirm: vi.fn() }));

vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('@/components/ui/refresh-progress', () => ({ RefreshProgress: 'RefreshProgress' }));
vi.mock('@/components/query-error', () => ({
  QueryError: (props: { action?: ReactNode }) =>
    createElement('QueryError', props, props.action ?? null),
}));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: ({ message, tone }: { message: string | null; tone?: string }) =>
    message === null
      ? null
      : createElement('AccessibleStatus', { message, tone }, createElement('Text', null, message)),
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/icons', () => ({ Code: 'Code', RotateCcw: 'RotateCcw' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#14130f', accentSoftForeground: '#1a1a10' }),
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: dialogState.confirm, dialog: null }),
}));
vi.mock('sonner-native', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn() },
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
vi.mock('@/components/ui/row-frame', () => ({
  ROW_FRAME_CLASS: 'row-frame',
  ROW_TILE_CLASS: 'row-tile',
  RowFrame: (props: { children?: ReactNode; onPress?: () => void }) =>
    createElement('RowFrame', { onPress: props.onPress }, props.children ?? null),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    codingPlans: {
      getSubscriptionDetail: { queryOptions: () => ({}) },
      listSubscriptions: { queryOptions: () => ({}) },
      cancel: { mutationOptions: () => ({}) },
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
  useRouteForegroundRefresh: () => undefined,
}));
vi.mock('@/lib/organization-invoice-error-variant', () => ({
  selectInvoiceErrorVariant: () => 'neutral',
}));

type ViewProps = {
  state: CodingPlanDetailState;
  errorVariant?: 'neutral' | 'offline' | 'permission';
  isPermanentError?: boolean;
  isRetrying?: boolean;
  onRetry?: () => void;
  canceling?: boolean;
  onCancel?: () => void;
  refreshing?: boolean;
  onRefresh?: () => void;
};

function renderView(props: ViewProps) {
  return renderWithProviders(
    createElement(CodingPlanDetailView, {
      state: props.state,
      errorVariant: props.errorVariant ?? 'neutral',
      isPermanentError: props.isPermanentError ?? false,
      isRetrying: props.isRetrying ?? false,
      onRetry: props.onRetry ?? vi.fn<() => void>(),
      canceling: props.canceling ?? false,
      onCancel: props.onCancel ?? vi.fn<() => void>(),
      refreshing: props.refreshing ?? false,
      onRefresh: props.onRefresh ?? vi.fn<() => void>(),
    })
  );
}

afterEach(() => {
  dialogState.confirm.mockReset();
});

describe('CodingPlanDetailView', () => {
  it('renders a single-plan detail skeleton matching the resolved layout', async () => {
    const { renderer, unmount } = await renderView({ state: { kind: 'loading' } });

    const header = renderer.root.findByType('ScreenHeader');
    expect(header.props.title).toBe(i18n.t('common.loading'));
    const section = renderer.root.findByType('Section');
    expect(section.props.label).toBe(i18n.t('common.details'));
    expect(renderer.root.findAllByType('RowGroup')).toHaveLength(1);
    expect(renderer.root.findAllByType('RowFrame')).toHaveLength(0);
    expect(renderer.root.findAllByType('QueryError')).toHaveLength(0);
    const bars = renderer.root.findAllByType('Skeleton');
    expect(bars.length).toBeGreaterThanOrEqual(4);
    expect(bars.some(bar => String(bar.props.className).includes('h-11'))).toBe(true);
    unmount();
  });

  it('renders the empty state without a purchase action', async () => {
    const { renderer, unmount } = await renderView({ state: { kind: 'empty' } });

    const empty = renderer.root.findByType('EmptyState');
    expect(empty.props.title).toBe(i18n.t('codingPlans.detailEmptyTitle'));
    expect(empty.props.description).toBe(i18n.t('codingPlans.detailEmptyDescription'));
    expect(empty.props.action).toBeUndefined();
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
    expect(error.props.action).toBeDefined();
    const retry = error.findByType('Button');
    expect(retry.props.accessibilityLabel).toBe(i18n.t('common.retry'));
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('drops a trailing period from the neutral error title in Arabic', async () => {
    await i18n.changeLanguage('ar');
    try {
      const { renderer, unmount } = await renderView({ state: { kind: 'error' } });
      const error = renderer.root.findByType('QueryError');
      expect(error.props.title).toBe('حدث خطأ ما');
      unmount();
    } finally {
      await i18n.changeLanguage('en');
    }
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

  it('opens the cancellation sheet with period-end consequences for an active plan', async () => {
    const onCancel = vi.fn<() => void>();
    const active = subscription({
      id: 'sub-detail',
      planName: 'Token Plan Plus',
      providerName: 'MiniMax',
      currentPeriodEnd: '2026-01-31T00:00:00.000Z',
    });
    const { renderer, unmount } = await renderView({
      state: { kind: 'ready', subscription: active },
      onCancel,
    });

    const rendered = texts(renderer);
    expect(rendered).toContain('MiniMax Token Plan Plus');
    expect(rendered).toContain(i18n.t('codingPlans.priceMonthly', { amount: '$20' }));
    expect(rendered).toContain(i18n.t('kiloPass.statusActive'));
    expect(rendered).toContain(
      `${i18n.t('codingPlans.billingDateRenewsAt')} ${formatTimestamp('2026-02-20T12:00:00.000Z')}`
    );

    const button = renderer.root.findByType('Button');
    expect(button.props.accessibilityLabel).toBe(i18n.t('kiloPass.manage.cancel'));
    act(() => {
      (button.props.onPress as () => void)();
    });
    expect(dialogState.confirm).toHaveBeenCalledTimes(1);
    const request = dialogState.confirm.mock.calls[0]?.[0] as {
      title: string;
      message: string;
      confirmLabel: string;
      cancelLabel: string;
      onConfirm: () => void;
    };
    const periodEnd = formatTimestamp('2026-01-31T00:00:00.000Z');
    expect(request.title.replaceAll('\u00A0', ' ')).toBe(
      i18n.t('codingPlans.cancelDialogTitle', { plan: 'MiniMax Token Plan Plus' })
    );
    expect(request.message).toBe(
      i18n.t('codingPlans.cancelDialogMessage', {
        plan: 'MiniMax Token Plan Plus',
        provider: 'MiniMax',
        date: periodEnd,
      })
    );
    expect(request.message).toContain(periodEnd);
    expect(request.message).toContain('billing stops');
    expect(request.message).toContain('deletes the installed MiniMax key');
    expect(request.message).toContain('revokes the credential');
    expect(request.confirmLabel).toBe(i18n.t('codingPlans.cancelAtPeriodEnd'));
    expect(request.cancelLabel).toBe(i18n.t('codingPlans.keepSubscription'));
    act(() => {
      request.onConfirm();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);

    expect(rendered.join(' ')).not.toMatch(
      /buy|purchase|checkout|subscribe|manage on web|external/i
    );
    unmount();
  });

  it.each([
    ['already cancelling', { status: 'active' as const, cancelAtPeriodEnd: true }],
    ['past due', { status: 'past_due' as const, cancelAtPeriodEnd: false }],
    ['canceled', { status: 'canceled' as const, cancelAtPeriodEnd: false }],
  ])('does not offer cancel for an %s subscription', async (_label, overrides) => {
    const { renderer, unmount } = await renderView({
      state: { kind: 'ready', subscription: subscription(overrides) },
    });

    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
    expect(dialogState.confirm).not.toHaveBeenCalled();
    unmount();
  });

  it('shows the cancel action busy while the mutation is pending', async () => {
    const { renderer, unmount } = await renderView({
      state: { kind: 'ready', subscription: subscription() },
      canceling: true,
    });

    const button = renderer.root.findByType('Button');
    expect(button.props.disabled).toBe(true);
    expect(button.props.accessibilityState).toMatchObject({ busy: true });
    expect(button.props.loading).toBeUndefined();
    expect(renderer.root.findAllByType('ActivityIndicator')).toHaveLength(1);
    unmount();
  });
});
