import { createElement } from 'react';
import {
  InfiniteQueryObserver,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from '@tanstack/react-query';
import type * as TanStackReactQuery from '@tanstack/react-query';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { getRouteRecoveryScope } from '@/lib/navigation/route-recovery-scope';

const invalidateQueries = vi.hoisted(() => vi.fn());

// When true, the mocked useQueryClient delegates to the real hook, so a probe
// mounted under a real QueryClientProvider reads the provider's client. The
// existing mocked blocks keep this false and get the pass-through spy.
const useRealQueryClient = vi.hoisted(() => ({ value: false }));

const appState = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  return {
    listeners,
    addEventListener: (_event: string, listener: (state: string) => void) => {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
    emit: (state: string): void => {
      for (const listener of listeners) {
        listener(state);
      }
    },
  };
});

const focusState = vi.hoisted(() => ({
  isFocused: true,
}));

// Captures the useFocusEffect callback so a test can simulate a focus event.
const focusEffect = vi.hoisted(() => ({
  effect: undefined as (() => void) | undefined,
}));

vi.mock('react-native', () => ({
  AppState: { addEventListener: appState.addEventListener },
}));

vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof TanStackReactQuery>();
  return {
    ...actual,
    useQueryClient: () =>
      useRealQueryClient.value
        ? actual.useQueryClient()
        : {
            invalidateQueries,
            getQueryCache: () => ({ findAll: () => [] }),
          },
  };
});

// One object per test, like the navigators hand a route: the recovery registry
// keys on this identity and only grows, so a shared object would leak a scope
// into a later test that expects none.
type NavigationStub = { isFocused: () => boolean; getParent: () => undefined };
const navigation: { current: NavigationStub } = {
  current: { isFocused: () => focusState.isFocused, getParent: () => undefined },
};

vi.mock('expo-router', () => ({
  // `isFocused()` is a live call, so a test can blur the route without
  // rerendering the probe - the frozen-tab case.
  useNavigation: () => navigation.current,
  useFocusEffect: (effect: () => void) => {
    focusEffect.effect = effect;
  },
}));

const KEYS: readonly (readonly unknown[])[] = [['securityAgent'], ['organizations']];

const renderCount = { value: 0 };

function Probe({
  queryKeys,
  onRefresh,
  excludeQueryKeys,
}: {
  queryKeys: readonly (readonly unknown[])[];
  onRefresh?: () => void | Promise<void>;
  excludeQueryKeys?: readonly (readonly unknown[])[];
}) {
  renderCount.value += 1;
  useRouteForegroundRefresh(queryKeys, {
    ...(onRefresh === undefined ? {} : { onRefresh }),
    ...(excludeQueryKeys === undefined ? {} : { excludeQueryKeys }),
  });
  return createElement('ProbeText', null, 'probe');
}

/** The app-wide freshness mount shape: keys refreshed, but no recovery scope. */
function AppWideProbe({ queryKeys }: { queryKeys: readonly (readonly unknown[])[] }) {
  useRouteForegroundRefresh(queryKeys, { recoveryScope: false });
  return createElement('AppWideProbeText', null, 'app-wide');
}

const noop = () => undefined;

const mountedRenderers: TestRenderer.ReactTestRenderer[] = [];
const observerUnsubscribes: (() => void)[] = [];

async function settleAsyncWork(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 100; i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- drain chained microtasks between fetches
      await Promise.resolve();
    }
  });
}

async function renderProbe(
  queryKeys: readonly (readonly unknown[])[],
  onRefresh?: () => void | Promise<void>
): Promise<TestRenderer.ReactTestRenderer> {
  const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
    current: undefined,
  };
  await act(async () => {
    await Promise.resolve();
    rendererRef.current = TestRenderer.create(createElement(Probe, { queryKeys, onRefresh }));
  });
  const renderer = rendererRef.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  mountedRenderers.push(renderer);
  return renderer;
}

async function renderProbeWithProvider(
  queryClient: QueryClient,
  queryKeys: readonly (readonly unknown[])[],
  excludeQueryKeys?: readonly (readonly unknown[])[]
): Promise<TestRenderer.ReactTestRenderer> {
  const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
    current: undefined,
  };
  await act(async () => {
    await Promise.resolve();
    rendererRef.current = TestRenderer.create(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(Probe, { queryKeys, excludeQueryKeys })
      )
    );
  });
  const renderer = rendererRef.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  mountedRenderers.push(renderer);
  return renderer;
}

