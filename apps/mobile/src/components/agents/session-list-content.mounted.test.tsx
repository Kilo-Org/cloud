/* eslint-disable max-lines -- the four history paths and recovery controls share one native list harness; test-renderer mounts it without a DOM. */
import { createElement, type ReactElement, type ReactNode, type Ref } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { getEffectiveTabBarHeight } from '@/lib/tab-bar-layout';
import { type StoredSession } from '@/lib/hooks/use-agent-sessions';
import { QueryError } from '@/components/query-error';
import { AgentSessionListContent } from './session-list-content';
import { RowsRefreshControl } from './rows-refresh-control';
import { type SessionListRow } from './session-list-rows';
import { type StoredSessionRow } from './session-row';
import { PULL_FEEDBACK_BUDGET_MS, PULL_FEEDBACK_MIN_BEAT_MS } from './use-pull-refresh';

type RowProps = Parameters<typeof StoredSessionRow>[0];
type CellProps = {
  item: SessionListRow;
  index: number;
  renderItem: (info: { item: SessionListRow; index: number; target: 'Cell' }) => ReactElement;
};
type ListProps = {
  data: readonly SessionListRow[];
  renderItem: CellProps['renderItem'];
  ListFooterComponent: ReactNode;
  ref?: Ref<{
    scrollToOffset: () => void;
    scrollToTop: () => void;
    getScrollResponder: () => { scrollTo: () => void };
  }>;
  extraData: number;
  onEndReached: () => void;
  onScrollBeginDrag: () => void;
  onTouchMove: () => void;
};
const controls = vi.hoisted(() => ({
  scrollResets: 0,
  deleteSession: vi.fn(),
  renameSession: vi.fn(),
  leftInset: 0,
  rightInset: 0,
  cellRenders: 0,
}));
// Mutable so a case can put the tree on Android: the platform decides whether
// the floating pull-to-refresh indicator is safe (device defect uxs1) or the
// reserved band carries the in-flight state instead.
const platform = vi.hoisted(() => ({ OS: 'ios' as string }));

vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@shopify/flash-list', async () => {
  const React = await import('react');
  // Virtualized cells reuse their renderer until its identity changes. This
  // catches a stale live-set closure even when the list itself re-renders.
  const Cell = React.memo(function SessionCell({ item, index, renderItem }: CellProps) {
    controls.cellRenders += 1;
    return renderItem({ item, index, target: 'Cell' });
  });
  return {
    FlashList: ({ data, renderItem, ListFooterComponent, ref, ...props }: ListProps) => {
      React.useImperativeHandle(
        ref,
        () => ({
          scrollToOffset: () => {
            controls.scrollResets += 1;
          },
          scrollToTop: () => {
            controls.scrollResets += 1;
          },
          getScrollResponder: () => ({
            scrollTo: () => {
              controls.scrollResets += 1;
            },
          }),
        }),
        []
      );
      return React.createElement(
        'FlashList',
        props,
        data.flatMap((item, index) =>
          React.createElement(Cell, { key: item.key, item, index, renderItem })
        ),
        ListFooterComponent
      );
    },
  };
});
vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  ActivityIndicator: 'ActivityIndicator',
  RefreshControl: 'RefreshControl',
  I18nManager: { isRTL: false, doLeftAndRightSwapInRTL: true },
  Platform: platform,
  // EmptyState reads the scheme for its dark disc and glyph ink.
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ fontScale: 1, height: 844 }),
}));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return {
    useScrollToTop: () => undefined,
    useFocusEffect: (effect: () => void) => {
      useEffect(effect, [effect]);
    },
  };
});
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  FadeIn: { duration: () => undefined },
  FadeOut: { duration: () => undefined },
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({
    bottom: 0,
    left: controls.leftInset,
    right: controls.rightInset,
  }),
}));
// The content's skeleton rows are the shared `RowSkeleton`, whose row graph
// reaches the haptics module and, behind the session helpers, `expo` itself.
// Both read React Native/expo globals the test renderer does not provide
// (`__DEV__`), so the native edges stop here.
vi.mock('expo', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('@/lib/haptics', () => ({
  selectionHaptic: vi.fn(),
  impactHaptic: vi.fn(),
  notificationHaptic: vi.fn(),
}));
vi.mock('@/components/agents/session-row', () => ({ StoredSessionRow: 'StoredSessionRow' }));
vi.mock('@/components/agents/session-list-section-header', () => ({
  SessionListSectionHeader: 'SessionListSectionHeader',
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/activity-indicator', () => ({
  ActivityIndicator: 'ActivityIndicator',
}));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/icons', () => ({
  SlidersHorizontal: 'SlidersHorizontal',
  RotateCcw: 'RotateCcw',
  History: 'History',
  SearchX: 'SearchX',
  AlertCircle: 'AlertCircle',
  Lock: 'Lock',
  ServerCrash: 'ServerCrash',
  WifiOff: 'WifiOff',
  Plus: 'Plus',
  X: 'X',
}));
vi.mock('@/lib/a11y/announce', () => ({ requestA11yFocus: vi.fn() }));
vi.mock('@/lib/hooks/use-session-mutations', () => ({ useSessionMutations: () => controls }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#999999', primaryForeground: '#FFFFFF' }),
  useMutedDisabledInk: () => '#777777',
}));
vi.mock('@/lib/session-attention', () => ({ getRevisionSnapshot: () => 17 }));

