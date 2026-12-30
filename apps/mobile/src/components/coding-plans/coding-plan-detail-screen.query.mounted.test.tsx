import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act } from '@/test/renderer';
import { createTestQueryClient, renderWithProviders, waitFor } from '@/test/render-with-providers';

import { CodingPlanDetailScreen } from './coding-plan-detail-screen';
import { subscription, texts } from './coding-plans-screen.test-helpers';

const detailKeyFor = (subscriptionId: string) => [
  'codingPlans',
  'getSubscriptionDetail',
  subscriptionId,
];
const LIST_KEY = ['codingPlans', 'listSubscriptions'];

const state = vi.hoisted(() => ({
  detail: vi.fn<(input: { subscriptionId: string }) => Promise<unknown>>(),
  cancel: vi.fn<(input: { subscriptionId: string }) => Promise<unknown>>(),
  confirm: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  announcingSuccess: vi.fn(),
  announcingError: vi.fn(),
  foregroundRefresh: vi.fn(),
  connectivity: 'online' as 'online' | 'offline' | 'unknown',
}));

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
    message === null ? null : createElement('AccessibleStatus', { message }),
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/icons', () => ({ Code: 'Code', RotateCcw: 'RotateCcw' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#14130f', accentSoftForeground: '#1a1a10' }),
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: state.confirm, dialog: null }),
}));
vi.mock('@/components/ui/section', () => ({
  Section: ({ label, children }: { label?: string; children?: ReactNode }) =>
    createElement('Section', { label }, children),
}));
vi.mock('@/components/ui/row-frame', () => ({
  ROW_FRAME_CLASS: 'row-frame',
  ROW_TILE_CLASS: 'row-tile',
  RowFrame: (props: { children?: ReactNode }) =>
    createElement('RowFrame', null, props.children ?? null),
}));
vi.mock('sonner-native', () => ({
  toast: { success: state.toastSuccess, error: state.toastError },
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: state.announcingSuccess, error: state.announcingError },
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    codingPlans: {
      getSubscriptionDetail: {
        queryOptions: (input: { subscriptionId: string }) => ({
          queryKey: detailKeyFor(input.subscriptionId),
          queryFn: () => state.detail(input),
        }),
        queryKey: (input: { subscriptionId: string }) => detailKeyFor(input.subscriptionId),
      },
      listSubscriptions: {
        queryOptions: () => ({
          queryKey: LIST_KEY,
          queryFn: () => Promise.resolve([]),
        }),
        queryKey: () => LIST_KEY,
      },
      cancel: {
        mutationOptions: (options: Record<string, unknown>) => ({
          mutationKey: ['codingPlans', 'cancel'],
          mutationFn: (input: { subscriptionId: string }) => state.cancel(input),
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
  useCommittedConnectivityStatus: () => state.connectivity,
}));
vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: state.foregroundRefresh,
}));
vi.mock('@/lib/organization-invoice-error-variant', () => ({
  selectInvoiceErrorVariant: () => 'neutral',
}));

type MountedView = Awaited<ReturnType<typeof renderWithProviders>>;
let mounted: MountedView | undefined = undefined;

async function mountScreen(subscriptionId = 'sub-detail'): Promise<MountedView> {
  mounted = await renderWithProviders(createElement(CodingPlanDetailScreen, { subscriptionId }));
  return mounted;
}

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  state.detail.mockReset();
  state.cancel.mockReset();
  state.confirm.mockReset();
  state.toastSuccess.mockReset();
  state.toastError.mockReset();
  state.announcingSuccess.mockReset();
  state.announcingError.mockReset();
  state.foregroundRefresh.mockReset();
  state.connectivity = 'online';
});

describe('CodingPlanDetailScreen mounted query wiring', () => {
  it('runs the detail query on mount, shows skeletons, then the subscription', async () => {
    let resolveDetail: (value: unknown) => void = () => undefined;
    const pending = new Promise(resolve => {
      resolveDetail = resolve;
    });
    state.detail.mockReturnValueOnce(pending);
    const view = await mountScreen('sub-detail');

    expect(state.detail).toHaveBeenCalledTimes(1);
    expect(state.detail.mock.calls[0]?.[0]).toEqual({ subscriptionId: 'sub-detail' });
    expect(state.foregroundRefresh).toHaveBeenCalledWith([[['codingPlans']]]);
    expect(view.renderer.root.findAllByType('Skeleton').length).toBeGreaterThanOrEqual(5);

    act(() => {
      resolveDetail(subscription({ id: 'sub-detail', planName: 'Token Plan Live' }));
    });
    await waitFor(() => view.renderer.root.findAllByType('RowFrame').length === 1);

    expect(view.renderer.root.findAllByType('Skeleton')).toHaveLength(0);
    expect(texts(view.renderer)).toContain('MiniMax Token Plan Live');
  });

  it('renders a retryable error when the detail read fails', async () => {
    state.detail.mockRejectedValueOnce(new Error('network failed'));
    const view = await mountScreen();
    await waitFor(() => view.renderer.root.findAllByType('QueryError').length === 1);

    const error = view.renderer.root.findByType('QueryError');
    expect(error.props.onRetry).toBeTypeOf('function');
  });

  it('cancels through the confirmation request, invalidates both caches, and shows a toast', async () => {
    const queryClient = createTestQueryClient();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    state.detail.mockResolvedValue(subscription({ id: 'sub-detail' }));
    state.cancel.mockResolvedValue(undefined);
    mounted = await renderWithProviders(
      createElement(CodingPlanDetailScreen, { subscriptionId: 'sub-detail' }),
      { queryClient }
    );
    const view = mounted;
    await waitFor(() => view.renderer.root.findAllByType('Button').length === 1);

    const button = view.renderer.root.findByType('Button');
    act(() => {
      (button.props.onPress as () => void)();
    });
    expect(state.confirm).toHaveBeenCalledTimes(1);
    const request = state.confirm.mock.calls[0]?.[0] as { onConfirm: () => void };
    act(() => {
      request.onConfirm();
    });

    await waitFor(() => state.announcingSuccess.mock.calls.length === 1);
    expect(state.cancel).toHaveBeenCalledWith({ subscriptionId: 'sub-detail' });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: detailKeyFor('sub-detail') });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: LIST_KEY });
    expect(state.announcingSuccess).toHaveBeenCalledWith(i18n.t('codingPlans.cancelled'));
    expect(state.announcingError).not.toHaveBeenCalled();
    expect(state.toastSuccess).not.toHaveBeenCalled();
  });

  it('shows localized error copy and leaves caches untouched when cancel fails', async () => {
    const queryClient = createTestQueryClient();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    state.detail.mockResolvedValue(subscription({ id: 'sub-detail' }));
    state.cancel.mockRejectedValue(new Error('Cancel failed'));
    mounted = await renderWithProviders(
      createElement(CodingPlanDetailScreen, { subscriptionId: 'sub-detail' }),
      { queryClient }
    );
    const view = mounted;
    await waitFor(() => view.renderer.root.findAllByType('Button').length === 1);

    const button = view.renderer.root.findByType('Button');
    act(() => {
      (button.props.onPress as () => void)();
    });
    const request = state.confirm.mock.calls[0]?.[0] as { onConfirm: () => void };
    act(() => {
      request.onConfirm();
    });

    await waitFor(() => state.announcingError.mock.calls.length === 1);
    expect(state.announcingError).toHaveBeenCalledWith(i18n.t('common.somethingWentWrong'));
    expect(state.announcingSuccess).not.toHaveBeenCalled();
    expect(state.toastError).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(view.renderer.root.findAllByType('RowFrame')).toHaveLength(1);
  });
});
