import { environmentManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ElementType, type ReactElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { announcingToast } from '@/lib/a11y/announcing-toast';
import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';

import { BriefingListScreen } from './briefing-list-screen';

const requests = vi.hoisted(() => ({
  list: vi.fn<
    (context?: { pageParam?: unknown }) => Promise<{
      reports: unknown[];
      nextCursor: string | null;
    }>
  >(),
  push: vi.fn(),
}));
const filters = vi.hoisted(() => ({ history: false }));
const preferences = vi.hoisted(() => ({ enabled: false }));
const network = vi.hoisted(() => ({ offline: false }));
const routeFocus = vi.hoisted(() => ({ focused: true }));
// The path filter is the bare path prefix, while the infinite query entry is
// keyed by its input and type, as tRPC's query options produce them.
const pathKey = ['briefing-list'];
const queryKey = [...pathKey, { input: undefined, type: 'infinite' }];
// Mounted tests run without a DOM, so TanStack Query treats this project as a
// server and never schedules refetch intervals unless a suite opts out.
const isServerAtImport = environmentManager.isServer();

vi.mock('@shopify/flash-list', () => ({
  FlashList: ({
    ListEmptyComponent,
    ListFooterComponent,
    ...props
  }: {
    data: readonly unknown[];
    ListEmptyComponent: ReactElement;
    ListFooterComponent?: ReactElement;
  }) =>
    createElement(
      'FlashList',
      props,
      props.data.length === 0 ? ListEmptyComponent : null,
      ListFooterComponent
    ),
}));
vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
  useColorScheme: () => 'light',
}));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: requests.push }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({
  StateAction: ({ label, onPress }: { label: string; onPress: () => void }) =>
    createElement('StateAction', { label, onPress }),
  EmptyState: ({
    action,
    ...props
  }: {
    title: string;
    description?: string;
    placement?: 'center' | 'top' | 'static';
    action?: ReactElement;
  }) => createElement('EmptyState', props, action),
}));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: ({ headerRight }: { headerRight?: ReactElement }) =>
    createElement('ScreenHeader', null, headerRight),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/icons', () => ({ Newspaper: 'Newspaper', Settings: 'Settings' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('./briefing-card', () => ({ BriefingScorecard: 'BriefingScorecard' }));
vi.mock('./briefing-filter-controls', () => ({ BriefingFilterControls: 'BriefingFilterControls' }));
vi.mock('./briefing-period-label', () => ({ BriefingPeriodLabel: 'BriefingPeriodLabel' }));
vi.mock('@/lib/agent-briefing', () => ({
  BRIEFING_PATH: '/(app)/agent-briefing',
  useBriefingAccess: () => ({ enabled: true, canRead: () => true }),
  useBriefingDismissals: () => ({ data: [] }),
  useBriefingInvalidation: vi.fn(),
  useBriefingPreferences: () => ({
    data: { contexts: [{ context: { organizationId: null }, enabled: preferences.enabled }] },
  }),
}));
vi.mock('@/lib/hooks/use-briefing-list-filters', () => ({
  useBriefingListFilters: () => ({ history: filters.history, organizationId: undefined }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useOfflineBannerState: () => network.offline,
}));
vi.mock('@/lib/hooks/use-organizations-list', () => ({
  useOrganizationsList: () => ({ data: [] }),
}));
vi.mock('@/lib/navigation/route-focus', () => ({
  useRouteFocused: () => routeFocus.focused,
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: { error: vi.fn() } }));
// The pull's hook now announces under reduced motion through this adapter, whose
// real module reaches `react-native`'s `AccessibilityInfo`; this suite stubs
// only the hosts it renders.
vi.mock('@/lib/a11y/announce', () => ({ announceForA11y: vi.fn() }));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    agentBriefing: {
      list: {
        pathFilter: () => ({ queryKey: pathKey }),
        infiniteQueryOptions: (_input: unknown, options: Record<string, unknown> = {}) => ({
          queryKey,
          queryFn: requests.list,
          initialPageParam: undefined,
          getNextPageParam: () => undefined,
          ...options,
        }),
      },
    },
  }),
}));

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
let client: QueryClient | undefined = undefined;