async function renderAppWideProbe(
  queryKeys: readonly (readonly unknown[])[]
): Promise<TestRenderer.ReactTestRenderer> {
  const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
    current: undefined,
  };
  await act(async () => {
    await Promise.resolve();
    rendererRef.current = TestRenderer.create(createElement(AppWideProbe, { queryKeys }));
  });
  const renderer = rendererRef.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  mountedRenderers.push(renderer);
  return renderer;
}

function backgroundThenActive(): void {
  act(() => {
    appState.emit('background');
  });
  act(() => {
    appState.emit('active');
  });
}

describe('useRouteForegroundRefresh mounted', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    navigation.current = { isFocused: () => focusState.isFocused, getParent: () => undefined };
    focusState.isFocused = true;
    focusEffect.effect = undefined;
    renderCount.value = 0;
    invalidateQueries.mockReset();
  });

  afterEach(() => {
    act(() => {
      for (const renderer of mountedRenderers) {
        renderer.unmount();
      }
    });
    mountedRenderers.length = 0;
    appState.listeners.clear();
    focusEffect.effect = undefined;
  });

  it('invalidates exactly the listed keys on the focused foreground transition', async () => {
    await renderProbe(KEYS);

    backgroundThenActive();

    expect(invalidateQueries).toHaveBeenCalledTimes(2);
    expect(invalidateQueries).toHaveBeenNthCalledWith(1, { queryKey: ['securityAgent'] });
    expect(invalidateQueries).toHaveBeenNthCalledWith(2, { queryKey: ['organizations'] });
  });

  it('invalidates nothing on the foreground transition while unfocused', async () => {
    focusState.isFocused = false;
    await renderProbe(KEYS);

    backgroundThenActive();

    expect(invalidateQueries).not.toHaveBeenCalled();
  });

  it('reads focus live without rerendering on the foreground transition', async () => {
    await renderProbe(KEYS);
    const rendersAfterMount = renderCount.value;

    // Blur without rerendering, then foreground the app: the hook reads focus
    // from the navigation object at the event, so a value carried through
    // React state or through a ref written in an effect would be stale here.
    focusState.isFocused = false;
    backgroundThenActive();

    expect(invalidateQueries).not.toHaveBeenCalled();
    // The hook holds no React state of its own, so the AppState transition
    // cannot rerender the route.
    expect(renderCount.value).toBe(rendersAfterMount);
  });

  it('invalidates nothing on the first focus (mount)', async () => {
    await renderProbe(KEYS);

    act(() => {
      focusEffect.effect?.();
    });

    expect(invalidateQueries).not.toHaveBeenCalled();
  });

  it('records the listed keys as the route recovery scope before the first commit', async () => {
    await renderProbe(KEYS);

    // The screen boundary reads this back to refetch before it remounts a route
    // that threw, so it must be there even for a screen that never commits.
    expect(getRouteRecoveryScope(navigation.current)).toEqual(KEYS);
  });

  it('keeps an app-wide freshness mount out of the recovery scope', async () => {
    await renderAppWideProbe(KEYS);

    // These keys are the whole app's freshness, not one route's payloads: a
    // screen that declared nothing must remount instead of refetching them.
    expect(getRouteRecoveryScope(navigation.current)).toEqual([]);
  });

  it('invalidates the keys on a later focus regain', async () => {
    await renderProbe(KEYS);

    act(() => {
      focusEffect.effect?.();
    });
    expect(invalidateQueries).not.toHaveBeenCalled();

    act(() => {
      focusEffect.effect?.();
    });

    expect(invalidateQueries).toHaveBeenCalledTimes(2);
    expect(invalidateQueries).toHaveBeenNthCalledWith(1, { queryKey: ['securityAgent'] });
    expect(invalidateQueries).toHaveBeenNthCalledWith(2, { queryKey: ['organizations'] });
  });

  it('runs onRefresh instead of invalidating the keys on foreground and focus regain', async () => {
    const onRefresh = vi.fn();
    await renderProbe(KEYS, onRefresh);

    act(() => {
      focusEffect.effect?.();
    });
    expect(onRefresh).not.toHaveBeenCalled();

    backgroundThenActive();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(invalidateQueries).not.toHaveBeenCalled();

    act(() => {
      focusEffect.effect?.();
    });
    expect(onRefresh).toHaveBeenCalledTimes(2);
    expect(invalidateQueries).not.toHaveBeenCalled();
  });

  it('still records the recovery scope when onRefresh is provided', async () => {
    await renderProbe(KEYS, vi.fn());

    expect(getRouteRecoveryScope(navigation.current)).toEqual(KEYS);
  });

  it('handles a rejected onRefresh without an unhandled rejection', async () => {
    const onRefresh = vi.fn().mockRejectedValue(new Error('network down'));
    await renderProbe(KEYS, onRefresh);

    backgroundThenActive();
    await act(async () => {
      await Promise.resolve();
    });

    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(invalidateQueries).not.toHaveBeenCalled();
  });
});

