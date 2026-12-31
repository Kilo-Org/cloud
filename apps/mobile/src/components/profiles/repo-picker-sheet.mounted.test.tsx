/* eslint-disable max-lines -- the sheet's empty, error, loading, and virtualized list contracts share one mount harness */
/* eslint-disable typescript-eslint/no-deprecated -- the DOM-free `test-renderer` mounts React/RN trees under vitest (see src/test/renderer.ts) */
import { createElement, Fragment, type ReactNode } from 'react';
import { type Href } from 'expo-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type RepoOption,
  type RepoPickerProviders,
} from '@/components/profiles/repo-bindings-model';
import { i18n } from '@/i18n';
import { connectedServicesHref } from '@/lib/profile-navigation';
import { act, TestRenderer } from '@/test/renderer';

import { REPO_SEARCH_DEBOUNCE_MS, RepoPickerSheet } from './repo-picker-sheet';

/**
 * The repo picker's empty state.
 *
 * A person with no repository to pick used to hit a dead end: the list said
 * "No repositories available" and nothing opened the screen where a repository
 * service is connected. The state now carries one action, and that action must
 * not push the Connected services route while the native sheet is still
 * presented — a push under a presented sheet reads as a dead tap — so the push
 * waits for the sheet's finished-dismissal report.
 */

const router = vi.hoisted(() => ({ push: vi.fn<(href: Href) => void>() }));
const themeColors = vi.hoisted(() => ({ calls: 0 }));
const FLASH_LIST_VIEWPORT_ROWS = 12;
const flashListHandle = vi.hoisted(() => ({ scrollToOffset: vi.fn() }));
const flashListMock = vi.hoisted(
  () =>
    (props: {
      data?: ({ fullName?: string; platform?: string } | undefined)[];
      renderItem?: (info: {
        item: { fullName?: string; platform?: string; private?: boolean } | undefined;
        index: number;
      }) => ReactNode;
      keyExtractor?: (
        item: { fullName?: string; platform?: string } | undefined,
        index: number
      ) => string;
      onEndReached?: () => void;
      onEndReachedThreshold?: number;
      ListFooterComponent?: ReactNode;
      ref?: { current: unknown } | ((ref: unknown) => void);
    }) => {
      const handle = { scrollToOffset: flashListHandle.scrollToOffset };
      if (typeof props.ref === 'function') {
        props.ref(handle);
      } else if (props.ref && typeof props.ref === 'object') {
        props.ref.current = handle;
      }
      const visible = (props.data ?? []).slice(0, FLASH_LIST_VIEWPORT_ROWS);
      return createElement(
        'FlashList',
        { ...props, ref: undefined },
        ...visible.map((item, index) =>
          createElement(
            Fragment,
            { key: props.keyExtractor?.(item, index) ?? index },
            props.renderItem?.({ item, index }) ?? null
          )
        ),
        props.ListFooterComponent ?? null
      );
    }
);