function session(id: string): StoredSession {
  return {
    session_id: id,
    title: `${id} title`,
    organization_id: 'org-1',
    cloud_agent_session_id: null,
    cloud_agent_worktree_id: null,
    parent_session_id: null,
    created_on_platform: 'cli',
    git_url: null,
    git_branch: null,
    status: null,
    status_updated_at: null,
    latest_run_status: null,
    latest_run_failure_kind: null,
    latest_run_terminal_at: null,
    total_cost_microdollars: null,
    created_at: '2026-08-28T10:00:00.000Z',
    updated_at: '2026-08-28T11:55:00.000Z',
    last_activity_at: null,
    version: 0,
    associatedPr: null,
  };
}

type ContentProps = Parameters<typeof AgentSessionListContent>[0];
function contentProps(overrides: Partial<ContentProps> = {}): ContentProps {
  return {
    searchInputRef: { current: null },
    sections: [],
    activeSessionIds: new Set(),
    hasAnySessions: true,
    isLoading: false,
    isError: false,
    hasFreshHistory: true,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    isRetentionLimited: false,
    onRetryNextPage: () => undefined,
    refetch: vi.fn<ContentProps['refetch']>().mockResolvedValue(undefined),
    onRetry: () => undefined,
    onEndReached: () => undefined,
    onSessionPress: () => undefined,
    nonPullRefreshes: 0,
    hasActiveQuery: false,
    hasActiveFilters: false,
    isSearching: false,
    isRetrying: false,
    isPaused: false,
    onRetryPaused: () => undefined,
    searchQuery: '',
    onClearAction: () => undefined,
    onCreateSession: () => undefined,
    ...overrides,
  };
}
const mounted: TestRenderer.ReactTestRenderer[] = [];
function mount(props: ContentProps): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(AgentSessionListContent, props));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  mounted.push(renderer);
  return renderer;
}
function isHost(node: TestRenderer.ReactTestInstance, type: string) {
  return node.type === type;
}
function hosts(renderer: TestRenderer.ReactTestRenderer, type: string) {
  return renderer.root.findAll(node => isHost(node, type));
}
function skeletonRows(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAll(
    node => typeof node.type === 'string' && node.props.testID === 'session-row-skeleton'
  );
}
function rows(renderer: TestRenderer.ReactTestRenderer) {
  return hosts(renderer, 'StoredSessionRow').map(node => {
    const { session: stored, live, metaWhileLive } = node.props as RowProps;
    return { id: stored.session_id, live, metaWhileLive };
  });
}
function press(node: TestRenderer.ReactTestInstance | undefined) {
  if (!node) {
    throw new Error('press target was not rendered');
  }
  const { onPress } = node.props as { onPress: () => void };
  act(onPress);
}
/** A state action's busy state, as its button announces it; its label never leaves. */
function busy(node: TestRenderer.ReactTestInstance | undefined): boolean {
  const state = node?.props.accessibilityState as unknown;
  return typeof state === 'object' && state !== null && 'busy' in state && state.busy === true;
}