const report = {
  id: 'report-1',
  context: { id: 'personal', name: null, organizationId: null },
  dismissedAt: null,
};

function pressSettings(root: ReactTestInstance): void {
  const [button] = [
    ...root.findAllByType('IconButton' as ElementType),
    ...root.findAllByType('StateAction' as ElementType),
    ...root.findAllByType('Button' as ElementType),
  ];
  if (!button) {
    throw new Error('Briefing settings control is missing');
  }
  // The control stub keeps the caller's onPress; the renderer exposes props untyped.
  const props: { onPress: () => void } = button.props as { onPress: () => void };
  act(() => {
    props.onPress();
  });
}

function createClient(): QueryClient {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client = queryClient;
  return queryClient;
}

function screenElement(queryClient: QueryClient): ReactElement {
  return createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(BriefingListScreen)
  );
}

function mountBriefings(reports: readonly unknown[]): TestRenderer.ReactTestRenderer {
  const queryClient = createClient();
  queryClient.setQueryData(queryKey, {
    pages: [{ reports, nextCursor: null }],
    pageParams: [undefined],
  });
  act(() => {
    renderer = TestRenderer.create(screenElement(queryClient));
  });
  const mounted = renderer;
  if (!mounted) {
    throw new Error('Briefing list did not mount');
  }
  return mounted;
}

/**
 * The first load: no cached page, so the mocked `requests.list` decides whether
 * the read stays pending or fails.
 */
function mountBriefingsLive(): TestRenderer.ReactTestRenderer {
  const queryClient = createClient();
  act(() => {
    renderer = TestRenderer.create(screenElement(queryClient));
  });
  const mounted = renderer;
  if (!mounted) {
    throw new Error('Briefing list did not mount');
  }
  return mounted;
}

afterEach(() => {
  act(() => renderer?.unmount());
  client?.clear();
  renderer = undefined;
  client = undefined;
  requests.list.mockReset();
  requests.push.mockReset();
  vi.mocked(announcingToast.error).mockReset();
  filters.history = false;
  preferences.enabled = false;
  network.offline = false;
  routeFocus.focused = true;
  if (vi.isFakeTimers()) {
    vi.clearAllTimers();
  }
  vi.useRealTimers();
  environmentManager.setIsServer(() => isServerAtImport);
});

it('does not poll stale multi-page briefings and refreshes only page one on focus regain', async () => {
  const queryClient = createClient();
  queryClient.setQueryData(queryKey, {
    pages: [
      { reports: [report], nextCursor: 'cursor-2' },
      { reports: [{ ...report, id: 'report-2' }], nextCursor: 'cursor-3' },
      { reports: [{ ...report, id: 'report-3' }], nextCursor: null },
    ],
    pageParams: ['cursor-1', 'cursor-2', 'cursor-3'],
  });
  requests.list.mockResolvedValue({ reports: [report], nextCursor: null });
  environmentManager.setIsServer(() => false);
  vi.useFakeTimers();
  act(() => {
    renderer = TestRenderer.create(screenElement(queryClient));
  });
  // Covers polling and the initial focused mount, which must not fetch again.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120_000);
  });
  expect(requests.list).not.toHaveBeenCalled();

  vi.clearAllTimers();
  vi.useRealTimers();
  environmentManager.setIsServer(() => isServerAtImport);
  routeFocus.focused = false;
  act(() => {
    renderer?.update(screenElement(queryClient));
  });
  routeFocus.focused = true;
  act(() => {
    renderer?.update(screenElement(queryClient));
  });
  await vi.waitFor(() => {
    expect(requests.list).toHaveBeenCalledTimes(1);
  });
});

