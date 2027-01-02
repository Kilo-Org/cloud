/* eslint-disable max-lines -- the shared mounted harness covers hidden lists and cache reconciliation fixtures. */
// Test support for blocked-people-screen.mounted.test.tsx: the module-mock
// harness, the screen state the mocks read, and the mount/query helpers. The
// vi.mock registrations in this module body run while it is evaluated — which
// is why the test file must import this module FIRST, before the screen or any
// other module that has to resolve against these mocks.

import { createElement, type ElementType } from 'react';
import { type Mock, vi } from 'vitest';

import '@/i18n';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { BlockedPeopleScreen } from './blocked-people-screen';
import * as ReactQuery from '@tanstack/react-query';

export type HiddenUsers = { blockedLogins: string[]; mutedLogins: string[] };
type DelayedRead = { snapshot: HiddenUsers; canceled: boolean };
type RevealInput = { githubLogin: string };
type QueryCacheEvent = {
  type: 'updated' | 'removed';
  query: { queryKey: readonly unknown[]; queryHash: string };
  action?: { type: string };
};
type MutationOptions = {
  mutationFn?: (input: RevealInput, context?: unknown) => Promise<unknown>;
  onMutate?: (
    input: RevealInput
  ) =>
    | Promise<{ authEpoch: number; stale: boolean } | undefined>
    | { authEpoch: number; stale: boolean }
    | undefined;
  onSuccess?: (
    result: unknown,
    input: RevealInput,
    context?: { authEpoch: number; stale: boolean }
  ) => Promise<void> | void;
  onError?: (
    error: Error,
    input: RevealInput,
    context?: { authEpoch: number; stale: boolean }
  ) => void;
  onSettled?: () => void;
};

type ScreenState = {
  blockedLogins: string[];
  mutedLogins: string[];
  queryData: HiddenUsers | undefined;
  pendingReads: DelayedRead[];
  error: boolean;
  hasData: boolean;
  fetchStatus: 'fetching' | 'paused' | 'idle';
  isFetching: boolean;
  isRefetching: boolean;
  connectivity: 'online' | 'offline' | 'unknown';
  errorCode: string | undefined;
  mutations: Record<string, MutationOptions>;
  dispatch: { unblock: Mock; unmute: Mock };
  pending: string | null;
  pendingVariables: { githubLogin: string } | null;
  calls: { name: string; input: unknown }[];
  toastError: Mock;
  announceForA11y: Mock;
  refetch: Mock;
  client: {
    invalidateQueries: Mock;
    cancelQueries: Mock;
    setQueryData: Mock;
    getQueryData: Mock;
    getQueryState: Mock;
    getQueryCache: Mock;
  };
  queryCacheListeners: Set<(event: QueryCacheEvent) => void>;
  lastRefreshControl: { props: { refreshing: boolean; onRefresh: unknown } } | null;
};

const state = vi.hoisted((): ScreenState => {
  const queryCacheListeners = new Set<(event: QueryCacheEvent) => void>();
  const queryCache = {
    subscribe: (listener: (event: QueryCacheEvent) => void) => {
      queryCacheListeners.add(listener);
      return () => {
        queryCacheListeners.delete(listener);
      };
    },
  };
  return {
    blockedLogins: [],
    mutedLogins: [],
    queryData: undefined,
    pendingReads: [],
    error: false,
    hasData: true,
    fetchStatus: 'idle' as 'fetching' | 'paused' | 'idle',
    isFetching: false,
    isRefetching: false,
    connectivity: 'online' as 'online' | 'offline' | 'unknown',
    errorCode: undefined as string | undefined,
    mutations: {},
    dispatch: { unblock: vi.fn(), unmute: vi.fn() },
    pending: null,
    pendingVariables: null,
    calls: [],
    toastError: vi.fn(),
    announceForA11y: vi.fn(),
    refetch: vi.fn(),
    queryCacheListeners,
    client: {
      invalidateQueries: vi.fn(),
      cancelQueries: vi.fn(),
      setQueryData: vi.fn(),
      getQueryData: vi.fn(),
      getQueryState: vi.fn(),
      getQueryCache: vi.fn(() => queryCache),
    },
    lastRefreshControl: null as { props: { refreshing: boolean; onRefresh: unknown } } | null,
  };
});

