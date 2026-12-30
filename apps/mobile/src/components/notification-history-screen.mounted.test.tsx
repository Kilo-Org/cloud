/* eslint-disable max-lines -- one mounted harness: the paged list, its states, the chip filter, the row tap and the push banner share one fake tRPC surface */
import { createElement, type ReactElement, useState } from 'react';
import { onlineManager, QueryClient } from '@tanstack/react-query';
import { act, type ReactTestInstance } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NotificationHistoryScreen } from '@/components/notification-history-screen';
import { MotionContext } from '@/lib/a11y/motion-context';
import { RETIRED_PUSH_TYPE_LIST } from '@/lib/retired-push-types';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

type Row = {
  id: string;
  category: string | null;
  pushType: string;
  payload: Record<string, unknown>;
  i18nKey: string | null;
  i18nParams: Record<string, string> | null;
  title: string;
  body: string;
  createdAt: string;
};

const HISTORY_PATH = ['user', 'getNotificationHistory'];

const NOW = Date.parse('2026-10-24T10:00:00.000Z');

type PreferencesFixture = { capabilities: Record<string, { available: boolean }> };
type GateFixture = {
  loading: boolean;
  settled: boolean;
  answered: boolean;
  permissionGranted: boolean;
  pushEnabled: boolean;
};

const state = vi.hoisted(() => {
  const preferences: PreferencesFixture | undefined = { capabilities: {} };
  const gate: GateFixture = {
    loading: false,
    settled: true,
    answered: true,
    permissionGranted: true,
    pushEnabled: true,
  };
  return {
    rows: [] as Row[],
    historyError: undefined as Error | undefined,
    preferencesError: undefined as Error | undefined,
    preferences,
    gate,
    /** The inputs `infiniteQueryOptions` was built with, newest last. */
    historyInputs: [] as { category?: string; excludePushTypes?: string[] }[],
    /** The option objects the screen built, newest last. */
    historyOptions: [] as Record<string, unknown>[],
    /** Rows on page one while a fixture wants a second page. */
    pageSize: undefined as number | undefined,
    /** A failure for a non-first page only. */
    pageError: undefined as Error | undefined,
    /** Cursors requested after page one; an unbounded read-on would grow this. */
    pageRequests: 0,
    /** Every history request, in order, with its input and page cursor. */
    requests: [] as { category?: string; pageParam?: string }[],
    /** Preferences reads; a remount over a stale cache asks again. */
    preferencesRequests: 0,
    /** Holds a history request open so a test can observe the in-flight state. */
    historyGate: undefined as Promise<void> | undefined,
    /** The rendered list's paging hook, so a test can drive a next page. */
    listProps: undefined as { onEndReached?: () => void; onRefresh?: () => void } | undefined,
  };
});

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  setPendingDeepLink: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@shopify/flash-list', () => ({
  FlashList: ({
    data,
    renderItem,
    onEndReached,
    onRefresh,
    ListFooterComponent,
  }: {
    data: Row[];
    renderItem: (info: { item: Row }) => ReactElement;
    onEndReached?: () => void;
    onRefresh?: () => void;
    ListFooterComponent?: ReactElement;
  }) => {
    state.listProps = { onEndReached, onRefresh };
    return createElement(
      'FlashList',
      null,
      data.map(item => createElement('Cell', { key: item.id }, renderItem({ item }))),
      ListFooterComponent ?? null
    );
  },
}));

vi.mock('react-native', () => ({
  // The flat list's rows draw the shared `RowChevron`, whose directional glyph
  // reads `I18nManager.isRTL` on every render.
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  View: 'View',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  // The state scroller's refresh band picks its indicator ink by scheme.
  useColorScheme: () => 'light',
}));