describe('AgentSessionListContent liveness', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    controls.scrollResets = 0;
    controls.cellRenders = 0;
    platform.OS = 'ios';
    vi.clearAllMocks();
  });
  afterEach(() => {
    act(() => {
      for (const renderer of mounted) {
        renderer.unmount();
      }
    });
    mounted.length = 0;
  });

  it.each(['normal', 'filtered', 'searched', 'later-page'])(
    'updates %s rows without remounting or resetting scroll',
    mode => {
      let destination: Parameters<ContentProps['onSessionPress']> | undefined = undefined;
      const first = session('first');
      const later = session('later');
      const allSections = [{ title: 'Today', timeZone: 'UTC', data: [first, later] }];
      let props: ContentProps = contentProps({
        sections:
          mode === 'later-page'
            ? [{ title: 'Today', timeZone: 'UTC', data: [first] }]
            : allSections,
        activeSessionIds: new Set(['first', 'later title', 'active-only']),
        hasActiveQuery: mode === 'filtered' || mode === 'searched',
        isSearching: mode === 'searched',
        searchQuery: mode === 'searched' ? 'title' : '',
        onSessionPress: (...args) => {
          destination = args;
        },
        onEndReached: () => {
          props = { ...props, sections: allSections };
          renderer.update(createElement(AgentSessionListContent, props));
        },
      });
      const renderer = mount(props);
      const list = renderer.root.find(node => isHost(node, 'FlashList'));
      if (mode === 'later-page') {
        expect(rows(renderer)).toHaveLength(1);
        const { onEndReached } = list.props as ListProps;
        act(onEndReached);
      }
      expect(rows(renderer)).toEqual([
        { id: 'first', live: true, metaWhileLive: true },
        { id: 'later', live: false, metaWhileLive: true },
      ]);

      act(() => {
        renderer.update(
          createElement(AgentSessionListContent, {
            ...props,
            activeSessionIds: new Set(['later', 'active-only']),
          })
        );
      });
      expect(rows(renderer)).toEqual([
        { id: 'first', live: false, metaWhileLive: true },
        { id: 'later', live: true, metaWhileLive: true },
      ]);
      expect(hosts(renderer, 'FlashList')[0]).toBe(list);
      expect(list.props.extraData).toBe(17);
      expect(controls.scrollResets).toBe(0);
      press(hosts(renderer, 'StoredSessionRow')[1]);
      expect(destination).toEqual(['later', 'org-1', 'later title']);

      expect(hosts(renderer, 'StoredSessionRow').map(node => node.props.sortBy)).toEqual([
        'created_at',
        'created_at',
      ]);
    }
  );

  it('keeps cell renders stable when active ids are re-delivered unchanged', () => {
    const first = session('first');
    const props = contentProps({
      sections: [{ title: 'Today', timeZone: 'UTC', data: [first] }],
      activeSessionIds: new Set(['first']),
    });
    const renderer = mount(props);
    expect(rows(renderer)).toEqual([{ id: 'first', live: true, metaWhileLive: true }]);
    const renders = controls.cellRenders;

    act(() => {
      renderer.update(
        createElement(AgentSessionListContent, {
          ...props,
          activeSessionIds: new Set(['first']),
        })
      );
    });
    expect(controls.cellRenders).toBe(renders);
    expect(rows(renderer)).toEqual([{ id: 'first', live: true, metaWhileLive: true }]);

    act(() => {
      renderer.update(
        createElement(AgentSessionListContent, {
          ...props,
          activeSessionIds: new Set(['other']),
        })
      );
    });
    expect(controls.cellRenders).toBeGreaterThan(renders);
    expect(rows(renderer)).toEqual([{ id: 'first', live: false, metaWhileLive: true }]);
  });

  it('parks pagination after a programmatic page-one reset and replays the end-reach on the user drag', () => {
    const onEndReached = vi.fn<() => void>();
    const retained = Array.from({ length: 12 }, (_, index) => session(`row-${index}`));
    const pageOne = retained.slice(0, 4);
    const props = contentProps({
      sections: [{ title: 'Today', timeZone: 'UTC', data: retained }],
      onEndReached,
    });
    const renderer = mount(props);
    // The foreground reconcile drops the retained pages, so the list shrinks
    // under the viewport once the new page one lands and FlashList reports that
    // shrink as an end-reach. Honoring it is the page-per-retained-page
    // refetch device defect e2 measured.
    act(() => {
      renderer.update(
        createElement(AgentSessionListContent, {
          ...props,
          sections: [{ title: 'Today', timeZone: 'UTC', data: pageOne }],
        })
      );
    });
    const shrunk = renderer.root.find(node => isHost(node, 'FlashList'));
    act(() => {
      (shrunk.props as ListProps).onEndReached();
    });
    expect(onEndReached).not.toHaveBeenCalled();
    // FlashList reports the end once per data change, so the drag the user makes
    // to browse both lifts the park and replays the end-reach the park dropped.
    act(() => {
      (shrunk.props as ListProps).onScrollBeginDrag();
    });
    expect(onEndReached).toHaveBeenCalledTimes(1);
    // The parked report is replayed once; later reports pass straight through.
    act(() => {
      (shrunk.props as ListProps).onEndReached();
    });
    expect(onEndReached).toHaveBeenCalledTimes(2);
  });

  it('releases the pagination park on touch move and replays the dropped end-reach when the list fits the viewport', () => {
    const onEndReached = vi.fn<() => void>();
    const retained = Array.from({ length: 12 }, (_, index) => session(`row-${index}`));
    // The shrink leaves fewer rows than fill the viewport, so FlashList never
    // emits `onScrollBeginDrag` (there is nothing to scroll) and reports the end
    // once per data change: only the finger's own `onTouchMove` can both open
    // the park and replay the end-reach it dropped.
    const pageOne = retained.slice(0, 4);
    const props = contentProps({
      sections: [{ title: 'Today', timeZone: 'UTC', data: retained }],
      onEndReached,
    });
    const renderer = mount(props);
    act(() => {
      renderer.update(
        createElement(AgentSessionListContent, {
          ...props,
          sections: [{ title: 'Today', timeZone: 'UTC', data: pageOne }],
        })
      );
    });
    const shrunk = renderer.root.find(node => isHost(node, 'FlashList'));
    act(() => {
      (shrunk.props as ListProps).onEndReached();
    });
    expect(onEndReached).not.toHaveBeenCalled();
    act(() => {
      (shrunk.props as ListProps).onTouchMove();
    });
    expect(onEndReached).toHaveBeenCalledTimes(1);
    // A further touch move replays nothing: the parked report was consumed.
    act(() => {
      (shrunk.props as ListProps).onTouchMove();
    });
    expect(onEndReached).toHaveBeenCalledTimes(1);
    // The park is gone, so a later end-reach passes straight through.
    act(() => {
      (shrunk.props as ListProps).onEndReached();
    });
    expect(onEndReached).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('preserves retry recovery for searching=%s', isSearching => {
    const recovered = contentProps({
      sections: [{ title: 'Today', timeZone: 'UTC', data: [session('recovered')] }],
    });
    const renderer = mount(
      contentProps({
        isError: true,
        hasAnySessions: true,
        hasActiveQuery: true,
        hasActiveFilters: !isSearching,
        isSearching,
        searchQuery: isSearching ? 'title' : '',
        onRetry: () => {
          renderer.update(createElement(AgentSessionListContent, recovered));
        },
      })
    );
    expect(hosts(renderer, 'AccessibleStatus').map(node => node.props.message)).toContain(
      i18n.t(isSearching ? 'agents.sessionList.couldNotSearch' : 'common.couldNotLoadSessions')
    );
    const retry = renderer.root.find(
      node => isHost(node, 'Button') && node.props.accessibilityLabel === 'Retry'
    );
    press(retry);
    expect(rows(renderer).map(item => item.id)).toEqual(['recovered']);
  });

  it.each([
    { isSearching: true, hasActiveFilters: false, label: 'Clear search' },
    { isSearching: false, hasActiveFilters: true, label: 'Clear filters' },
  ])('keeps the $label control for empty searching=$isSearching', test => {
    const recovered = contentProps({
      sections: [{ title: 'Today', timeZone: 'UTC', data: [session('recovered')] }],
    });
    const renderer = mount(
      contentProps({
        hasActiveQuery: true,
        hasActiveFilters: test.hasActiveFilters,
        isSearching: test.isSearching,
        searchQuery: test.isSearching ? 'missing' : '',
        onClearAction: () => {
          renderer.update(createElement(AgentSessionListContent, recovered));
        },
      })
    );
    const texts = hosts(renderer, 'Text').map(node => node.props.children);
    expect(texts).toContain(i18n.t('agents.sessionList.noMatches'));
    expect(texts).toContain(test.label);
    press(hosts(renderer, 'Button')[0]);
    expect(rows(renderer).map(item => item.id)).toEqual(['recovered']);
  });

  it('gives each narrowing cause its own clear control and hands back that action', () => {
    const cleared: string[] = [];
    const renderer = mount(
      contentProps({
        hasActiveQuery: true,
        hasActiveFilters: true,
        isSearching: true,
        searchQuery: 'missing',
        onClearAction: action => {
          cleared.push(action);
        },
      })
    );
    const texts = hosts(renderer, 'Text').map(node => node.props.children);
    expect(texts).toContain(
      `${i18n.t('agents.sessionList.tryDifferentSearch')} ${i18n.t('agents.sessionList.tryAdjustFilters')}`
    );
    const buttons = hosts(renderer, 'Button');
    expect(buttons).toHaveLength(2);
    press(buttons[0]);
    press(buttons[1]);
    // Clearing the search alone cannot add rows while the filter still narrows
    // the list, so each control retires only its own cause.
    expect(cleared).toEqual(['clear-search', 'clear-filters']);
  });

  it('renders empty history as its own surface, not a list of active rows', () => {
    const renderer = mount(
      contentProps({ hasAnySessions: false, activeSessionIds: new Set(['active-only']) })
    );
    expect(hosts(renderer, 'Text').map(node => node.props.children)).toContain('No past sessions');
    expect(hosts(renderer, 'FlashList')).toHaveLength(0);
    expect(rows(renderer)).toEqual([]);
  });

  it('retains cached live rows after a failed refetch', () => {
    const renderer = mount(
      contentProps({
        isError: true,
        sections: [{ title: 'Today', timeZone: 'UTC', data: [session('cached')] }],
        activeSessionIds: new Set(['cached']),
      })
    );
    expect(rows(renderer)).toEqual([{ id: 'cached', live: true, metaWhileLive: true }]);
    // The reserved status line carries the failure: one inline
    // "Couldn't refresh" with a Retry action beside the kept rows.
    const statuses = hosts(renderer, 'AccessibleStatus');
    expect(statuses).toHaveLength(1);
    const [statusLine] = statuses;
    if (!statusLine) {
      throw new Error('no refresh status line rendered');
    }
    expect((statusLine.props as { message: string }).message).toBe("Couldn't refresh");
    const retry = hosts(renderer, 'Pressable').find(
      node => (node.props as { accessibilityLabel?: string }).accessibilityLabel === 'Retry'
    );
    expect(retry).toBeDefined();
  });

  it('shows the retryable full-screen error when a fresh open finds only stale rows and the load failed', () => {
    // A fresh history open whose own load failed must not present rows left by
    // an earlier mount as loaded: the user gets the retryable error instead.
    const renderer = mount(
      contentProps({
        isError: true,
        hasFreshHistory: false,
        sections: [{ title: 'Today', timeZone: 'UTC', data: [session('stale')] }],
        activeSessionIds: new Set(['stale']),
      })
    );
    expect(rows(renderer)).toEqual([]);
    expect(hosts(renderer, 'FlashList')).toHaveLength(0);
    expect(hosts(renderer, 'CenteredState')).toHaveLength(1);
    expect(hosts(renderer, 'AccessibleStatus').map(node => node.props.message)).toContain(
      i18n.t('common.couldNotLoadSessions')
    );
    expect(
      hosts(renderer, 'Button').some(
        node => (node.props as { accessibilityLabel?: string }).accessibilityLabel === 'Retry'
      )
    ).toBe(true);
  });
  it('shows the offline card with Retry instead of skeletons while the read is paused', () => {
    // Offline with nothing of its own cached: the read will not settle until
    // the network returns, so skeletons here would never land. The surface is
    // the app's offline card, and its Retry re-issues the read.
    const onRetryPaused = vi.fn<() => void>();
    const renderer = mount(contentProps({ isPaused: true, isLoading: true, onRetryPaused }));
    const cards = renderer.root.findAllByType(QueryError);
    expect(cards).toHaveLength(1);
    const card = cards[0];
    if (!card) {
      throw new Error('the paused read rendered no offline card');
    }
    expect(card.props.variant).toBe('offline');
    expect(typeof card.props.onRetry).toBe('function');
    expect(skeletonRows(renderer)).toHaveLength(0);
    expect(hosts(renderer, 'Skeleton')).toHaveLength(0);
    expect(hosts(renderer, 'FlashList')).toHaveLength(0);

    act(() => {
      (card.props.onRetry as () => void)();
    });
    expect(onRetryPaused).toHaveBeenCalledOnce();
  });

  it('keeps stale history behind pull recovery feedback and its timeout', async () => {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    vi.useFakeTimers();
    try {
      const props = contentProps({
        isError: true,
        hasFreshHistory: false,
        sections: [{ title: 'Today', timeZone: 'UTC', data: [session('cached')] }],
        refetch: () => promise,
      });
      const renderer = mount(props);
      const refreshControl = hosts(renderer, 'CenteredState')[0]?.props.refreshControl as
        | { props: { onRefresh: () => void } }
        | undefined;
      expect(refreshControl).toBeDefined();
      act(() => {
        refreshControl?.props.onRefresh();
        renderer.update(createElement(AgentSessionListContent, { ...props, isError: false }));
      });
      expect(hosts(renderer, 'StoredSessionRow')).toHaveLength(0);
      expect(busy(hosts(renderer, 'Button')[0])).toBe(true);
      act(() => {
        vi.advanceTimersByTime(PULL_FEEDBACK_BUDGET_MS);
      });
      expect(hosts(renderer, 'StoredSessionRow')).toHaveLength(0);
      expect(busy(hosts(renderer, 'Button')[0])).toBe(false);
      await act(async () => {
        resolve(undefined);
        await promise;
        renderer.update(
          createElement(AgentSessionListContent, {
            ...props,
            isError: false,
            hasFreshHistory: true,
          })
        );
      });
      expect(rows(renderer).map(item => item.id)).toEqual(['cached']);
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps stale history behind repeated pulls from the preserved error', async () => {
    const first = Promise.withResolvers<undefined>();
    const second = Promise.withResolvers<undefined>();
    const refetch = vi
      .fn<ContentProps['refetch']>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    vi.useFakeTimers();
    try {
      const props = contentProps({
        isError: true,
        hasFreshHistory: false,
        sections: [{ title: 'Today', timeZone: 'UTC', data: [session('cached')] }],
        refetch,
      });
      const renderer = mount(props);
      const pull = () =>
        hosts(renderer, 'CenteredState')[0]?.props.refreshControl as
          | { props: { onRefresh: () => void } }
          | undefined;
      act(() => {
        pull()?.props.onRefresh();
        renderer.update(createElement(AgentSessionListContent, { ...props, isError: false }));
      });
      await act(async () => {
        first.reject(new Error('Local refresh failure'));
        await Promise.resolve();
      });
      act(() => {
        vi.advanceTimersByTime(PULL_FEEDBACK_MIN_BEAT_MS);
      });
      expect(hosts(renderer, 'AccessibleStatus').map(node => node.props.message)).toContain(
        i18n.t('common.couldNotLoadSessions')
      );

      act(() => {
        pull()?.props.onRefresh();
      });
      expect(hosts(renderer, 'StoredSessionRow')).toHaveLength(0);
      expect(busy(hosts(renderer, 'Button')[0])).toBe(true);
      await act(async () => {
        second.resolve(undefined);
        await second.promise;
        renderer.update(
          createElement(AgentSessionListContent, {
            ...props,
            isError: false,
            hasFreshHistory: true,
          })
        );
      });
      expect(rows(renderer).map(item => item.id)).toEqual(['cached']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a retrying full-screen error held through a pull and its failure', async () => {
    const pullResult = Promise.withResolvers<undefined>();
    vi.useFakeTimers();
    try {
      const props = contentProps({
        isError: false,
        isRetrying: true,
        hasFreshHistory: false,
        sections: [{ title: 'Today', timeZone: 'UTC', data: [session('cached')] }],
        refetch: () => pullResult.promise,
      });
      const renderer = mount(props);
      expect(hosts(renderer, 'FlashList')).toHaveLength(0);
      const refreshControl = hosts(renderer, 'CenteredState')[0]?.props.refreshControl as
        | { props: { onRefresh: () => void } }
        | undefined;
      expect(refreshControl).toBeDefined();
      act(() => {
        refreshControl?.props.onRefresh();
        renderer.update(createElement(AgentSessionListContent, { ...props, isRetrying: false }));
      });
      expect(hosts(renderer, 'StoredSessionRow')).toHaveLength(0);
      expect(hosts(renderer, 'CenteredState')).toHaveLength(1);
      expect(busy(hosts(renderer, 'Button')[0])).toBe(true);

      await act(async () => {
        pullResult.reject(new Error('Local refresh failure'));
        await Promise.resolve();
      });
      act(() => {
        vi.advanceTimersByTime(PULL_FEEDBACK_MIN_BEAT_MS);
      });
      expect(hosts(renderer, 'StoredSessionRow')).toHaveLength(0);
      expect(hosts(renderer, 'CenteredState')).toHaveLength(1);
      expect(hosts(renderer, 'AccessibleStatus').map(node => node.props.message)).toContain(
        i18n.t('common.couldNotLoadSessions')
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the true empty-history action during a pull', () => {
    const { promise } = Promise.withResolvers<undefined>();
    const renderer = mount(
      contentProps({
        hasAnySessions: false,
        hasFreshHistory: false,
        refetch: () => promise,
      })
    );
    const refreshControl = hosts(renderer, 'CenteredState')[0]?.props.refreshControl as
      | { props: { onRefresh: () => void } }
      | undefined;
    expect(refreshControl).toBeDefined();
    act(() => {
      refreshControl?.props.onRefresh();
    });
    const statusMessages = hosts(renderer, 'AccessibleStatus').map(node => node.props.message);
    expect(statusMessages).not.toContain(i18n.t('common.couldNotLoadSessions'));
    expect(hosts(renderer, 'Button').some(node => busy(node))).toBe(false);
  });

  it('retires a stale pull failure when the screen settles a later non-pull refresh', () => {
    const hang = vi.fn<ContentProps['refetch']>(async () => {
      await new Promise<void>(() => {
        /* The hung-request shape: never settles on its own. */
      });
    });
    vi.useFakeTimers();
    try {
      const props = contentProps({
        sections: [{ title: 'Today', timeZone: 'UTC', data: [session('cached')] }],
        refetch: hang,
      });
      const renderer = mount(props);
      // The pull hangs past the feedback budget: the reserved line fails over
      // to "Couldn't refresh" with Retry.
      const refreshControl = hosts(renderer, 'FlashList')[0]?.props.refreshControl as
        | { props: { onRefresh: () => void } }
        | undefined;
      act(() => {
        refreshControl?.props.onRefresh();
      });
      act(() => {
        vi.advanceTimersByTime(PULL_FEEDBACK_BUDGET_MS);
      });
      expect(hosts(renderer, 'AccessibleStatus').map(node => node.props.message)).toContain(
        "Couldn't refresh"
      );
      expect(
        hosts(renderer, 'Pressable').some(
          node => (node.props as { accessibilityLabel?: string }).accessibilityLabel === 'Retry'
        )
      ).toBe(true);

      // The screen settles a refresh outside the pull lifecycle (focus return,
      // app foreground) afterwards: the stale gesture failure retires from an
      // up-to-date list even though the hung pull never settles.
      act(() => {
        renderer.update(createElement(AgentSessionListContent, { ...props, nonPullRefreshes: 1 }));
      });
      expect(hosts(renderer, 'AccessibleStatus').map(node => node.props.message)).not.toContain(
        "Couldn't refresh"
      );
      expect(
        hosts(renderer, 'Pressable').filter(
          node => (node.props as { accessibilityLabel?: string }).accessibilityLabel === 'Retry'
        )
      ).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { platform: 'ios' as const, floating: true },
    { platform: 'android' as const, floating: false },
  ])(
    'carries the in-flight pull on $platform without pinning the indicator over the first row',
    ({ platform: os, floating }) => {
      platform.OS = os;
      const hang = vi.fn<ContentProps['refetch']>(async () => {
        await new Promise<void>(() => {
          /* The hung-request shape: never settles on its own. */
        });
      });
      const renderer = mount(
        contentProps({
          sections: [{ title: 'Today', timeZone: 'UTC', data: [session('cached')] }],
          refetch: hang,
        })
      );
      const control = () =>
        hosts(renderer, 'FlashList')[0]?.props.refreshControl as
          | ReactElement<{ refreshing: boolean; onRefresh: () => void }>
          | undefined;
      act(() => {
        control()?.props.onRefresh();
      });
      // Android's SwipeRefreshLayout rests its disc on the list's first row
      // (device defect uxs1), so the rows list mounts `RowsRefreshControl`,
      // which parks that disc below the fold (see its test); the reserved band
      // above the rows then shows the wait with a spinner that cannot cover a
      // row. iOS insets its content, so its native indicator stays.
      expect(control()?.type).toBe(RowsRefreshControl);
      expect(control()?.props.refreshing).toBe(true);
      const [status] = hosts(renderer, 'AccessibleStatus');
      expect(status?.props.message).toBe(i18n.t('agents.sessionList.updating'));
      expect(String(status?.props.className).includes('absolute')).toBe(floating);
      expect(hosts(renderer, 'ActivityIndicator')).toHaveLength(floating ? 0 : 1);
    }
  );

  it.each([
    { hasAnySessions: false },
    { hasAnySessions: false, isError: true },
    { hasActiveQuery: true, isSearching: true },
    { hasActiveQuery: true, isSearching: false },
    { hasActiveQuery: true, isSearching: true, isError: true },
    { hasActiveQuery: true, isSearching: false, isError: true },
  ])('centers a refreshable body outside the list for %j', async overrides => {
    const props = contentProps(overrides);
    const renderer = mount(props);
    const centered = hosts(renderer, 'CenteredState');
    expect(centered).toHaveLength(1);
    expect(hosts(renderer, 'FlashList')).toHaveLength(0);
    const refresh = centered[0]?.props.refreshControl as ReactElement<{ onRefresh: () => void }>;
    await act(async () => {
      refresh.props.onRefresh();
      await Promise.resolve();
    });
    expect(props.refetch).toHaveBeenCalledOnce();
  });

  it('keeps the loading skeletons instead of flashing empty history', () => {
    const renderer = mount(contentProps({ isLoading: true, hasAnySessions: false }));
    // The date-header placeholder carries no row testID, so only the eight
    // reserved session placeholders match here.
    expect(skeletonRows(renderer)).toHaveLength(8);
    expect(hosts(renderer, 'Button')).toHaveLength(0);
    expect(rows(renderer)).toEqual([]);
    // The skeleton rows ride in the list data: an empty-data loading state
    // would force the FlashList empty → populated transition that
    // mis-lays-out the swap to real rows (one stray row over a blank gap).
    // The mocked FlashList function component sits between the 'FlashList'
    // host and the content wrapper; it carries the `data` prop.
    const host = renderer.root.find(node => isHost(node, 'FlashList'));
    const composite = host.parent;
    if (!composite) {
      throw new Error('FlashList composite was not rendered');
    }
    // Nine items: one date-header placeholder, then eight session placeholders
    // — the same item-for-item shape the loaded list has.
    expect((composite.props as ListProps).data.map(row => row.kind)).toEqual([
      'section-header-skeleton',
      ...Array.from({ length: 8 }, () => 'skeleton'),
    ]);
  });

  it('swaps the reserved skeleton rows for real rows inside the same mounted list', () => {
    const loaded = contentProps({
      sections: [{ title: 'Today', timeZone: 'UTC', data: [session('landed')] }],
    });
    const renderer = mount(contentProps({ isLoading: true, hasAnySessions: false }));
    const list = renderer.root.find(node => isHost(node, 'FlashList'));
    act(() => {
      renderer.update(createElement(AgentSessionListContent, loaded));
    });
    expect(rows(renderer).map(row => row.id)).toEqual(['landed']);
    expect(hosts(renderer, 'Skeleton')).toHaveLength(0);
    // One list stays mounted across the swap: no FlashList remount, so the
    // rows reuse the reserved space instead of relaying out from empty.
    expect(hosts(renderer, 'FlashList')[0]).toBe(list);
  });

  it('insets the FlashList wrapper by the landscape side insets', () => {
    const sections = [{ title: 'Today', timeZone: 'UTC', data: [session('padded')] }];
    const renderer = mount(contentProps({ sections }));
    const list = renderer.root.find(node => isHost(node, 'FlashList'));
    const contentStyle = () =>
      (list.props as { contentContainerStyle: Record<string, number> }).contentContainerStyle;
    const wrapperStyle = () => {
      // The mock's FlashList composite sits between the host and the wrapper
      // View, so walk up to the first ancestor that carries a style.
      let node: TestRenderer.ReactTestInstance | null = list.parent;
      while (node && !(node.props as { style?: unknown }).style) {
        node = node.parent;
      }
      return (node?.props as { style?: Record<string, number> } | null)?.style;
    };
    const tabClearance = getEffectiveTabBarHeight({
      bottomInset: 0,
      platform: 'ios',
      fontScale: 1,
    });
    // The content container carries the status band's top padding and the
    // bottom tab-bar clearance; the side insets stay off it.
    expect(contentStyle()).toEqual({ paddingTop: 20, paddingBottom: tabClearance });

    // The landscape side insets live on the wrapper around the list.
    expect(wrapperStyle()).toEqual({ paddingLeft: 0, paddingRight: 0 });

    // Rotation pads only the sides; the tab-bar clearance is unchanged.
    controls.leftInset = 47;
    controls.rightInset = 59;
    act(() => {
      renderer.update(createElement(AgentSessionListContent, contentProps({ sections })));
    });
    expect(contentStyle()).toEqual({ paddingTop: 20, paddingBottom: tabClearance });
    expect(wrapperStyle()).toEqual({ paddingLeft: 47, paddingRight: 59 });
  });

  it('renders date-section headers as ordinary in-flow rows', () => {
    const sections = [
      { title: 'Today', timeZone: 'UTC', data: [session('a'), session('b')] },
      { title: 'Older', timeZone: 'UTC', data: [session('c')] },
    ];
    const renderer = mount(contentProps({ sections }));
    expect(hosts(renderer, 'SessionListSectionHeader')).toHaveLength(2);
  });

  it('keeps stale history behind the busy Retry control until refetch completes', () => {
    const onRetry = vi.fn<() => void>();
    const renderer = mount(
      contentProps({
        sections: [{ title: 'Today', timeZone: 'UTC', data: [session('cached')] }],
        isError: false,
        hasAnySessions: true,
        hasFreshHistory: false,
        isRetrying: true,
        onRetry,
      })
    );
    const retry = hosts(renderer, 'Button')[0];
    // Busy keeps the action's face: the spinner takes the icon slot and the
    // label stays drawn at full strength, so the reader still reads "Retry".
    expect(busy(retry)).toBe(true);
    expect(hosts(renderer, 'ActivityIndicator')).toHaveLength(1);
    expect(
      retry?.findAll(node => {
        if (!isHost(node, 'Text')) {
          return false;
        }
        const { children } = node.props;
        return typeof children === 'string' && children === i18n.t('common.retry');
      })
    ).toHaveLength(1);
    press(retry);
    expect(onRetry).not.toHaveBeenCalled();
    expect(hosts(renderer, 'StoredSessionRow')).toHaveLength(0);
    act(() => {
      renderer.update(
        createElement(
          AgentSessionListContent,
          contentProps({
            sections: [{ title: 'Today', timeZone: 'UTC', data: [session('recovered')] }],
            hasFreshHistory: true,
            isRetrying: false,
          })
        )
      );
    });
    expect(rows(renderer).map(item => item.id)).toEqual(['recovered']);
    expect(hosts(renderer, 'Button')).toHaveLength(0);
  });

  it('starts a session from the empty history body instead of dead-ending', () => {
    const onCreateSession = vi.fn<() => void>();
    const renderer = mount(contentProps({ hasAnySessions: false, onCreateSession }));
    const start = hosts(renderer, 'Button')[0];
    if (!start) {
      throw new Error('the empty history body rendered no action');
    }
    expect(busy(start)).toBe(false);
    press(start);
    expect(onCreateSession).toHaveBeenCalledOnce();
  });
});

describe('AgentSessionListContent next-page footer', () => {
  const page = [{ title: 'Today', timeZone: 'UTC', data: [session('a'), session('b')] }];

  it('keeps the loaded rows and offers a retry when the next page failed', () => {
    const onRetryNextPage = vi.fn<() => void>();
    const renderer = mount(
      contentProps({
        sections: page,
        isFetchNextPageError: true,
        onRetryNextPage,
      })
    );
    // The rows the list already loaded stay: a failed older page must never
    // replace the history the reader can see.
    expect(rows(renderer).map(row => row.id)).toEqual(['a', 'b']);
    const retry = hosts(renderer, 'Button')[0];
    if (!retry) {
      throw new Error('the failed next page rendered no retry');
    }
    expect(retry.props.accessibilityLabel).toBe(i18n.t('common.retry'));
    press(retry);
    expect(onRetryNextPage).toHaveBeenCalledOnce();
  });

  it('shows the retry line without a spinner while the failed page stands', () => {
    const renderer = mount(
      contentProps({
        sections: page,
        isFetchNextPageError: true,
        onRetryNextPage: () => undefined,
      })
    );
    expect(hosts(renderer, 'ActivityIndicator')).toHaveLength(0);
    expect(hosts(renderer, 'Text').map(node => node.props.children)).toContain(
      i18n.t('common.couldNotLoadMore')
    );
  });

  it('shows only the spinner while the next page loads', () => {
    const renderer = mount(
      contentProps({
        sections: page,
        isFetchingNextPage: true,
      })
    );
    expect(hosts(renderer, 'ActivityIndicator')).toHaveLength(1);
    expect(hosts(renderer, 'Text').map(node => node.props.children)).not.toContain(
      i18n.t('common.couldNotLoadMore')
    );
  });

  it('renders no footer once the next page fails and the list recovers', () => {
    const renderer = mount(
      contentProps({
        sections: page,
        isFetchNextPageError: true,
        onRetryNextPage: () => undefined,
      })
    );
    expect(hosts(renderer, 'Text').map(node => node.props.children)).toContain(
      i18n.t('common.couldNotLoadMore')
    );
    act(() => {
      renderer.update(
        createElement(AgentSessionListContent, {
          ...contentProps({ sections: page }),
        })
      );
    });
    expect(hosts(renderer, 'Text').map(node => node.props.children)).not.toContain(
      i18n.t('common.couldNotLoadMore')
    );
    expect(hosts(renderer, 'ActivityIndicator')).toHaveLength(0);
  });

  it('says the history stopped at the retention bound', () => {
    const renderer = mount(
      contentProps({
        sections: page,
        isRetentionLimited: true,
      })
    );
    // The bound is a third ending: the rows stay, and the list says why it
    // stopped instead of ending silently like a complete history.
    expect(rows(renderer).map(row => row.id)).toEqual(['a', 'b']);
    expect(hosts(renderer, 'Text').map(node => node.props.children)).toContain(
      i18n.t('agents.sessionList.retentionLimit')
    );
    expect(hosts(renderer, 'Button')).toHaveLength(0);
    expect(hosts(renderer, 'ActivityIndicator')).toHaveLength(0);
  });

  it('shows the failed next page instead of the bound line', () => {
    const renderer = mount(
      contentProps({
        sections: page,
        isRetentionLimited: true,
        isFetchNextPageError: true,
        onRetryNextPage: () => undefined,
      })
    );
    const texts = hosts(renderer, 'Text').map(node => node.props.children);
    expect(texts).toContain(i18n.t('common.couldNotLoadMore'));
    expect(texts).not.toContain(i18n.t('agents.sessionList.retentionLimit'));
  });

  it('shows the spinner instead of the bound line while the next page loads', () => {
    const renderer = mount(
      contentProps({
        sections: page,
        isRetentionLimited: true,
        isFetchingNextPage: true,
      })
    );
    expect(hosts(renderer, 'ActivityIndicator')).toHaveLength(1);
    expect(hosts(renderer, 'Text').map(node => node.props.children)).not.toContain(
      i18n.t('agents.sessionList.retentionLimit')
    );
  });

  it('renders no footer for a complete history', () => {
    const renderer = mount(
      contentProps({
        sections: page,
        isRetentionLimited: false,
      })
    );
    expect(rows(renderer).map(row => row.id)).toEqual(['a', 'b']);
    expect(hosts(renderer, 'Text').map(node => node.props.children)).not.toContain(
      i18n.t('agents.sessionList.retentionLimit')
    );
    expect(hosts(renderer, 'ActivityIndicator')).toHaveLength(0);
  });
});