vi.mock('expo-router', () => ({ useRouter: () => router }));
vi.mock('@shopify/flash-list', () => ({ FlashList: flashListMock }));
vi.mock('react-native', () => ({
  Keyboard: { dismiss: vi.fn() },
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => {
    themeColors.calls += 1;
    return { mutedForeground: '#888', foreground: '#000' };
  },
}));
// The selector reads the committed connectivity to separate a coded verdict
// from a connectivity failure; this suite exercises the coded states online.
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => 'online',
}));
// The sheet stays mounted through the native dismiss animation, so the stub
// renders `children` whatever `visible` says and exposes `onDismiss` for the
// suite to report the finished dismissal.
vi.mock('@/components/agents/session-page-sheet', () => ({
  SessionPageSheet: (props: { children?: ReactNode }) =>
    createElement('SessionPageSheet', props, props.children),
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: { action?: ReactNode }) => createElement('EmptyState', props, props.action),
  StateAction: 'StateAction',
}));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/eyebrow', () => ({ Eyebrow: 'Eyebrow' }));
vi.mock('@/components/ui/icons', () => ({
  GitBranch: 'GitBranch',
  Lock: 'Lock',
  Plug: 'Plug',
  RotateCcw: 'RotateCcw',
  SearchX: 'SearchX',
  Unlock: 'Unlock',
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/search-field', () => ({ SearchField: 'SearchField' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

/** The props the empty state, its action, the search field and the sheet receive as host nodes. */
type EmptyStateProps = { title?: string; description?: string; action?: ReactNode };
type StateActionProps = { label?: string; onPress?: () => void };
type SearchFieldProps = { onChangeText?: (text: string) => void };
type SheetProps = { visible?: boolean; onClose?: () => void; onDismiss?: () => void };

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function nodesOfType(type: string): TestRenderer.ReactTestInstance[] {
  if (!renderer) {
    throw new Error('Missing renderer');
  }
  return renderer.root.findAll(node => (node.type as string) === type);
}

function emptyStateProps(): EmptyStateProps {
  const [state] = nodesOfType('EmptyState');
  if (!state) {
    throw new Error('the empty state did not render');
  }
  return state.props as EmptyStateProps;
}

function actionProps(): StateActionProps | undefined {
  const [action] = nodesOfType('StateAction');
  return action?.props as StateActionProps | undefined;
}

function sheetProps(): SheetProps[] {
  return nodesOfType('SessionPageSheet').map(node => node.props as SheetProps);
}

function queryErrorProps(): {
  variant?: string;
  title?: string;
  message?: string;
  onRetry?: () => void;
} {
  const [error] = nodesOfType('QueryError');
  if (!error) {
    throw new Error('the query error did not render');
  }
  return error.props as {
    variant?: string;
    title?: string;
    message?: string;
    onRetry?: () => void;
  };
}

function mountSheet(
  href: Href,
  options: {
    isLoading?: boolean;
    isError?: boolean;
    error?: unknown;
    providers?: RepoPickerProviders;
    onRetry?: () => void;
    repositories?: readonly RepoOption[];
    selectedKey?: string | null;
    onSelect?: (repo: RepoOption) => void;
    onSearchChange?: (search: string) => void;
    hasMore?: boolean;
    onLoadMore?: () => void;
    onRetryLoadMore?: () => void;
    isLoadingMore?: boolean;
    isFetchNextPageError?: boolean;
  } = {}
) {
  const onClose = vi.fn<() => void>();
  act(() => {
    renderer = TestRenderer.create(
      createElement(RepoPickerSheet, {
        repositories: options.repositories ?? [],
        isLoading: options.isLoading ?? false,
        isError: options.isError ?? false,
        error: options.error,
        ...(options.providers === undefined ? {} : { providers: options.providers }),
        onRetry: options.onRetry ?? vi.fn<() => void>(),
        selectedKey: options.selectedKey ?? null,
        onSelect: options.onSelect ?? vi.fn<(repo: RepoOption) => void>(),
        onClose,
        connectedServicesHref: href,
        ...(options.onSearchChange === undefined ? {} : { onSearchChange: options.onSearchChange }),
        ...(options.hasMore === undefined ? {} : { hasMore: options.hasMore }),
        ...(options.onLoadMore === undefined ? {} : { onLoadMore: options.onLoadMore }),
        ...(options.onRetryLoadMore === undefined
          ? {}
          : { onRetryLoadMore: options.onRetryLoadMore }),
        ...(options.isLoadingMore === undefined ? {} : { isLoadingMore: options.isLoadingMore }),
        ...(options.isFetchNextPageError === undefined
          ? {}
          : { isFetchNextPageError: options.isFetchNextPageError }),
      })
    );
  });
  return onClose;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  router.push.mockReset();
  flashListHandle.scrollToOffset.mockReset();
  themeColors.calls = 0;
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

describe('RepoPickerSheet empty state', () => {
  it('offers the Connected services action without naming the destination twice', () => {
    mountSheet(connectedServicesHref());

    const state = emptyStateProps();
    const label = i18n.t('integrations.sectionTitle');
    // The action names the destination; the sentence beside it must not name
    // the same destination again, or three lines show it twice and read as two
    // controls.
    expect(state.description).toBe(i18n.t('agentChat.repoPicker.noRepositoriesDescription'));
    expect(state.description).not.toContain(label);
    expect(actionProps()?.label).toBe(label);
  });

  it('pushes Connected services only after the native dismissal reports', () => {
    const onClose = mountSheet(connectedServicesHref());

    act(() => {
      actionProps()?.onPress?.();
    });

    // The sheet is still presented: a push now would land under it, and the
    // tap would look dead.
    expect(onClose).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
    expect(sheetProps().map(props => props.visible)).toEqual([false]);

    // `Sheet` forwards its own close edge for the close this asks for, ahead of
    // the finished-dismissal report. That edge must not become the caller's
    // close or drop the queued route: the sheet is still sliding down.
    act(() => {
      sheetProps()[0]?.onClose?.();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();

    act(() => {
      sheetProps()[0]?.onDismiss?.();
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledExactlyOnceWith('/(app)/(tabs)/(3_profile)/integrations');
  });

  it('carries the scope into the route it opens', () => {
    const onClose = mountSheet(connectedServicesHref('org-1'));

    act(() => {
      actionProps()?.onPress?.();
    });
    act(() => {
      sheetProps()[0]?.onDismiss?.();
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledExactlyOnceWith(
      '/(app)/(tabs)/(3_profile)/integrations?org=org-1'
    );
  });

  it('keeps the search-empty state actionless', async () => {
    mountSheet(connectedServicesHref());

    const [field] = nodesOfType('SearchField');
    if (!field) {
      throw new Error('the search field did not render');
    }
    const { onChangeText } = field.props as SearchFieldProps;
    await act(() => {
      onChangeText?.('nothing-matches');
    });

    const state = emptyStateProps();
    expect(state.title).toBe(i18n.t('common.noRepositoriesFound'));
    expect(actionProps()).toBeUndefined();
  });

  it('names the repository list, not the profiles, when the repository read fails', () => {
    mountSheet(connectedServicesHref(), { isError: true });

    const [error] = nodesOfType('QueryError');
    if (!error) {
      throw new Error('the query error did not render');
    }
    const { title } = error.props as { title?: string };
    expect(title).toBe(i18n.t('common.couldNotLoadRepositories'));
    // The sheet lists repositories; the profile catalog's sentence describes a
    // different list and must not head this failure.
    expect(title).not.toBe(i18n.t('profiles.loadFailed'));
  });

  it('renders the loading state with no failure body', () => {
    mountSheet(connectedServicesHref(), { isLoading: true });

    const [scroll] = nodesOfType('ScrollView');
    expect(scroll?.props.nestedScrollEnabled).toBe(true);
    expect(nodesOfType('RowSkeleton').length).toBeGreaterThan(0);
    expect(nodesOfType('EmptyState')).toHaveLength(0);
    expect(actionProps()).toBeUndefined();
  });

  it('names an access refusal as the permission state and offers no retry', () => {
    mountSheet(connectedServicesHref(), {
      isError: true,
      error: { data: { code: 'FORBIDDEN' } },
    });

    const props = queryErrorProps();
    expect(props.variant).toBe('permission');
    expect(props.title).toBeUndefined();
    expect(props.onRetry).toBeUndefined();
  });

  it('offers a retry for a server fault', () => {
    const onRetry = vi.fn<() => void>();
    mountSheet(connectedServicesHref(), {
      isError: true,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      onRetry,
    });

    const props = queryErrorProps();
    expect(props.variant).toBe('server');
    // The sheet names its own list on a load failure, not the profiles one.
    expect(props.title).toBe(i18n.t('common.couldNotLoadRepositories'));
    expect(props.onRetry).toBe(onRetry);
  });
});

describe('RepoPickerSheet repository list', () => {
  const repositories: RepoOption[] = [
    { platform: 'github', fullName: 'acme/api', private: true },
    { platform: 'gitlab', fullName: 'acme/infra', private: false },
  ];

  it('renders populated rows through a FlashList instead of a ScrollView', () => {
    mountSheet(connectedServicesHref(), { repositories });

    const [list] = nodesOfType('FlashList');
    if (!list) {
      throw new Error('the repository list did not render a FlashList');
    }
    expect(nodesOfType('ScrollView')).toHaveLength(0);
    expect(nodesOfType('ChoiceRow')).toHaveLength(2);
    expect(list.props.nestedScrollEnabled).toBe(true);
    expect(list.props.keyboardShouldPersistTaps).toBe('always');
    expect(list.props.keyboardDismissMode).toBe('on-drag');
    expect(list.props.showsVerticalScrollIndicator).toBe(false);
    expect(list.props.maintainVisibleContentPosition).toEqual({ disabled: true });
  });

  it('mounts only the visible viewport of a large repository list', () => {
    const large: RepoOption[] = Array.from({ length: 200 }, (_, index) => ({
      platform: 'github',
      fullName: `acme/repo-${index}`,
      private: false,
    }));
    mountSheet(connectedServicesHref(), { repositories: large });

    const mountedRows = nodesOfType('ChoiceRow');
    expect(mountedRows.length).toBeGreaterThan(0);
    expect(mountedRows.length).toBeLessThanOrEqual(FLASH_LIST_VIEWPORT_ROWS);
    expect(mountedRows.length).toBeLessThan(large.length);
  });

  it('guards undefined rows in keyExtractor and renderItem', () => {
    mountSheet(connectedServicesHref(), { repositories });
    const [list] = nodesOfType('FlashList');
    if (!list) {
      throw new Error('the repository list did not render a FlashList');
    }
    const keyExtractor = list.props.keyExtractor as (
      item: RepoOption | undefined,
      index: number
    ) => string;
    const renderItem = list.props.renderItem as (info: {
      item: RepoOption | undefined;
      index: number;
    }) => ReactNode;
    expect(keyExtractor(undefined, 4)).toBe('4');
    expect(renderItem({ item: undefined, index: 4 })).toBeNull();
  });

  it('renders the resolved provider rows while the sibling is still pending', () => {
    mountSheet(connectedServicesHref(), {
      repositories: repositories.slice(0, 1),
      isLoading: true,
      providers: {
        github: { isPending: false, isError: false, hasData: true, error: null },
        gitlab: { isPending: true, isError: false, hasData: false, error: null },
      },
    });

    expect(nodesOfType('FlashList')).toHaveLength(1);
    expect(nodesOfType('ChoiceRow')).toHaveLength(1);
    expect(nodesOfType('RowSkeleton')).toHaveLength(0);
    expect(nodesOfType('QueryError')).toHaveLength(0);
  });

  it('keeps the skeleton when a provider resolved empty while the sibling is pending', () => {
    mountSheet(connectedServicesHref(), {
      providers: {
        github: { isPending: false, isError: false, hasData: true, error: null },
        gitlab: { isPending: true, isError: false, hasData: false, error: null },
      },
    });

    expect(nodesOfType('RowSkeleton').length).toBeGreaterThan(0);
    expect(nodesOfType('EmptyState')).toHaveLength(0);
  });

  it('keeps the skeleton when the active search matches none of a resolved provider while the sibling is pending', async () => {
    mountSheet(connectedServicesHref(), {
      repositories: repositories.slice(0, 1),
      providers: {
        github: { isPending: false, isError: false, hasData: true, error: null },
        gitlab: { isPending: true, isError: false, hasData: false, error: null },
      },
    });

    const [field] = nodesOfType('SearchField');
    if (!field) {
      throw new Error('the search field did not render');
    }
    const { onChangeText } = field.props as SearchFieldProps;
    await act(async () => {
      onChangeText?.('nothing-matches');
      await Promise.resolve();
    });

    expect(nodesOfType('RowSkeleton').length).toBeGreaterThan(0);
    expect(nodesOfType('EmptyState')).toHaveLength(0);
  });

  it('keeps the resolved rows and offers a retry banner when the sibling fails', () => {
    const onRetry = vi.fn<() => void>();
    mountSheet(connectedServicesHref(), {
      repositories: repositories.slice(0, 1),
      isError: true,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      providers: {
        github: { isPending: false, isError: false, hasData: true, error: null },
        gitlab: {
          isPending: false,
          isError: true,
          hasData: false,
          error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
        },
      },
      onRetry,
    });

    expect(nodesOfType('ChoiceRow')).toHaveLength(1);
    expect(nodesOfType('QueryError')).toHaveLength(0);
    const [status] = nodesOfType('AccessibleStatus');
    expect(status?.props.message).toBe(i18n.t('common.couldNotLoadRepositories'));
    const [action] = nodesOfType('StateAction');
    const retryActionProps = (action?.props ?? {}) as { label?: string; onPress?: () => void };
    expect(retryActionProps.label).toBe(i18n.t('common.retry'));
    retryActionProps.onPress?.();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('reserves the failure slot even when no sibling failed', () => {
    mountSheet(connectedServicesHref(), {
      repositories,
      providers: {
        github: { isPending: false, isError: false, hasData: true, error: null },
        gitlab: { isPending: false, isError: false, hasData: true, error: null },
      },
    });

    const slot = nodesOfType('View').find(node =>
      String(node.props.className).includes('min-h-[48px]')
    );
    expect(slot).toBeDefined();
    expect(nodesOfType('AccessibleStatus')).toHaveLength(0);
  });

  it('shows the partial-failure notice without Retry for a terminal sibling failure', () => {
    mountSheet(connectedServicesHref(), {
      repositories: repositories.slice(0, 1),
      isError: true,
      error: { data: { code: 'FORBIDDEN' } },
      providers: {
        github: { isPending: false, isError: false, hasData: true, error: null },
        gitlab: {
          isPending: false,
          isError: true,
          hasData: false,
          error: { data: { code: 'FORBIDDEN' } },
        },
      },
    });

    expect(nodesOfType('ChoiceRow')).toHaveLength(1);
    const [status] = nodesOfType('AccessibleStatus');
    expect(status?.props.message).toBe(i18n.t('common.couldNotLoadRepositories'));
    expect(nodesOfType('StateAction')).toHaveLength(0);
  });

  it('shows the skeleton while both providers are pending', () => {
    mountSheet(connectedServicesHref(), {
      providers: {
        github: { isPending: true, isError: false, hasData: false, error: null },
        gitlab: { isPending: true, isError: false, hasData: false, error: null },
      },
    });

    expect(nodesOfType('RowSkeleton').length).toBeGreaterThan(0);
    expect(nodesOfType('EmptyState')).toHaveLength(0);
  });

  it('shows the full error only when every provider failed', () => {
    mountSheet(connectedServicesHref(), {
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      providers: {
        github: {
          isPending: false,
          isError: true,
          hasData: false,
          error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
        },
        gitlab: {
          isPending: false,
          isError: true,
          hasData: false,
          error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
        },
      },
    });

    expect(queryErrorProps().variant).toBe('server');
    expect(nodesOfType('FlashList')).toHaveLength(0);
  });

  it('debounces the server search so a typing burst issues one query', async () => {
    const onSearchChange = vi.fn<(search: string) => void>();
    mountSheet(connectedServicesHref(), { repositories, onSearchChange });

    expect(onSearchChange).toHaveBeenCalledTimes(1);
    expect(onSearchChange).toHaveBeenLastCalledWith('');

    const [field] = nodesOfType('SearchField');
    if (!field) {
      throw new Error('the search field did not render');
    }
    const { onChangeText } = field.props as SearchFieldProps;
    await act(() => {
      onChangeText?.('n');
    });
    await act(() => {
      onChangeText?.('nothing-matches-locally');
    });

    // Neither intermediate keystroke has reached the caller yet.
    expect(onSearchChange).toHaveBeenCalledTimes(1);

    await act(async () => {
      await new Promise<void>(resolve => {
        setTimeout(() => {
          resolve();
        }, REPO_SEARCH_DEBOUNCE_MS + 20);
      });
    });

    expect(onSearchChange).toHaveBeenCalledTimes(2);
    expect(onSearchChange).toHaveBeenLastCalledWith('nothing-matches-locally');
    // The server decides matches: rows returned for the query render even when
    // the local query text matches none of their names.
    expect(nodesOfType('ChoiceRow')).toHaveLength(2);
    expect(nodesOfType('EmptyState')).toHaveLength(0);
  });

  it('requests the next server page near the end only when more rows remain', () => {
    const onLoadMore = vi.fn<() => void>();
    mountSheet(connectedServicesHref(), { repositories, hasMore: true, onLoadMore });

    const [list] = nodesOfType('FlashList');
    const onEndReached = list?.props.onEndReached as (() => void) | undefined;
    expect(onEndReached).toBeTypeOf('function');
    act(() => {
      onEndReached?.();
    });

    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it('does not request another page while one is loading or none remains', () => {
    const onLoadMore = vi.fn<() => void>();
    mountSheet(connectedServicesHref(), {
      repositories,
      hasMore: true,
      isLoadingMore: true,
      onLoadMore,
    });

    const [list] = nodesOfType('FlashList');
    const onEndReached = list?.props.onEndReached as (() => void) | undefined;
    act(() => {
      onEndReached?.();
    });
    expect(onLoadMore).not.toHaveBeenCalled();
  });

  it('omits the page-end callback when no more rows remain', () => {
    const onLoadMore = vi.fn<() => void>();
    mountSheet(connectedServicesHref(), { repositories, hasMore: false, onLoadMore });

    const [list] = nodesOfType('FlashList');
    expect(list?.props.onEndReached).toBeUndefined();
  });

  it('keeps healthy paging alive and offers an explicit footer retry when the next page failed', () => {
    const onLoadMore = vi.fn<() => void>();
    const onRetryLoadMore = vi.fn<() => void>();
    mountSheet(connectedServicesHref(), {
      repositories,
      hasMore: true,
      onLoadMore,
      onRetryLoadMore,
      isFetchNextPageError: true,
    });

    // Reaching the end still notifies the caller so a healthy sibling provider
    // can advance its own next page.
    const [list] = nodesOfType('FlashList');
    const onEndReached = list?.props.onEndReached as (() => void) | undefined;
    act(() => {
      onEndReached?.();
    });
    expect(onLoadMore).toHaveBeenCalledTimes(1);

    const [action] = nodesOfType('StateAction');
    const retryProps = (action?.props ?? {}) as StateActionProps;
    expect(retryProps.label).toBe(i18n.t('common.retryLoadingMore'));
    act(() => {
      retryProps.onPress?.();
    });
    expect(onRetryLoadMore).toHaveBeenCalledTimes(1);
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it('shows a pending state instead of the previous query empty state during debounce', async () => {
    const onSearchChange = vi.fn<(search: string) => void>();
    mountSheet(connectedServicesHref(), { repositories: [], onSearchChange });

    expect(emptyStateProps().title).toBe(i18n.t('agentChat.repoPicker.noRepositories'));

    const [field] = nodesOfType('SearchField');
    if (!field) {
      throw new Error('the search field did not render');
    }
    const { onChangeText } = field.props as SearchFieldProps;
    await act(() => {
      onChangeText?.('missing');
    });

    // The debounce has not committed the new query, but the empty state from
    // the previous query must not flash for it.
    expect(nodesOfType('RowSkeleton').length).toBeGreaterThan(0);
    expect(nodesOfType('EmptyState')).toHaveLength(0);

    await act(async () => {
      await new Promise<void>(resolve => {
        setTimeout(() => {
          resolve();
        }, REPO_SEARCH_DEBOUNCE_MS + 20);
      });
    });
    expect(onSearchChange).toHaveBeenLastCalledWith('missing');
    expect(emptyStateProps().title).toBe(i18n.t('common.noRepositoriesFound'));

    // Clearing the search returns to the empty query; its own empty state must
    // wait for the debounce instead of showing the connect action immediately.
    await act(() => {
      onChangeText?.('');
    });
    expect(nodesOfType('RowSkeleton').length).toBeGreaterThan(0);
    expect(nodesOfType('EmptyState')).toHaveLength(0);

    await act(async () => {
      await new Promise<void>(resolve => {
        setTimeout(() => {
          resolve();
        }, REPO_SEARCH_DEBOUNCE_MS + 20);
      });
    });
    expect(onSearchChange).toHaveBeenLastCalledWith('');
    expect(emptyStateProps().title).toBe(i18n.t('agentChat.repoPicker.noRepositories'));
  });

  it('scrolls back to the top and keeps row props stable when the search changes', async () => {
    mountSheet(connectedServicesHref(), { repositories });

    const [before] = nodesOfType('FlashList');
    const renderItemBefore = before?.props.renderItem;
    const rowRendersBeforeSearch = themeColors.calls;
    flashListHandle.scrollToOffset.mockClear();

    const [field] = nodesOfType('SearchField');
    if (!field) {
      throw new Error('the search field did not render');
    }
    const { onChangeText } = field.props as SearchFieldProps;
    await act(async () => {
      onChangeText?.('acme');
      await Promise.resolve();
    });

    const [after] = nodesOfType('FlashList');
    expect(after?.props.renderItem).toBe(renderItemBefore);
    expect(flashListHandle.scrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: false });
    expect(nodesOfType('ChoiceRow')).toHaveLength(2);
    // Memoized rows receive the same repo objects and selection state, so the
    // filtered array change does not re-render them.
    expect(themeColors.calls).toBe(rowRendersBeforeSearch);
  });
});