vi.mock('expo-router', () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock('sonner-native', () => ({ toast: { error: mocks.toastError } }));
vi.mock('@/components/ui/icons', () => ({
  // The flat row's trailing chevron is the shared directional glyph.
  ChevronLeft: 'ChevronLeft',
  ChevronRight: 'ChevronRight',
  BellOff: 'BellOff',
  Loader2: 'Loader2',
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/tab-screen', () => ({ useTabBarBottomPadding: () => 24 }));
vi.mock('@/lib/auth/auth-context', () => ({ useAuth: () => ({ hasSession: true, token: 'jwt' }) }));
vi.mock('@/lib/hooks/use-now-ticker', () => ({ useRelativeTimeNow: () => NOW }));
vi.mock('@/lib/hooks/use-notification-master-gate', () => ({
  useNotificationMasterGate: () => state.gate,
}));
const foregroundRefresh = vi.hoisted(() => ({
  calls: [] as {
    keys: readonly (readonly unknown[])[];
    options?: { recoveryScope?: boolean; onRefresh?: () => void | Promise<void> };
  }[],
}));
vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: (
    keys: readonly (readonly unknown[])[],
    options?: { recoveryScope?: boolean; onRefresh?: () => void | Promise<void> }
  ) => {
    foregroundRefresh.calls.push({ keys, options });
  },
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#71717a' }),
}));
vi.mock('@/lib/deep-link-launch', () => ({
  setPendingDeepLink: mocks.setPendingDeepLink,
}));
vi.mock('@/lib/notification-actions', () => ({
  pendingDeepLinkOptionsForData: () => ({ sessionBound: false }),
}));
vi.mock('@/lib/trpc', () => {
  // One stable client object, like the real provider: the screen's reconcile
  // effect depends on it and must not re-run on every render.
  const trpc = {
    user: {
      getNotificationHistory: {
        // tRPC's real shapes: the path is the first element, and only the path
        // prefix matches every variant of the read.
        pathKey: () => [HISTORY_PATH],
        infiniteQueryKey: (input: { category?: string; excludePushTypes?: string[] }) => [
          HISTORY_PATH,
          { input, type: 'infinite' },
        ],
        infiniteQueryOptions: (
          input: { category?: string; excludePushTypes?: string[] },
          options: Record<string, unknown>
        ) => {
          state.historyInputs.push(input);
          state.historyOptions.push(options);
          return {
            queryKey: [HISTORY_PATH, { input, type: 'infinite' }],
            initialPageParam: undefined,
            queryFn: async ({ pageParam }: { pageParam: string | undefined }) => {
              state.requests.push({ category: input.category, pageParam });
              if (pageParam !== undefined) {
                state.pageRequests += 1;
              }
              const gate = state.historyGate;
              if (gate) {
                await gate;
              }
              if (pageParam !== undefined && state.pageError) {
                throw state.pageError;
              }
              if (state.historyError) {
                throw state.historyError;
              }
              const items = state.rows.filter(
                entry => input.category === undefined || entry.category === input.category
              );
              if (state.pageSize === undefined) {
                return { items, nextCursor: null };
              }
              if (pageParam === undefined) {
                return {
                  items: items.slice(0, state.pageSize),
                  nextCursor: items.length > state.pageSize ? 'page-2' : null,
                };
              }
              return { items: items.slice(state.pageSize), nextCursor: null };
            },
            ...options,
          };
        },
      },
      getNotificationPreferences: {
        queryOptions: () => ({
          queryKey: ['user', 'getNotificationPreferences'],
          queryFn: () => {
            state.preferencesRequests += 1;
            if (state.preferencesError) {
              throw state.preferencesError;
            }
            return state.preferences;
          },
        }),
      },
    },
  };
  return { useTRPC: () => trpc };
});

function row(overrides: Partial<Row> = {}): Row {
  return {
    id: 'row-1',
    category: 'balanceAlerts',
    pushType: 'low_balance',
    payload: { type: 'low_balance', organizationId: 'org-acme' },
    i18nKey: 'internal.lowBalance',
    i18nParams: { organizationName: 'Acme', minimumBalanceUsd: '5' },
    title: 'stored title',
    body: 'stored body',
    createdAt: new Date(NOW - 5 * 60_000).toISOString(),
    ...overrides,
  };
}

let view: Awaited<ReturnType<typeof renderWithProviders>> | undefined = undefined;

async function mount(): Promise<Awaited<ReturnType<typeof renderWithProviders>>> {
  view = await renderWithProviders(<NotificationHistoryScreen />);
  await waitFor(() => view?.renderer.root.findAllByType('Skeleton').length === 0);
  return view;
}

/** Mount over a client the test keeps, so a remount meets the cache left behind. */
async function mountWith(queryClient: QueryClient) {
  view = await renderWithProviders(<NotificationHistoryScreen />, { queryClient });
  return view;
}

/** Drop the tree without clearing the client, as a tab switch does. */
function unload() {
  act(() => {
    view?.renderer.unmount();
  });
  view = undefined;
}

/** Let a zero-delay macrotask pass inside `act`, so scheduled work can land. */
async function flushMacrotask() {
  await act(async () => {
    const tick = Promise.withResolvers<undefined>();
    setTimeout(() => {
      tick.resolve(undefined);
    }, 0);
    await tick.promise;
  });
}

/** A client whose cached entries become stale immediately, like the app's default. */
function staleQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: 0 } },
  });
}