it('refreshes only page one on pull with a deep retained list and keeps the rows until it arrives', async () => {
  const page = { reports: [report], nextCursor: null };
  const pull = Promise.withResolvers<typeof page>();
  requests.list.mockReturnValueOnce(pull.promise);
  vi.useFakeTimers();
  const queryClient = createClient();
  queryClient.setQueryData(queryKey, {
    pages: [
      { reports: [report], nextCursor: 'cursor-2' },
      { reports: [{ ...report, id: 'report-2' }], nextCursor: 'cursor-3' },
      { reports: [{ ...report, id: 'report-3' }], nextCursor: null },
    ],
    pageParams: [undefined, 'cursor-2', 'cursor-3'],
  });
  act(() => {
    renderer = TestRenderer.create(screenElement(queryClient));
  });
  const mounted = renderer;
  if (!mounted) {
    throw new Error('Briefing list did not mount');
  }
  const list = () => mounted.root.findByType('FlashList' as ElementType);
  act(() => {
    (list().props.onRefresh as () => void)();
  });
  await vi.waitFor(() => {
    expect(requests.list).toHaveBeenCalledTimes(1);
  });
  expect(requests.list.mock.calls[0]?.[0]).toMatchObject({ pageParam: undefined });
  // Retained rows stay on screen until page one arrives.
  expect(list().props.data as unknown[]).toHaveLength(3);
  await act(async () => {
    pull.resolve(page);
    await pull.promise;
  });
  await vi.waitFor(() => {
    expect(list().props.refreshing).toBe(false);
  });
});

it('reports a failed pull on the list entry keyed by its input while keeping retained rows', async () => {
  requests.list.mockRejectedValueOnce(new Error('offline'));
  vi.useFakeTimers();
  const queryClient = createClient();
  queryClient.setQueryData(queryKey, {
    pages: [
      { reports: [report], nextCursor: 'cursor-2' },
      { reports: [{ ...report, id: 'report-2' }], nextCursor: null },
    ],
    pageParams: [undefined, 'cursor-2'],
  });
  act(() => {
    renderer = TestRenderer.create(screenElement(queryClient));
  });
  const mounted = renderer;
  if (!mounted) {
    throw new Error('Briefing list did not mount');
  }
  const list = () => mounted.root.findByType('FlashList' as ElementType);
  act(() => {
    (list().props.onRefresh as () => void)();
  });
  await vi.waitFor(() => {
    expect(announcingToast.error).toHaveBeenCalledWith('common.couldNotRefresh');
  });
  expect(requests.list).toHaveBeenCalledTimes(1);
  expect(list().props.data as unknown[]).toHaveLength(2);
  await vi.waitFor(() => {
    expect(list().props.refreshing).toBe(false);
  });
});

it('stops loading next pages at the retention bound without dropping the newest page', async () => {
  let pageCount = 0;
  requests.list.mockImplementation(() => {
    pageCount += 1;
    return Promise.resolve({
      reports: [{ ...report, id: `report-${pageCount}` }],
      nextCursor: 'more',
    });
  });
  const mounted = mountBriefingsLive();
  const list = () => mounted.root.findByType('FlashList' as ElementType);
  await vi.waitFor(() => {
    expect(list().props.data as unknown[]).toHaveLength(1);
  });
  for (let page = 2; page <= 5; page += 1) {
    act(() => {
      (list().props.onEndReached as () => void)();
    });
    // eslint-disable-next-line no-await-in-loop -- each trigger waits for the previous page to land.
    await vi.waitFor(() => {
      expect(list().props.data as unknown[]).toHaveLength(page);
    });
  }
  // At the bound, onEndReached must not request another page.
  act(() => {
    (list().props.onEndReached as () => void)();
  });
  await act(async () => {
    await new Promise<void>(resolve => {
      setTimeout(() => {
        resolve();
      }, 10);
    });
  });
  expect(requests.list).toHaveBeenCalledTimes(5);
  const data = list().props.data as { id: string }[];
  expect(data).toHaveLength(5);
  expect(data[0]?.id).toBe('report-1');
  const texts = mounted.root
    .findAllByType('Text' as ElementType)
    .map(node => String(node.props.children));
  expect(texts).toContain('agentBriefing.capped');
});