export const screenState = state;

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 2, fontScale: 1 }),
}));
vi.mock('@tanstack/react-query', async importOriginal => {
  // The provider and client stay real so renderWithProviders works; only the
  // hooks the screen calls are replaced.
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQuery: () => ({
      data: state.hasData
        ? { blockedLogins: state.blockedLogins, mutedLogins: state.mutedLogins }
        : null,
      isPending: !state.hasData && !state.error,
      isError: state.error,
      isFetching: state.isFetching,
      isRefetching: state.isRefetching,
      fetchStatus: state.fetchStatus,
      error: state.error
        ? Object.assign(new Error('refetch failed'), { data: { code: state.errorCode } })
        : null,
      refetch: state.refetch,
    }),
    useMutation: (options: { kind: string } & MutationOptions) => {
      state.mutations[options.kind] = options;
      const pending = state.pending === options.kind;
      return {
        mutate: (input: unknown) => {
          state.calls.push({ name: options.kind, input });
        },
        isPending: pending,
        variables: pending ? state.pendingVariables : undefined,
      };
    },
    useQueryClient: () => state.client,
  };
});
vi.mock('sonner-native', () => ({
  toast: { error: state.toastError, success: vi.fn() },
}));
vi.mock('@/lib/a11y/announce', () => ({ announceForA11y: state.announceForA11y }));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    moderation: {
      listHiddenUsers: { queryOptions: () => ({}), queryKey: () => [] },
      unblockUser: {
        mutationOptions: (options: MutationOptions) => ({
          kind: 'unblock',
          mutationFn: state.dispatch.unblock,
          ...options,
        }),
      },
      unmuteUser: {
        mutationOptions: (options: MutationOptions) => ({
          kind: 'unmute',
          mutationFn: state.dispatch.unmute,
          ...options,
        }),
      },
    },
  }),
}));
vi.mock('@/components/ui/icons', () => ({ Ban: 'Ban', BellOff: 'BellOff' }));
// The row primitives notify a selection through the haptic bridge, which loads
// the expo runtime; the suite asserts structure, not feedback.
vi.mock('@/lib/haptics', () => ({
  impactHaptic: () => undefined,
  notificationHaptic: () => undefined,
  selectionHaptic: () => undefined,
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/directional-icons', () => ({ DirectionalChevronRight: 'ChevronRight' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: (props: { children?: unknown; refreshControl?: unknown }) => {
    if (props.refreshControl) {
      state.lastRefreshControl = props.refreshControl as {
        props: { refreshing: boolean; onRefresh: unknown };
      };
    }
    return props.children;
  },
}));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => state.connectivity,
}));

export const BUTTON = 'Button' as ElementType;

let renderer: ReactTestRenderer | undefined = undefined;

export async function mount() {
  const view = await renderWithProviders(createElement(BlockedPeopleScreen));
  renderer = view.renderer;
  return view.renderer.root;
}

export function action(root: ReactTestRenderer['root'], label: string) {
  const found = root.findAll(
    node => Object.is(node.type, BUTTON) && node.props.accessibilityLabel === label
  );
  const [only] = found;
  if (!only || found.length !== 1) {
    throw new Error(`expected one ${label} action, found ${found.length}`);
  }
  return only;
}

export function texts(root: ReactTestRenderer['root']) {
  return root.findAll(node => Object.is(node.type, 'Text')).map(node => node.props.children);
}

export function resetState() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.blockedLogins = ['spammer'];
  state.mutedLogins = ['loudmouth'];
  state.queryData = undefined;
  state.pendingReads = [];
  state.error = false;
  state.hasData = true;
  state.fetchStatus = 'idle';
  state.isRefetching = false;
  state.isFetching = false;
  state.connectivity = 'online';
  state.errorCode = undefined;
  state.mutations = {};
  state.calls = [];
  state.pending = null;
  state.pendingVariables = null;
  state.toastError.mockClear();
  state.announceForA11y.mockClear();
  state.refetch.mockReset();
  state.queryCacheListeners.clear();
  // A fresh client isolates per-client reconciliation state between tests.
  state.client = { ...state.client };
  const queryCache = {
    subscribe: (listener: (event: QueryCacheEvent) => void) => {
      state.queryCacheListeners.add(listener);
      return () => {
        state.queryCacheListeners.delete(listener);
      };
    },
  };
  state.client.getQueryCache = vi.fn(() => queryCache);
  state.client.invalidateQueries.mockReset();
  state.client.invalidateQueries.mockResolvedValue(undefined);
  state.client.cancelQueries.mockReset();
  state.client.cancelQueries.mockImplementation(() => {
    for (const read of state.pendingReads) {
      read.canceled = true;
    }
    state.pendingReads = [];
    // Cancelling a paused retryer returns it to idle, as the real query does.
    if (state.fetchStatus !== 'idle') {
      state.fetchStatus = 'idle';
    }
    return Promise.resolve();
  });
  state.client.setQueryData.mockReset();
  state.client.setQueryData.mockImplementation((_key: unknown, updater: unknown) => {
    // A cache write dispatches a success state and clears the previous error.
    state.error = false;
    state.errorCode = undefined;
    state.queryData =
      typeof updater === 'function'
        ? (updater as (data: HiddenUsers | undefined) => HiddenUsers | undefined)(state.queryData)
        : (updater as HiddenUsers | undefined);
    return state.queryData;
  });
  state.client.getQueryData.mockReset();
  state.client.getQueryData.mockImplementation(() => state.queryData);
  state.client.getQueryState.mockReset();
  state.client.getQueryState.mockImplementation(() => ({
    status: state.error ? 'error' : 'success',
    fetchStatus: state.fetchStatus,
  }));
  state.dispatch.unblock.mockReset();
  state.dispatch.unmute.mockReset();
  state.lastRefreshControl = null;
}

/**
 * Simulates a list read that started while a mutation was in flight. The
 * returned delivery applies its old snapshot only if no cancellation reached
 * the query client first, matching an uncancelled refetch overwriting the
 * cache after the mutation's local update.
 */
export function startDelayedRead(snapshot: HiddenUsers) {
  const read: DelayedRead = { snapshot, canceled: false };
  state.pendingReads.push(read);
  return () => {
    if (!read.canceled) {
      state.queryData = read.snapshot;
    }
  };
}

export function unmountBlockedPeople() {
  act(() => renderer?.unmount());
  renderer = undefined;
}

/** Emits a query-cache action for the list query to the reconciliation listeners. */
export function emitListQueryAction(actionType: 'success' | 'error' | 'invalidate' | 'fetch') {
  const queryKey: readonly unknown[] = [];
  const queryHash = ReactQuery.hashKey(queryKey);
  for (const listener of state.queryCacheListeners) {
    listener({
      type: 'updated',
      query: { queryKey, queryHash },
      action: { type: actionType },
    });
  }
}