function byType(type: string) {
  const root = view?.renderer.root;
  if (!root) {
    throw new Error('screen not mounted');
  }
  return root.findAll(node => node.type === type);
}

/** Press a control; a missing control fails the test instead of a no-op. */
function press(node: ReactTestInstance | undefined) {
  if (!node) {
    throw new Error('control not mounted');
  }
  act(() => {
    (node.props.onPress as () => void)();
  });
}

/** The screen's button props, read once so the chip assertions stay typed. */
type ChipProps = { role?: string; accessibilityState?: { selected?: boolean } };

function chipProps(node: ReactTestInstance | undefined): ChipProps | undefined {
  return node?.props as ChipProps | undefined;
}

/** The footer's bottom padding, read once so the clearance assertion stays typed. */
function footerPadding(node: ReactTestInstance): number | undefined {
  return (node.props as { style?: { paddingBottom?: number } }).style?.paddingBottom;
}

/** The node whose `Text` child holds `value`. */
function withText(nodes: ReactTestInstance[], value: string) {
  return nodes.find(
    node =>
      node.findAll(
        child =>
          typeof child.type === 'string' &&
          (child.type as string) === 'Text' &&
          child.props.children === value
      ).length > 0
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('__DEV__', false);
  state.rows = [];
  state.historyError = undefined;
  state.preferencesError = undefined;
  state.preferences = { capabilities: {} };
  state.gate = {
    loading: false,
    settled: true,
    answered: true,
    permissionGranted: true,
    pushEnabled: true,
  };
  state.historyInputs = [];
  state.historyOptions = [];
  state.pageSize = undefined;
  state.pageError = undefined;
  state.pageRequests = 0;
  state.requests = [];
  state.preferencesRequests = 0;
  state.historyGate = undefined;
  state.listProps = undefined;
  foregroundRefresh.calls = [];
  vi.clearAllMocks();
});

afterEach(() => {
  onlineManager.setOnline(true);
  view?.unmount();
  view = undefined;
  vi.unstubAllGlobals();
});