it('does not claim a capped list when the final page has no cursor', () => {
  const queryClient = createClient();
  queryClient.setQueryData(queryKey, {
    pages: Array.from({ length: 5 }, (_, index) => ({
      reports: [{ ...report, id: `report-${index}` }],
      nextCursor: index === 4 ? null : `cursor-${index + 1}`,
    })),
    pageParams: [undefined, 'cursor-1', 'cursor-2', 'cursor-3', 'cursor-4'],
  });
  act(() => {
    renderer = TestRenderer.create(screenElement(queryClient));
  });
  const mounted = renderer;
  if (!mounted) {
    throw new Error('Briefing list did not mount');
  }
  const texts = mounted.root
    .findAllByType('Text' as ElementType)
    .map(node => String(node.props.children));
  expect(texts).not.toContain('agentBriefing.capped');
});

it('keeps background updates silent and shows progress only for a pull until it finishes', async () => {
  const page = { reports: [report], nextCursor: null };
  const background = Promise.withResolvers<typeof page>();
  const pull = Promise.withResolvers<typeof page>();
  requests.list.mockReturnValueOnce(background.promise).mockReturnValueOnce(pull.promise);
  vi.useFakeTimers();
  const mounted = mountBriefings([report]);
  const queryClient = client as QueryClient;
  const list = () => mounted.root.findByType('FlashList' as ElementType);

  let backgroundRefresh: Promise<void> | undefined = undefined;
  act(() => {
    backgroundRefresh = queryClient.invalidateQueries({ queryKey });
  });
  await vi.waitFor(() => {
    expect(queryClient.isFetching({ queryKey })).toBe(1);
    expect(requests.list).toHaveBeenCalledTimes(1);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(list().props.refreshing).toBe(false);

  await act(async () => {
    background.resolve(page);
    await backgroundRefresh;
  });
  act(() => {
    (list().props.onRefresh as () => void)();
  });
  expect(list().props.refreshing).toBe(true);
  expect(queryClient.isFetching({ queryKey })).toBe(1);

  await act(async () => {
    pull.resolve(page);
    await pull.promise;
  });
  await vi.waitFor(() => {
    expect(list().props.refreshing).toBe(false);
  });
  expect(queryClient.isFetching({ queryKey })).toBe(0);
});

it('renders the shared empty state with its settings action when no context is enabled', () => {
  const mounted = mountBriefings([]);
  const list = mounted.root.findByType('FlashList' as ElementType);
  const emptyState = mounted.root.findByType('EmptyState' as ElementType);
  expect(emptyState.props.title).toBe('agentBriefing.noEnabledContexts');
  // Nothing is scheduled here, so the empty-window hint would be a wrong claim;
  // the filter hint stays on screen instead.
  expect(emptyState.props.description).toBeUndefined();
  expect(emptyState.props.icon).toBe('Newspaper');
  // The empty phase rides in the list, so the state sits under the controls it
  // follows and keeps the list's pull-to-refresh gesture.
  expect(emptyState.props.placement).toBe('top');
  expect(emptyState.props.inset).toBe('gutter');
  const listProps = list.props as { data: readonly unknown[]; onRefresh: unknown };
  expect(listProps.data).toHaveLength(0);
  expect(typeof listProps.onRefresh).toBe('function');
  const texts = mounted.root
    .findAllByType('Text' as ElementType)
    .map(node => String(node.props.children));
  expect(texts).toContain('agentBriefing.allContexts');
  // The empty state's own action is the only settings entry point while it shows.
  const header = mounted.root.findByType('ScreenHeader' as ElementType);
  expect(header.findAllByType('IconButton' as ElementType)).toHaveLength(0);
  const actions = mounted.root.findAllByType('StateAction' as ElementType);
  expect(actions).toHaveLength(1);
  expect(actions[0]?.props.label).toBe('agentBriefing.settings');
  pressSettings(mounted.root);
  expect(requests.push).toHaveBeenCalledWith('/(app)/agent-briefing/settings');
});

it('explains the empty window and keeps the header action when a context is enabled', () => {
  preferences.enabled = true;
  const mounted = mountBriefings([]);
  const emptyState = mounted.root.findByType('EmptyState' as ElementType);
  expect(emptyState.props.title).toBe('agentBriefing.empty');
  expect(emptyState.props.description).toBe('agentBriefing.emptyHint');
  expect(emptyState.props.action).toBeUndefined();
  expect(
    mounted.root
      .findAllByType('ScreenHeader' as ElementType)[0]
      ?.findAllByType('IconButton' as ElementType)
  ).toHaveLength(1);
});

it('states the history hint once: in the empty state, not above the filters', () => {
  filters.history = true;
  const mounted = mountBriefings([]);
  const emptyState = mounted.root.findByType('EmptyState' as ElementType);
  expect(emptyState.props.title).toBe('agentBriefing.emptyHistory');
  expect(emptyState.props.description).toBe('agentBriefing.historyHint');
  const texts = mounted.root
    .findAllByType('Text' as ElementType)
    .map(node => String(node.props.children));
  expect(texts).not.toContain('agentBriefing.historyHint');
});

it('keeps the settings action in the header while the list has reports', () => {
  preferences.enabled = true;
  const mounted = mountBriefings([report]);
  expect(mounted.root.findAllByType('EmptyState' as ElementType)).toHaveLength(0);
  const header = mounted.root.findByType('ScreenHeader' as ElementType);
  expect(header.findAllByType('IconButton' as ElementType)).toHaveLength(1);
  expect(mounted.root.findAllByType('Button' as ElementType)).toHaveLength(0);
  pressSettings(header);
  expect(requests.push).toHaveBeenCalledWith('/(app)/agent-briefing/settings');
});

it('says it is offline, not empty, while the first fetch is paused', () => {
  // A paused read keeps `isPending` true forever, so the empty state and the
  // retry would both be claims about a list nothing has answered yet.
  network.offline = true;
  // The read a paused fetch represents: it never settles while offline.
  const { promise } = Promise.withResolvers<{ reports: unknown[]; nextCursor: null }>();
  requests.list.mockImplementation(() => promise);
  const mounted = mountBriefingsLive();

  const errors = mounted.root.findAllByType('QueryError' as ElementType);
  expect(errors).toHaveLength(1);
  expect(errors[0]?.props).toMatchObject({ variant: 'offline' });
  expect(errors[0]?.props.onRetry).toBeUndefined();
  expect(errors[0]?.props.title).toBe('offline.noInternet');
  expect(mounted.root.findAllByType('EmptyState' as ElementType)).toHaveLength(0);
  // The paused read owns the body: no list, and with it no empty state, is a
  // claim about a list that has not answered yet.
  expect(mounted.root.findAllByType('FlashList' as ElementType)).toHaveLength(0);
  const texts = mounted.root
    .findAllByType('Text' as ElementType)
    .map(node => String(node.props.children));
  expect(texts).not.toContain('agentBriefing.loadError');
});

it('keeps rendering cached reports offline and names the offline note once', () => {
  network.offline = true;
  const mounted = mountBriefings([report]);

  expect(mounted.root.findAllByType('FlashList' as ElementType)).toHaveLength(1);
  expect(mounted.root.findAllByType('QueryError' as ElementType)).toHaveLength(0);
  expect(mounted.root.findAllByType('EmptyState' as ElementType)).toHaveLength(0);
  const texts = mounted.root
    .findAllByType('Text' as ElementType)
    .map(node => String(node.props.children));
  expect(texts).toContain('agentBriefing.offline');
});

it('renders a rejected read as a permission state with no retry', async () => {
  requests.list.mockImplementation(() =>
    Promise.reject(Object.assign(new Error('FORBIDDEN'), { data: { code: 'FORBIDDEN' } }))
  );
  const mounted = mountBriefingsLive();

  await vi.waitFor(() => {
    expect(mounted.root.findAllByType('QueryError' as ElementType)).toHaveLength(1);
  });
  const [error] = mounted.root.findAllByType('QueryError' as ElementType);
  // Retrying a rejected read returns the same rejection, so the state offers none.
  expect(error?.props).toMatchObject({ variant: 'permission' });
  expect(error?.props.onRetry).toBeUndefined();
  expect(mounted.root.findAllByType('EmptyState' as ElementType)).toHaveLength(0);
});
