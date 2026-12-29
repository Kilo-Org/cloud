import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { CodingPlansScreen } from './coding-plans-screen';
import { subscription, texts } from './coding-plans-screen.test-helpers';

const CODING_PLANS_KEY = ['codingPlans', 'listSubscriptions'];

const state = vi.hoisted(() => ({
  connectivity: 'online' as 'online' | 'offline' | 'unknown',
  list: vi.fn<() => Promise<unknown>>(),
  foregroundRefresh: vi.fn(),
  router: { push: vi.fn() },
}));

vi.mock('expo-router', () => ({ useRouter: () => state.router }));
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
    codingPlans: {
      listSubscriptions: {
        queryOptions: () => ({
          queryKey: CODING_PLANS_KEY,
          queryFn: () => state.list(),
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

type MountedView = Awaited<ReturnType<typeof renderWithProviders>>;
let mounted: MountedView | undefined = undefined;

async function mountScreen(): Promise<MountedView> {
  mounted = await renderWithProviders(createElement(CodingPlansScreen));
  return mounted;
}

function trpcError(code: string): { name: string; data: { code: string; message: string } } {
  return { name: 'TRPCClientError', data: { code, message: `failed: ${code}` } };
}

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  state.connectivity = 'online';
  state.list.mockReset();
  state.foregroundRefresh.mockReset();
  state.router.push.mockReset();
});

describe('CodingPlansScreen mounted query wiring', () => {
  it('runs the query on mount, shows skeletons, then grouped live and ended rows', async () => {
    let resolveList: (rows: unknown) => void = () => undefined;
    const pending = new Promise(resolve => {
      resolveList = resolve;
    });
    state.list.mockReturnValueOnce(pending);
    const view = await mountScreen();

    expect(state.list).toHaveBeenCalledTimes(1);
    expect(state.foregroundRefresh).toHaveBeenCalledWith([[['codingPlans']]]);
    expect(view.renderer.root.findAllByType('RowSkeleton')).toHaveLength(3);
    expect(view.renderer.root.findAllByType('RowFrame')).toHaveLength(0);

    act(() => {
      resolveList([
        subscription({ id: 'sub-live', planName: 'Token Plan Live' }),
        subscription({
          id: 'sub-ended',
          planName: 'Token Plan Ended',
          status: 'canceled',
          canceledAt: '2026-01-02T12:00:00.000Z',
        }),
      ]);
    });
    await waitFor(() => view.renderer.root.findAllByType('RowFrame').length === 2);

    expect(view.renderer.root.findAllByType('RowSkeleton')).toHaveLength(0);
    expect(view.renderer.root.findAllByType('Section').map(node => node.props.label)).toEqual([
      i18n.t('codingPlans.sectionLive'),
      i18n.t('codingPlans.sectionEnded'),
    ]);
    const rendered = texts(view.renderer);
    expect(rendered).toContain('MiniMax Token Plan Live');
    expect(rendered).toContain('MiniMax Token Plan Ended');
    expect(view.renderer.root.findAllByType('QueryError')).toHaveLength(0);
  });

  it('navigates to the flat sibling detail route when a row is pressed', async () => {
    state.list.mockResolvedValueOnce([
      subscription({ id: '00000000-0000-4000-8000-000000000001', planName: 'Token Plan Plus' }),
    ]);
    const view = await mountScreen();
    await waitFor(() => view.renderer.root.findAllByType('RowFrame').length === 1);

    const row = view.renderer.root.findByType('RowFrame');
    act(() => {
      (row.props.onPress as () => void)();
    });
    expect(state.router.push).toHaveBeenCalledWith(
      '/(app)/(tabs)/(3_profile)/coding-plan-detail?subscriptionId=00000000-0000-4000-8000-000000000001'
    );
  });

  it('omits the Ended plans section when only live subscriptions exist', async () => {
    state.list.mockResolvedValueOnce([
      subscription({ id: 'sub-live-only', planName: 'Token Plan Live Only' }),
    ]);
    const view = await mountScreen();
    await waitFor(() => view.renderer.root.findAllByType('RowFrame').length === 1);

    expect(view.renderer.root.findAllByType('Section').map(node => node.props.label)).toEqual([
      i18n.t('codingPlans.sectionLive'),
    ]);
    expect(texts(view.renderer)).not.toContain(i18n.t('codingPlans.sectionEnded'));
  });

  it('omits the Active plans section when only ended subscriptions exist', async () => {
    state.list.mockResolvedValueOnce([
      subscription({
        id: 'sub-ended-only',
        planName: 'Token Plan Ended Only',
        status: 'canceled',
        canceledAt: '2026-01-02T12:00:00.000Z',
      }),
    ]);
    const view = await mountScreen();
    await waitFor(() => view.renderer.root.findAllByType('RowFrame').length === 1);

    expect(view.renderer.root.findAllByType('Section').map(node => node.props.label)).toEqual([
      i18n.t('codingPlans.sectionEnded'),
    ]);
    expect(texts(view.renderer)).not.toContain(i18n.t('codingPlans.sectionLive'));
  });

  async function expectPermanentInitialError(
    connectivity: 'online' | 'offline',
    code: string,
    variant: 'permission' | 'not-found'
  ): Promise<void> {
    state.connectivity = connectivity;
    state.list.mockReset();
    state.list.mockRejectedValueOnce(trpcError(code));
    const view = await mountScreen();
    await waitFor(() => view.renderer.root.findAllByType('QueryError').length === 1);

    const error = view.renderer.root.findByType('QueryError');
    expect(error.props.variant).toBe(variant);
    expect(error.props.onRetry).toBeUndefined();
    view.unmount();
    mounted = undefined;
  }

  it('suppresses Retry for permanent initial errors, even when committed offline', async () => {
    await expectPermanentInitialError('online', 'FORBIDDEN', 'permission');
    await expectPermanentInitialError('online', 'UNAUTHORIZED', 'permission');
    await expectPermanentInitialError('online', 'NOT_FOUND', 'not-found');
    await expectPermanentInitialError('offline', 'FORBIDDEN', 'permission');
    await expectPermanentInitialError('offline', 'UNAUTHORIZED', 'permission');
    await expectPermanentInitialError('offline', 'NOT_FOUND', 'not-found');
  });

  it.each([
    { connectivity: 'online' as const, error: new Error('network failed'), variant: 'neutral' },
    {
      connectivity: 'offline' as const,
      error: trpcError('INTERNAL_SERVER_ERROR'),
      variant: 'offline',
    },
  ])(
    'refetches a retryable initial $connectivity error and renders rows on recovery',
    async ({ connectivity, error: failure, variant }) => {
      state.connectivity = connectivity;
      state.list
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce([subscription({ id: 'sub-recovered', planName: 'Token Plan Max' })]);
      const view = await mountScreen();
      await waitFor(() => view.renderer.root.findAllByType('QueryError').length === 1);

      const error = view.renderer.root.findByType('QueryError');
      expect(error.props.variant).toBe(variant);
      expect(error.props.onRetry).toBeTypeOf('function');

      act(() => {
        (error.props.onRetry as () => void)();
      });
      await waitFor(() => view.renderer.root.findAllByType('RowFrame').length === 1);

      expect(state.list).toHaveBeenCalledTimes(2);
      expect(view.renderer.root.findAllByType('QueryError')).toHaveLength(0);
      expect(texts(view.renderer)).toContain('MiniMax Token Plan Max');
    }
  );

  it.each(['FORBIDDEN', 'NOT_FOUND'])(
    'keeps stale rows without an inline Retry after a refresh fails with %s',
    async code => {
      state.list.mockResolvedValueOnce([
        subscription({ id: 'sub-stale', planName: 'Token Plan Stale' }),
      ]);
      const view = await mountScreen();
      await waitFor(() => view.renderer.root.findAllByType('RowFrame').length === 1);

      state.list.mockRejectedValueOnce(trpcError(code));
      await act(async () => {
        await view.queryClient.refetchQueries({ queryKey: CODING_PLANS_KEY });
      });
      await waitFor(() => texts(view.renderer).includes(i18n.t('codingPlans.staleRefresh')));

      expect(view.renderer.root.findAllByType('RowFrame')).toHaveLength(1);
      expect(view.renderer.root.findAllByType('Button')).toHaveLength(0);
      expect(view.renderer.root.findAllByType('QueryError')).toHaveLength(0);
      expect(texts(view.renderer)).toContain('MiniMax Token Plan Stale');
    }
  );

  it.each(['FORBIDDEN', 'NOT_FOUND'])(
    'keeps a stale empty state without an inline Retry after a refresh fails with %s',
    async code => {
      state.list.mockResolvedValueOnce([]);
      const view = await mountScreen();
      await waitFor(() => view.renderer.root.findAllByType('EmptyState').length === 1);

      state.list.mockRejectedValueOnce(trpcError(code));
      await act(async () => {
        await view.queryClient.refetchQueries({ queryKey: CODING_PLANS_KEY });
      });
      await waitFor(() => texts(view.renderer).includes(i18n.t('codingPlans.staleRefresh')));

      expect(view.renderer.root.findAllByType('EmptyState')).toHaveLength(1);
      expect(view.renderer.root.findAllByType('Button')).toHaveLength(0);
      expect(view.renderer.root.findAllByType('QueryError')).toHaveLength(0);
    }
  );

  it('refetches from the stale-row Retry control and clears the stale notice on recovery', async () => {
    state.list.mockResolvedValueOnce([
      subscription({ id: 'sub-refresh', planName: 'Token Plan Plus' }),
    ]);
    const view = await mountScreen();
    await waitFor(() => view.renderer.root.findAllByType('RowFrame').length === 1);

    state.list.mockRejectedValueOnce(new Error('network failed'));
    await act(async () => {
      await view.queryClient.refetchQueries({ queryKey: CODING_PLANS_KEY });
    });
    await waitFor(() => texts(view.renderer).includes(i18n.t('codingPlans.staleRefresh')));

    expect(view.renderer.root.findAllByType('RowFrame')).toHaveLength(1);
    const retry = view.renderer.root.findByType('Button');
    expect(retry.props.accessibilityLabel).toBe(i18n.t('common.retry'));

    state.list.mockResolvedValueOnce([
      subscription({ id: 'sub-refresh', planName: 'Token Plan Max' }),
    ]);
    act(() => {
      (retry.props.onPress as () => void)();
    });
    await waitFor(() => !texts(view.renderer).includes(i18n.t('codingPlans.staleRefresh')));

    expect(state.list).toHaveBeenCalledTimes(3);
    expect(view.renderer.root.findAllByType('Button')).toHaveLength(0);
    expect(texts(view.renderer)).toContain('MiniMax Token Plan Max');
  });
});