describe('NotificationHistoryScreen', () => {
  it('renders each row from the stored catalog key in the app language', async () => {
    state.rows = [row()];
    await mount();

    const texts = byType('Text').map(node => node.props.children);
    expect(texts).toContain('Low balance alert');
    expect(texts).toContain('Acme balance fell below $5');
    expect(texts).toContain('5 minutes ago');
    expect(texts).not.toContain('stored title');
  });

  it('filters the list by the tapped chip', async () => {
    state.rows = [row(), row({ id: 'row-2', category: 'sessionStatus' })];
    await mount();
    expect(byType('Cell')).toHaveLength(2);

    const sessionChip = withText(byType('Button'), 'Session status');
    press(sessionChip);

    await waitFor(() => byType('Cell').length === 1);
    expect(state.historyInputs.at(-1)).toMatchObject({ category: 'sessionStatus' });
  });

  it('keeps the chip row and its queries mounted across a category switch', async () => {
    state.rows = [row(), row({ id: 'row-2', category: 'sessionStatus' })];
    const queryClient = staleQueryClient();
    await mountWith(queryClient);
    await waitFor(() => byType('Cell').length === 2);
    await waitFor(() => queryClient.isFetching() === 0);

    const chipRow = byType('ScrollView').find(node => node.props.horizontal === true);
    const sessionChip = withText(byType('Button'), 'Session status');
    const preferencesRequests = state.preferencesRequests;

    press(sessionChip);
    await waitFor(() => byType('Cell').length === 1);
    await flushMacrotask();

    expect(byType('ScrollView').find(node => node.props.horizontal === true)).toBe(chipRow);
    expect(withText(byType('Button'), 'Session status')).toBe(sessionChip);
    expect(state.preferencesRequests).toBe(preferencesRequests);
  });

  it('opens a row through the pending deep link slot, not the router', async () => {
    state.rows = [row()];
    await mount();

    const pressable = byType('Pressable')[0];
    press(pressable);

    expect(mocks.setPendingDeepLink).toHaveBeenCalledWith(
      '/(app)/(tabs)/(3_profile)/organization/credit-activity?org=org-acme',
      'notification',
      { sessionBound: false }
    );
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it('keeps the list and reports a row whose stored payload no longer resolves', async () => {
    state.rows = [row({ payload: { type: 'retired_kind' } })];
    await mount();

    const pressable = byType('Pressable')[0];
    press(pressable);

    expect(mocks.toastError).toHaveBeenCalledWith('This notification no longer opens anywhere.');
    expect(mocks.setPendingDeepLink).not.toHaveBeenCalled();
    expect(byType('Cell')).toHaveLength(1);
  });

  it('hides a stored row of a retired kind and keeps the rows it still routes', async () => {
    state.rows = [
      row({
        id: 'retired',
        pushType: 'chat.message',
        payload: { type: 'chat.message', conversationId: 'c1' },
      }),
      row({ id: 'kept' }),
    ];
    await mount();

    expect(byType('Cell')).toHaveLength(1);
    expect(byType('Pressable')).toHaveLength(1);
  });

  it('asks the server to exclude retired push types for its query and cache keys', async () => {
    state.rows = [row()];
    const queryClient = staleQueryClient();
    await mountWith(queryClient);
    await waitFor(() => byType('Cell').length === 1);

    expect(state.historyInputs.length).toBeGreaterThan(0);
    expect(
      state.historyInputs.every(input => input.excludePushTypes === RETIRED_PUSH_TYPE_LIST)
    ).toBe(true);
    const entries = queryClient.getQueryCache().findAll({ queryKey: [HISTORY_PATH] });
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.queryKey[1]).toMatchObject({
        input: { excludePushTypes: RETIRED_PUSH_TYPE_LIST },
        type: 'infinite',
      });
    }
  });

  it('reads past a page of retired rows instead of reporting an empty account', async () => {
    state.rows = [
      row({
        id: 'retired',
        pushType: 'chat.message',
        payload: { type: 'chat.message', conversationId: 'c1' },
      }),
      row({ id: 'kept' }),
    ];
    state.pageSize = 1;
    await mount();

    await waitFor(() => byType('Cell').length === 1);
    expect(byType('EmptyState')).toHaveLength(0);
  });

  it('states the retention window when the account has no rows', async () => {
    await mount();

    const empty = byType('EmptyState')[0];
    expect(empty?.props).toMatchObject({
      title: 'No notifications yet',
      description: 'Notifications this account receives appear here. They are kept for 90 days.',
    });
  });

  // The app's RefreshControl hides the native spinner under reduced motion, so
  // the state scroller must show and announce a pull itself.
  it('shows and announces a pull on the empty state under reduced motion', async () => {
    view = await renderWithProviders(
      <MotionContext value={{ scrollAnimated: false, reducedMotion: true }}>
        <NotificationHistoryScreen />
      </MotionContext>
    );
    await waitFor(() => byType('EmptyState').length > 0);
    expect(byType('View').filter(n => n.props.accessibilityRole === 'progressbar')).toHaveLength(0);

    const scroller = byType('ScrollView').find(n => n.props.refreshControl !== undefined);
    const refreshControl = scroller?.props.refreshControl as
      | ReactElement<{ onRefresh: () => void }>
      | undefined;
    act(() => {
      refreshControl?.props.onRefresh();
    });
    expect(byType('View').filter(n => n.props.accessibilityRole === 'progressbar')).toHaveLength(1);
  });

  it('offers a retry when the first page fails', async () => {
    state.historyError = new Error('offline');
    await mount();

    const failure = byType('QueryError')[0];
    expect(failure?.props).toMatchObject({ message: 'Could not load notification history.' });
    expect(typeof failure?.props.onRetry).toBe('function');
  });

  it('shows the settings banner while the push gate is closed and still loads the list', async () => {
    state.gate = {
      loading: false,
      settled: true,
      answered: true,
      permissionGranted: false,
      pushEnabled: false,
    };
    state.rows = [row()];
    await mount();

    const banner = withText(byType('Button'), 'Notification settings');
    expect(banner).toBeDefined();
    expect(byType('Cell')).toHaveLength(1);

    press(banner);
    expect(mocks.push).toHaveBeenCalledWith('/(app)/notifications');
  });

  it('mounts the banner, the chips and the rows in one pass instead of pushing them later', async () => {
    // The push banner sits above the filters and the list. A banner that
    // mounted after either of them had settled would move them by its height,
    // so nothing under it renders while its gate is still answering.
    state.gate = {
      loading: true,
      settled: false,
      answered: false,
      permissionGranted: false,
      pushEnabled: false,
    };
    state.rows = [row()];
    let settle: (() => void) | undefined = undefined;
    function Harness() {
      const [, rerender] = useState(0);
      settle = () => {
        rerender(version => version + 1);
      };
      return <NotificationHistoryScreen />;
    }
    view = await renderWithProviders(<Harness />);
    // Both reads under the banner answer first; only the gate is still out.
    await waitFor(() => {
      const history = view?.queryClient.getQueryCache().findAll({ queryKey: [HISTORY_PATH] }) ?? [];
      return (
        history.length > 0 &&
        history.every(entry => entry.state.status === 'success') &&
        view?.queryClient.getQueryState(['user', 'getNotificationPreferences'])?.status ===
          'success'
      );
    });
    // The cache check above can pass one flush before the observer renders, so
    // let the resolved reads reach the tree before asserting on it.
    const settledTick = Promise.withResolvers<undefined>();
    setTimeout(() => {
      settledTick.resolve(undefined);
    }, 0);
    await act(async () => {
      await settledTick.promise;
    });
    expect(withText(byType('Button'), 'All')).toBeUndefined();
    expect(byType('Cell')).toHaveLength(0);

    state.gate = {
      loading: false,
      settled: true,
      answered: true,
      permissionGranted: false,
      pushEnabled: false,
    };
    act(() => {
      settle?.();
    });
    await waitFor(() => byType('Cell').length === 1);
    expect(withText(byType('Button'), 'Notification settings')).toBeDefined();
    expect(withText(byType('Button'), 'All')).toBeDefined();
  });

  it('claims nothing about pushes when the gate could not answer', async () => {
    // A failed read is not an answer: the banner may not tell the user their
    // pushes are off, and the rows still render.
    state.gate = {
      loading: false,
      settled: true,
      answered: false,
      permissionGranted: true,
      pushEnabled: false,
    };
    state.rows = [row()];
    await mount();

    const texts = byType('Text').map(node => node.props.children);
    expect(texts).not.toContain('Notification settings');
    expect(byType('Cell')).toHaveLength(1);
  });

  it('shows no banner while push reaches the device', async () => {
    state.rows = [row()];
    await mount();

    const texts = byType('Text').map(node => node.props.children);
    expect(texts).not.toContain('Notification settings');
  });

  it('announces the chip row as a tab list with the selected chip marked', async () => {
    state.rows = [row({ category: 'sessionStatus' })];
    await mount();

    const chip = withText(byType('Button'), 'Session status');
    expect(chipProps(chip)).toMatchObject({
      // iOS is the mocked platform: a chip is typed as a button there so
      // VoiceOver gives it a control trait (see lib/a11y/tab-entry).
      role: 'button',
      accessibilityState: { selected: false },
    });

    press(chip);
    await waitFor(
      () =>
        chipProps(withText(byType('Button'), 'Session status'))?.accessibilityState?.selected ===
        true
    );
  });

  it('says a category has nothing rather than that the account has nothing', async () => {
    state.rows = [row({ category: 'balanceAlerts' })];
    await mount();
    press(withText(byType('Button'), 'Session status'));
    await waitFor(() => byType('EmptyState').length === 1);

    const empty = byType('EmptyState')[0];
    expect(empty?.props).toMatchObject({ title: 'No notifications in this category' });
    // The retention window describes the whole list, not one empty category.
    expect(empty?.props.description).toBeUndefined();
  });

  it('collapses retained pages on a refresh instead of re-reading their cursors', async () => {
    state.pageSize = 3;
    state.rows = [1, 2, 3, 4, 5].map(index =>
      row({ id: `row-${index}`, title: `stored ${index}` })
    );
    await mount();
    expect(byType('Cell')).toHaveLength(3);

    act(() => {
      state.listProps?.onEndReached?.();
    });
    await waitFor(() => byType('Cell').length === 5);

    act(() => {
      state.listProps?.onRefresh?.();
    });
    await waitFor(() => byType('Cell').length === 3);
  });

  it('reports a refresh that fails instead of leaving the list silent', async () => {
    state.rows = [row()];
    await mount();

    state.historyError = new Error('offline');
    act(() => {
      state.listProps?.onRefresh?.();
    });

    await waitFor(() => mocks.toastError.mock.calls.length > 0);
    expect(mocks.toastError.mock.calls[0]?.[0]).toBe("Couldn't refresh. Pull down to try again.");
  });

  it('keeps the tab-bar clearance under the next-page retry', async () => {
    state.pageSize = 1;
    state.rows = [row({ id: 'row-1' }), row({ id: 'row-2' })];
    await mount();

    state.pageError = new Error('paging failed');
    act(() => {
      state.listProps?.onEndReached?.();
    });
    await waitFor(() => withText(byType('Button'), 'Retry loading more') !== undefined);

    // 24dp of tab bar plus the footer's own 32dp.
    const footer = byType('View').find(node => footerPadding(node) === 56);
    expect(footer).toBeDefined();
  });

  it('stops reading on after a failed next page instead of retrying without bound', async () => {
    // Page one is nothing but a retired row, so the list reads on: the failed
    // second page keeps the cursor and clears the fetching flag, and only the
    // footer's Retry may request it again.
    state.pageSize = 1;
    state.pageError = new Error('paging failed');
    state.rows = [
      row({
        id: 'retired',
        pushType: 'chat.message',
        payload: { type: 'chat.message', conversationId: 'c1' },
      }),
      row({ id: 'kept' }),
    ];
    await mount();

    await waitFor(() => withText(byType('Button'), 'Retry loading more') !== undefined);
    expect(state.pageRequests).toBe(1);
  });

  it('settles the chip row offline instead of holding its skeletons', async () => {
    // The online manager reports offline, so a read that keeps the default
    // `networkMode: 'online'` pauses in `pending` and never renders a chip.
    onlineManager.setOnline(false);
    state.preferencesError = new Error('offline');
    await mount();

    expect(withText(byType('Button'), 'All')).toBeDefined();
    expect(withText(byType('Button'), 'Session status')).toBeDefined();
  });

  it('turns off the network gate so an offline first load can fail into its retry', async () => {
    state.rows = [row()];
    await mount();

    expect(state.historyOptions.at(-1)).toMatchObject({ networkMode: 'always' });
  });

  it('turns off mount and native reconnect refetches while keeping the offline network mode', async () => {
    state.rows = [row()];
    await mount();

    expect(state.historyOptions.at(-1)).toMatchObject({
      networkMode: 'always',
      refetchOnMount: false,
      refetchOnReconnect: false,
    });
  });

  it('reconciles only page one when the screen reopens over stale retained pages', async () => {
    state.pageSize = 3;
    state.rows = [1, 2, 3, 4, 5].map(index =>
      row({ id: `row-${index}`, title: `stored ${index}` })
    );
    const queryClient = staleQueryClient();

    await mountWith(queryClient);
    await waitFor(() => byType('Cell').length === 3);
    act(() => {
      state.listProps?.onEndReached?.();
    });
    await waitFor(() => byType('Cell').length === 5);
    await waitFor(() => queryClient.isFetching() === 0);
    unload();

    state.requests = [];
    const gate = Promise.withResolvers<undefined>();
    state.historyGate = gate.promise;
    await mountWith(queryClient);
    await waitFor(() => state.requests.length === 1);

    // The retained rows stay visible while page one is in flight, and the
    // reopen asked only for page one.
    expect(byType('Cell')).toHaveLength(5);
    expect(state.requests).toEqual([{ category: undefined, pageParam: undefined }]);

    state.historyGate = undefined;
    await act(async () => {
      gate.resolve(undefined);
      await Promise.resolve();
    });
    await waitFor(() => queryClient.isFetching() === 0);
    await flushMacrotask();
    expect(state.requests).toEqual([{ category: undefined, pageParam: undefined }]);
    expect(byType('Cell')).toHaveLength(3);
  });

  it('reconciles only page one when returning to a stale cached category', async () => {
    state.pageSize = 1;
    state.rows = [
      row({ id: 'balance-1', category: 'balanceAlerts' }),
      row({ id: 'balance-2', category: 'balanceAlerts' }),
      row({ id: 'session-1', category: 'sessionStatus' }),
    ];
    const queryClient = staleQueryClient();

    await mountWith(queryClient);
    await waitFor(
      () =>
        byType('Cell').length === 1 && withText(byType('Button'), 'Session status') !== undefined
    );
    act(() => {
      state.listProps?.onEndReached?.();
    });
    await waitFor(() => byType('Cell').length === 3);
    await waitFor(() => queryClient.isFetching() === 0);

    press(withText(byType('Button'), 'Session status'));
    await waitFor(
      () => byType('Cell').length === 1 && state.historyInputs.at(-1)?.category === 'sessionStatus'
    );
    await waitFor(() => queryClient.isFetching() === 0);

    state.requests = [];
    const gate = Promise.withResolvers<undefined>();
    state.historyGate = gate.promise;
    press(withText(byType('Button'), 'All'));
    await waitFor(() => state.requests.length === 1);

    expect(state.requests).toEqual([{ category: undefined, pageParam: undefined }]);
    expect(byType('Cell')).toHaveLength(3);

    state.historyGate = undefined;
    await act(async () => {
      gate.resolve(undefined);
      await Promise.resolve();
    });
    await waitFor(() => queryClient.isFetching() === 0);
    await flushMacrotask();
    expect(state.requests).toEqual([{ category: undefined, pageParam: undefined }]);
    expect(byType('Cell')).toHaveLength(1);
  });

  it('reconciles page one on reconnect instead of refetching every retained page', async () => {
    state.pageSize = 3;
    state.rows = [1, 2, 3, 4, 5].map(index =>
      row({ id: `row-${index}`, title: `stored ${index}` })
    );
    const queryClient = staleQueryClient();

    await mountWith(queryClient);
    await waitFor(() => byType('Cell').length === 3);
    act(() => {
      state.listProps?.onEndReached?.();
    });
    await waitFor(() => byType('Cell').length === 5);
    await waitFor(() => queryClient.isFetching() === 0);
    state.requests = [];

    act(() => {
      onlineManager.setOnline(false);
    });
    const gate = Promise.withResolvers<undefined>();
    state.historyGate = gate.promise;
    act(() => {
      onlineManager.setOnline(true);
    });
    await waitFor(() => state.requests.length === 1);

    expect(state.requests).toEqual([{ category: undefined, pageParam: undefined }]);
    expect(byType('Cell')).toHaveLength(5);
    expect(byType('QueryError')).toHaveLength(0);

    state.historyGate = undefined;
    await act(async () => {
      gate.resolve(undefined);
      await Promise.resolve();
    });
    await waitFor(() => queryClient.isFetching() === 0);
    await flushMacrotask();
    expect(state.requests).toEqual([{ category: undefined, pageParam: undefined }]);
    expect(byType('Cell')).toHaveLength(3);
  });

  it('reconciles page one on foreground regain instead of refetching every retained page', async () => {
    state.pageSize = 3;
    state.rows = [1, 2, 3, 4, 5].map(index =>
      row({ id: `row-${index}`, title: `stored ${index}` })
    );
    const queryClient = staleQueryClient();

    await mountWith(queryClient);
    await waitFor(() => byType('Cell').length === 3);
    act(() => {
      state.listProps?.onEndReached?.();
    });
    await waitFor(() => byType('Cell').length === 5);
    await waitFor(() => queryClient.isFetching() === 0);
    state.requests = [];

    const registration = foregroundRefresh.calls.findLast(
      call => call.options?.onRefresh !== undefined
    );
    expect(registration?.keys).toEqual([[['user', 'getNotificationHistory']]]);
    expect(registration?.options?.recoveryScope).toBe(false);
    const onRefresh = registration?.options?.onRefresh;
    if (!onRefresh) {
      throw new Error('foreground refresh onRefresh handler not registered');
    }

    const gate = Promise.withResolvers<undefined>();
    state.historyGate = gate.promise;
    const refresh = onRefresh();
    await waitFor(() => state.requests.length === 1);

    expect(state.requests).toEqual([{ category: undefined, pageParam: undefined }]);
    expect(byType('Cell')).toHaveLength(5);

    state.historyGate = undefined;
    await act(async () => {
      gate.resolve(undefined);
      await Promise.resolve();
    });
    await refresh;
    await waitFor(() => queryClient.isFetching() === 0);
    await flushMacrotask();
    expect(state.requests).toEqual([{ category: undefined, pageParam: undefined }]);
    expect(byType('Cell')).toHaveLength(3);
  });

  it('keeps hidden cached categories when foreground refresh reconciles the visible one', async () => {
    state.pageSize = 1;
    state.rows = [
      row({ id: 'balance-1', category: 'balanceAlerts' }),
      row({ id: 'balance-2', category: 'balanceAlerts' }),
      row({ id: 'session-1', category: 'sessionStatus' }),
      row({ id: 'session-2', category: 'sessionStatus' }),
    ];
    const queryClient = staleQueryClient();

    await mountWith(queryClient);
    await waitFor(() => byType('Cell').length === 1);
    await waitFor(() => queryClient.isFetching() === 0);

    press(withText(byType('Button'), 'Session status'));
    await waitFor(
      () => byType('Cell').length === 1 && state.historyInputs.at(-1)?.category === 'sessionStatus'
    );
    await waitFor(() => queryClient.isFetching() === 0);
    act(() => {
      state.listProps?.onEndReached?.();
    });
    await waitFor(() => byType('Cell').length === 2);
    await waitFor(() => queryClient.isFetching() === 0);

    press(withText(byType('Button'), 'Balance alerts'));
    await waitFor(
      () => byType('Cell').length === 1 && state.historyInputs.at(-1)?.category === 'balanceAlerts'
    );
    await waitFor(() => queryClient.isFetching() === 0);
    act(() => {
      state.listProps?.onEndReached?.();
    });
    await waitFor(() => byType('Cell').length === 2);
    await waitFor(() => queryClient.isFetching() === 0);

    const registration = foregroundRefresh.calls.findLast(
      call => call.options?.onRefresh !== undefined
    );
    const onRefresh = registration?.options?.onRefresh;
    if (!onRefresh) {
      throw new Error('foreground refresh onRefresh handler not registered');
    }
    state.requests = [];
    await act(async () => {
      await onRefresh();
    });
    await waitFor(() => queryClient.isFetching() === 0);
    expect(state.requests).toEqual([{ category: 'balanceAlerts', pageParam: undefined }]);

    state.requests = [];
    const gate = Promise.withResolvers<undefined>();
    state.historyGate = gate.promise;
    press(withText(byType('Button'), 'Session status'));
    await waitFor(() => state.requests.length === 1);

    expect(state.requests).toEqual([{ category: 'sessionStatus', pageParam: undefined }]);
    expect(byType('Cell')).toHaveLength(2);

    state.historyGate = undefined;
    await act(async () => {
      gate.resolve(undefined);
      await Promise.resolve();
    });
    await waitFor(() => queryClient.isFetching() === 0);
  });

  it('retries page one when a reconnect follows a failed cold open', async () => {
    state.historyError = new Error('offline');
    state.preferencesError = new Error('offline');
    const queryClient = staleQueryClient();

    act(() => {
      onlineManager.setOnline(false);
    });
    await mountWith(queryClient);
    await waitFor(() => byType('QueryError').length === 1);
    await waitFor(() => queryClient.isFetching() === 0);

    state.historyError = undefined;
    state.preferencesError = undefined;
    state.rows = [row()];
    state.requests = [];
    act(() => {
      onlineManager.setOnline(true);
    });

    await waitFor(() => state.requests.length === 1);
    await waitFor(() => byType('Cell').length === 1);
    expect(state.requests).toEqual([{ category: undefined, pageParam: undefined }]);
  });

  it('leaves an in-flight cold open alone when connectivity returns', async () => {
    const gate = Promise.withResolvers<undefined>();
    state.historyGate = gate.promise;
    const queryClient = staleQueryClient();

    act(() => {
      onlineManager.setOnline(false);
    });
    await mountWith(queryClient);
    await waitFor(() => state.requests.length === 1);

    act(() => {
      onlineManager.setOnline(true);
    });
    await flushMacrotask();
    expect(state.requests).toEqual([{ category: undefined, pageParam: undefined }]);

    state.historyGate = undefined;
    state.rows = [row()];
    await act(async () => {
      gate.resolve(undefined);
      await Promise.resolve();
    });
    await waitFor(() => byType('Cell').length === 1);
    expect(state.requests).toEqual([{ category: undefined, pageParam: undefined }]);
  });

  it('stops reconciling on reconnect after the screen unmounts', async () => {
    state.rows = [row()];
    const queryClient = staleQueryClient();

    await mountWith(queryClient);
    await waitFor(() => byType('Cell').length === 1);
    await waitFor(() => queryClient.isFetching() === 0);

    act(() => {
      onlineManager.setOnline(false);
    });
    unload();
    state.requests = [];
    act(() => {
      onlineManager.setOnline(true);
    });
    await flushMacrotask();
    expect(state.requests).toEqual([]);
  });
});