describe('useRouteForegroundRefresh key matching with a real QueryClient', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    focusState.isFocused = true;
    focusEffect.effect = undefined;
    useRealQueryClient.value = true;
  });

  afterEach(() => {
    useRealQueryClient.value = false;
    for (const unsubscribe of observerUnsubscribes) {
      unsubscribe();
    }
    observerUnsubscribes.length = 0;
    act(() => {
      for (const renderer of mountedRenderers) {
        renderer.unmount();
      }
    });
    mountedRenderers.length = 0;
    appState.listeners.clear();
    focusEffect.effect = undefined;
  });

  it('invalidates a tRPC-shaped query key with the nested prefix form', async () => {
    const queryClient = new QueryClient();
    const queryFn = vi.fn().mockResolvedValue('sentinel');
    await queryClient.query({ queryKey: [['user', 'getMe']], queryFn });

    await renderProbeWithProvider(queryClient, [[['user']]]);

    backgroundThenActive();

    expect(queryClient.getQueryState([['user', 'getMe']])?.isInvalidated).toBe(true);
  });

  it('does not invalidate a tRPC-shaped query key with the flat prefix form', async () => {
    const queryClient = new QueryClient();
    const queryFn = vi.fn().mockResolvedValue('sentinel');
    await queryClient.query({ queryKey: [['user', 'getMe']], queryFn });

    await renderProbeWithProvider(queryClient, [['user']]);

    backgroundThenActive();

    expect(queryClient.getQueryState([['user', 'getMe']])?.isInvalidated).toBe(false);
  });

  it('skips excluded prefixes while invalidating the rest of a matching prefix', async () => {
    const queryClient = new QueryClient();
    const queryFn = vi.fn().mockResolvedValue('sentinel');
    const creditKey = [
      ['organizations', 'creditTransactionsPage'],
      { input: { organizationId: 'org-1' }, type: 'query' },
    ] as const;
    const listKey = [['organizations', 'list'], { input: {}, type: 'query' }] as const;
    await queryClient.query({ queryKey: creditKey, queryFn });
    await queryClient.query({ queryKey: listKey, queryFn });

    await renderProbeWithProvider(
      queryClient,
      [[['organizations']]],
      [[['organizations', 'creditTransactionsPage']]]
    );

    backgroundThenActive();

    expect(queryClient.getQueryState(creditKey)?.isInvalidated).not.toBe(true);
    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true);
    expect(getRouteRecoveryScope(navigation.current)).toEqual([[['organizations']]]);
  });

  it('refreshes only page one of an active multi-page infinite query on foreground', async () => {
    const queryClient = new QueryClient();
    const key = [['agentBriefing', 'list'], { input: {}, type: 'infinite' }] as const;
    const calls: number[] = [];
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: key,
      queryFn: ({ pageParam }: { pageParam: number }) => {
        calls.push(pageParam);
        return Promise.resolve({ items: [{ id: `p${pageParam}` }] });
      },
      initialPageParam: 0,
      getNextPageParam: (_lastPage, _allPages, lastPageParam: number) => lastPageParam + 1,
      maxPages: 2,
      staleTime: Infinity,
    });
    observerUnsubscribes.push(observer.subscribe(noop));
    await observer.refetch();
    await observer.fetchNextPage();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pageParams).toEqual([1, 2]);
    calls.length = 0;

    await renderProbeWithProvider(queryClient, [[['agentBriefing']]]);

    backgroundThenActive();
    await settleAsyncWork();

    expect(calls).toEqual([0]);
    expect(observer.getCurrentResult().data).toEqual({
      pages: [{ items: [{ id: 'p0' }] }],
      pageParams: [0],
    });
  });

  it('refreshes only page one of an active multi-page infinite query on focus regain', async () => {
    const queryClient = new QueryClient();
    const key = [['agentBriefing', 'list'], { input: { unread: true }, type: 'infinite' }] as const;
    const calls: number[] = [];
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: key,
      queryFn: ({ pageParam }: { pageParam: number }) => {
        calls.push(pageParam);
        return Promise.resolve({ items: [{ id: `p${pageParam}` }] });
      },
      initialPageParam: 0,
      getNextPageParam: (_lastPage, _allPages, lastPageParam: number) => lastPageParam + 1,
      staleTime: Infinity,
    });
    observerUnsubscribes.push(observer.subscribe(noop));
    await observer.refetch();
    await observer.fetchNextPage();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);
    calls.length = 0;

    await renderProbeWithProvider(queryClient, [[['agentBriefing']]]);

    // First focus is the mount focus; the second is a focus regain.
    act(() => {
      focusEffect.effect?.();
    });
    expect(calls).toEqual([]);
    act(() => {
      focusEffect.effect?.();
    });
    await settleAsyncWork();

    expect(calls).toEqual([0]);
    expect(observer.getCurrentResult().data?.pages).toHaveLength(1);
  });

  it('deduplicates overlapping prefixes and keeps finite and excluded matching', async () => {
    const queryClient = new QueryClient();
    const listKey = [['organizations', 'list'], { type: 'infinite' }] as const;
    const excludedKey = [
      ['organizations', 'creditTransactionsPage'],
      { input: { organizationId: 'org-1' }, type: 'infinite' },
    ] as const;
    const finiteKey = [['organizations', 'detail'], { type: 'finite' }] as const;
    const listCalls: number[] = [];
    const excludedCalls: number[] = [];
    const finiteCalls: string[] = [];
    const makeInfinite = (queryKey: readonly unknown[], calls: number[]) =>
      new InfiniteQueryObserver(queryClient, {
        queryKey,
        queryFn: ({ pageParam }: { pageParam: number }) => {
          calls.push(pageParam);
          return Promise.resolve({ items: [{ id: `p${pageParam}` }] });
        },
        initialPageParam: 0,
        getNextPageParam: (_lastPage, _allPages, lastPageParam: number) => lastPageParam + 1,
        staleTime: Infinity,
      });
    const listObserver = makeInfinite(listKey, listCalls);
    const excludedObserver = makeInfinite(excludedKey, excludedCalls);
    const finiteObserver = new QueryObserver(queryClient, {
      queryKey: finiteKey,
      queryFn: () => {
        finiteCalls.push('detail');
        return Promise.resolve({ id: 'detail' });
      },
      staleTime: Infinity,
    });
    observerUnsubscribes.push(listObserver.subscribe(noop));
    observerUnsubscribes.push(excludedObserver.subscribe(noop));
    observerUnsubscribes.push(finiteObserver.subscribe(noop));
    await listObserver.refetch();
    await listObserver.fetchNextPage();
    await excludedObserver.refetch();
    await excludedObserver.fetchNextPage();
    await finiteObserver.refetch();
    expect(listObserver.getCurrentResult().data?.pages).toHaveLength(2);
    expect(excludedObserver.getCurrentResult().data?.pages).toHaveLength(2);
    listCalls.length = 0;
    excludedCalls.length = 0;
    finiteCalls.length = 0;

    await renderProbeWithProvider(
      queryClient,
      [[['organizations']], [['organizations', 'list']]],
      [[['organizations', 'creditTransactionsPage']]]
    );

    backgroundThenActive();
    await settleAsyncWork();

    expect(listCalls).toEqual([0]);
    expect(excludedCalls).toEqual([]);
    expect(finiteCalls).toEqual(['detail']);
    expect(queryClient.getQueryState(excludedKey)?.isInvalidated).not.toBe(true);
    expect(queryClient.getQueryState(finiteKey)?.isInvalidated).not.toBe(true);
    expect(getRouteRecoveryScope(navigation.current)).toEqual([
      [['organizations']],
      [['organizations', 'list']],
    ]);
  });

  it('invalidates inactive and disabled infinite entries without refetching', async () => {
    const queryClient = new QueryClient();
    const inactiveKey = [['securityAgent', 'inactiveList'], { type: 'infinite' }] as const;
    const disabledKey = [['securityAgent', 'disabledList'], { type: 'infinite' }] as const;
    const inactiveCalls: number[] = [];
    const disabledCalls: number[] = [];
    const inactiveObserver = new InfiniteQueryObserver(queryClient, {
      queryKey: inactiveKey,
      queryFn: ({ pageParam }: { pageParam: number }) => {
        inactiveCalls.push(pageParam);
        return Promise.resolve({ items: [{ id: `p${pageParam}` }] });
      },
      initialPageParam: 0,
      getNextPageParam: (_lastPage, _allPages, lastPageParam: number) => lastPageParam + 1,
      staleTime: Infinity,
    });
    const unsubscribeInactive = inactiveObserver.subscribe(noop);
    await inactiveObserver.refetch();
    await inactiveObserver.fetchNextPage();
    unsubscribeInactive();

    const disabledObserver = new InfiniteQueryObserver(queryClient, {
      queryKey: disabledKey,
      queryFn: ({ pageParam }: { pageParam: number }) => {
        disabledCalls.push(pageParam);
        return Promise.resolve({ items: [{ id: `p${pageParam}` }] });
      },
      initialPageParam: 0,
      getNextPageParam: (_lastPage, _allPages, lastPageParam: number) => lastPageParam + 1,
      staleTime: Infinity,
      enabled: false,
    });
    observerUnsubscribes.push(disabledObserver.subscribe(noop));
    queryClient.setQueryData(disabledKey, {
      pages: [{ items: [{ id: 'p0' }] }, { items: [{ id: 'p1' }] }],
      pageParams: [0, 1],
    });
    inactiveCalls.length = 0;
    disabledCalls.length = 0;

    await renderProbeWithProvider(queryClient, [[['securityAgent']]]);

    backgroundThenActive();
    await settleAsyncWork();

    expect(inactiveCalls).toEqual([]);
    expect(disabledCalls).toEqual([]);
    expect(queryClient.getQueryState(inactiveKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(disabledKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(inactiveKey)).toBeDefined();
    expect(queryClient.getQueryData(inactiveKey)).toBeDefined();
  });

  it('retains cached pages and trimmed cursors when page one refresh fails', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = [['agentBriefing', 'list'], { input: { failed: true }, type: 'infinite' }] as const;
    const calls: number[] = [];
    let fail = false;
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: key,
      queryFn: ({ pageParam }: { pageParam: number }) => {
        calls.push(pageParam);
        if (fail) {
          return Promise.reject(new Error('network down'));
        }
        return Promise.resolve({ items: [{ id: `p${pageParam}` }] });
      },
      initialPageParam: 0,
      getNextPageParam: (_lastPage, _allPages, lastPageParam: number) => lastPageParam + 1,
      maxPages: 2,
      staleTime: Infinity,
    });
    observerUnsubscribes.push(observer.subscribe(noop));
    await observer.refetch();
    await observer.fetchNextPage();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pages).toHaveLength(2);
    expect(observer.getCurrentResult().data?.pageParams).toEqual([1, 2]);
    calls.length = 0;
    fail = true;

    await renderProbeWithProvider(queryClient, [[['agentBriefing']]]);

    backgroundThenActive();
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(key)?.error).toBeTruthy();
      expect(observer.getCurrentResult().fetchStatus).toBe('idle');
    });

    expect(calls).toEqual([0]);
    expect(observer.getCurrentResult().data).toEqual({
      pages: [{ items: [{ id: 'p1' }] }, { items: [{ id: 'p2' }] }],
      pageParams: [1, 2],
    });
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  });
});
