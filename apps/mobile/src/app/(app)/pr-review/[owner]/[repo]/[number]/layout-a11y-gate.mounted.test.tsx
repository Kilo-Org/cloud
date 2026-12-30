import {
  QueryClient,
  QueryClientProvider,
  type QueryKey,
  QueryObserver,
} from '@tanstack/react-query';
import { createElement, type ElementType, type ReactElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, expect, it, vi } from 'vitest';

import { getRouteRecoveryScope } from '@/lib/navigation/route-recovery-scope';

import PrReviewNumberLayout from './_layout';

// The gate is the layout's own `screenLayout`; the unlock surface it wraps in
// production needs i18n, the native keychain and the unlock provider, none of
// which the gate reads, so the wrapper is replaced by its children here.
vi.mock('@/components/app-unlock-screen', () => ({
  appUnlockScreenLayout: ({ children }: { children: ReactElement }) => children,
}));
vi.mock('@/components/centered-state-surface', () => ({
  NativeStateSurface: ({ children }: { children: ReactElement }) => children,
}));
vi.mock('@/components/invalid-route-state', () => ({ InvalidRouteState: 'InvalidRouteState' }));
vi.mock('@/components/pr-review/pr-review-connect-gate', () => ({
  PrReviewConnectGate: ({ children }: { children: ReactElement }) => children,
}));
vi.mock('@/components/use-feedback-prompt', () => ({
  FeedbackPromptProvider: ({ children }: { children: ReactElement }) => children,
}));
const appState = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  return {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
    emit: (state: string) => {
      for (const listener of listeners) {
        listener(state);
      }
    },
    clear: () => {
      listeners.clear();
    },
  };
});
const identity = vi.hoisted(() => {
  let current: string | undefined = undefined;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next: string | undefined) {
      current = next;
      for (const listener of listeners) {
        listener();
      }
    },
    reset() {
      current = undefined;
      listeners.clear();
    },
  };
});

const stackState = vi.hoisted(() => ({
  mounts: 0,
  renders: 0,
  screenOptions: [] as unknown[],
}));

const pendingProviderState = vi.hoisted(() => ({
  userIds: [] as (string | undefined)[],
}));

vi.mock('@/lib/hooks/use-current-user-id', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useCurrentUserId: () => ({
      userId: useSyncExternalStore(identity.subscribe, identity.get),
    }),
  };
});
vi.mock('@/lib/pr-review/pending-review-provider', () => ({
  pendingReviewDraftKey: (...parts: string[]) => parts.join(':'),
  PendingReviewProvider: ({
    children,
    userId,
  }: {
    children: ReactElement;
    userId: string | undefined;
  }) => {
    pendingProviderState.userIds.push(userId);
    return children;
  },
}));
vi.mock('@/lib/form-sheet', () => ({
  useFormSheetScreenOptions: () => ({
    presentation: 'formSheet',
    sheetAllowedDetents: [0.5, 0.94],
    sheetGrabberVisible: true,
    headerShown: false,
    sheetShouldOverflowTopInset: true,
    contentStyle: { backgroundColor: '#101010' },
  }),
}));
vi.mock('react-native', () => ({
  AppState: { addEventListener: appState.addEventListener },
  Platform: { OS: 'android' },
  View: 'View',
}));

/**
 * The scene's own navigation object: the nested Stack hands it to the layout,
 * not the parent navigator's, so the gate keyed on it reports this stack's
 * position. Emitting the event is what a push or sheet presentation does.
 */
const scene = vi.hoisted(() => {
  const listeners = new Map<string, Set<() => void>>();
  let focused = true;
  const navigation = {
    isFocused: () => focused,
    getParent: () => undefined,
    addListener: (event: string, listener: () => void) => {
      const registered = listeners.get(event) ?? new Set<() => void>();
      registered.add(listener);
      listeners.set(event, registered);
      return () => registered.delete(listener);
    },
  };
  return {
    navigation,
    setFocused(next: boolean) {
      focused = next;
      const registered = listeners.get(next ? 'focus' : 'blur');
      if (registered) {
        for (const listener of registered) {
          listener();
        }
      }
    },
    listenerCount: () => [...listeners.values()].reduce((count, set) => count + set.size, 0),
  };
});

vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  // The real Stack applies the layout it is given to the scene it mounts; the
  // declared screens are the routes it can present above that scene.
  const StackMock = ({
    screenLayout,
    screenOptions,
    children,
  }: {
    screenLayout: (props: unknown) => ReactElement;
    screenOptions: unknown;
    children?: ReactNode;
  }) => {
    stackState.renders += 1;
    stackState.screenOptions.push(screenOptions);
    useEffect(() => {
      stackState.mounts += 1;
    }, []);
    return createElement(
      'NestedNavigator',
      null,
      screenLayout({
        navigation: scene.navigation,
        options: {},
        children: createElement('SceneBody'),
      }),
      children
    );
  };
  return {
    Stack: Object.assign(StackMock, {
      Screen: ({ name, options }: { name: string; options?: unknown }) =>
        createElement('RegisteredScreen', { name, options }),
    }),
    useLocalSearchParams: () => ({ owner: 'owner', repo: 'repo', number: '7' }),
    useNavigation: () => scene.navigation,
    useFocusEffect: () => undefined,
  };
});

function layoutElement(queryClient: QueryClient): ReactElement {
  return createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(PrReviewNumberLayout)
  );
}

const SceneBody = 'SceneBody' as ElementType;
const RegisteredScreen = 'RegisteredScreen' as ElementType;

function gate(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.find(
    node => (node.type as string) === 'View' && node.props.collapsable === false
  );
}

beforeEach(() => {
  scene.setFocused(true);
  appState.clear();
  identity.reset();
  stackState.mounts = 0;
  stackState.renders = 0;
  stackState.screenOptions.length = 0;
  pendingProviderState.userIds.length = 0;
});

it('hides the PR review overview when a review sheet covers it', () => {
  const queryClient = new QueryClient();
  const mounted: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    mounted.current = TestRenderer.create(layoutElement(queryClient));
  });
  const renderer = mounted.current;
  if (!renderer) {
    throw new Error('renderer did not mount');
  }

  const navigator = renderer.root.findByType('NestedNavigator' as ElementType);
  expect(navigator.findByType(SceneBody)).toBeTruthy();
  expect(
    navigator.findAllByType(RegisteredScreen).map(node => node.props.name as string)
  ).toContain('comment-composer');
  expect(gate(renderer).props).toMatchObject({
    accessibilityElementsHidden: false,
    importantForAccessibility: 'auto',
  });

  act(() => {
    scene.setFocused(false);
  });
  expect(gate(renderer).props).toMatchObject({
    accessibilityElementsHidden: true,
    importantForAccessibility: 'no-hide-descendants',
  });

  act(() => {
    scene.setFocused(true);
  });
  expect(gate(renderer).props).toMatchObject({
    accessibilityElementsHidden: false,
    importantForAccessibility: 'auto',
  });

  act(() => {
    renderer.unmount();
  });
  expect(scene.listenerCount()).toBe(0);
});

it('keeps the Stack mounted with stable screen options across identity changes', () => {
  const queryClient = new QueryClient();
  const mounted: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    mounted.current = TestRenderer.create(layoutElement(queryClient));
  });
  const renderer = mounted.current;
  if (!renderer) {
    throw new Error('renderer did not mount');
  }

  const screenOptionsFor = (name: string) =>
    renderer.root.findByProps({ name }).props.options as object;
  const sheetOptions = screenOptionsFor('comment-composer');
  const mergeOptions = screenOptionsFor('merge');
  const stackScreenOptions = stackState.screenOptions.at(-1);
  expect(stackState.mounts).toBe(1);
  expect(pendingProviderState.userIds.at(-1)).toBeUndefined();

  act(() => {
    identity.set('user-a');
  });
  expect(pendingProviderState.userIds.at(-1)).toBe('user-a');
  act(() => {
    identity.set(undefined);
  });
  expect(pendingProviderState.userIds.at(-1)).toBeUndefined();
  act(() => {
    identity.set('user-b');
  });
  expect(pendingProviderState.userIds.at(-1)).toBe('user-b');

  expect(stackState.mounts).toBe(1);
  // Identity updates re-render only the gate below the layout: the Stack
  // element is not recreated at all, so it is not even re-rendered.
  expect(stackState.renders).toBe(1);
  expect(pendingProviderState.userIds).toEqual([undefined, 'user-a', undefined, 'user-b']);
  expect(screenOptionsFor('comment-composer')).toBe(sheetOptions);
  expect(screenOptionsFor('merge')).toBe(mergeOptions);
  expect(stackState.screenOptions.at(-1)).toBe(stackScreenOptions);

  // A route-level re-render (same params) keeps the memoized option objects
  // and the Stack instance; without memoization these would be reallocated.
  act(() => {
    renderer.update(layoutElement(queryClient));
  });
  expect(stackState.mounts).toBe(1);
  expect(screenOptionsFor('comment-composer')).toBe(sheetOptions);
  expect(screenOptionsFor('merge')).toBe(mergeOptions);
  expect(stackState.screenOptions.at(-1)).toBe(stackScreenOptions);
  expect(
    renderer.root.findAllByType(RegisteredScreen).map(node => node.props.name as string)
  ).toEqual([
    'index',
    'comment-composer',
    'conversation-comment',
    'comment-edit',
    'review-submit',
    'merge',
    'file-navigator',
  ]);

  act(() => {
    renderer.unmount();
  });
  expect(scene.listenerCount()).toBe(0);
});

it('refreshes single-page reads on foreground without invalidating retained diff pages and context', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const procedures = {
    getPullRequest: 'query',
    listChecks: 'query',
    getMergeState: 'query',
    listFiles: 'infinite',
    listReviewThreads: 'infinite',
    getFileLines: 'query',
    listInbox: 'infinite',
  } as const;
  const queryKeys: Record<keyof typeof procedures, QueryKey> = {
    getPullRequest: [
      ['githubPrReview', 'getPullRequest'],
      { input: { owner: 'owner', repo: 'repo', number: 7 }, type: 'query' },
    ],
    listChecks: [
      ['githubPrReview', 'listChecks'],
      { input: { owner: 'owner', repo: 'repo', number: 7 }, type: 'query' },
    ],
    getMergeState: [
      ['githubPrReview', 'getMergeState'],
      { input: { owner: 'owner', repo: 'repo', number: 7 }, type: 'query' },
    ],
    listFiles: [
      ['githubPrReview', 'listFiles'],
      { input: { owner: 'owner', repo: 'repo', number: 7 }, type: 'infinite' },
    ],
    listReviewThreads: [
      ['githubPrReview', 'listReviewThreads'],
      { input: { owner: 'owner', repo: 'repo', number: 7 }, type: 'infinite' },
    ],
    getFileLines: [
      ['githubPrReview', 'getFileLines'],
      { input: { owner: 'owner', repo: 'repo', number: 7 }, type: 'query' },
    ],
    listInbox: [
      ['githubPrReview', 'listInbox'],
      { input: { owner: 'owner', repo: 'repo', number: 7 }, type: 'infinite' },
    ],
  };
  const fetchers: Record<string, ReturnType<typeof vi.fn>> = {};
  const unsubscribes: (() => void)[] = [];
  for (const [procedure, queryKey] of Object.entries(queryKeys)) {
    const fetcher = vi.fn().mockResolvedValue('fresh');
    fetchers[procedure] = fetcher;
    queryClient.setQueryData(queryKey, 'cached', { updatedAt: Date.now() });
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: fetcher,
      staleTime: Infinity,
    });
    unsubscribes.push(observer.subscribe(() => undefined));
  }
  const mounted: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  try {
    act(() => {
      mounted.current = TestRenderer.create(layoutElement(queryClient));
    });
    expect(getRouteRecoveryScope(scene.navigation)).toEqual([[['githubPrReview']]]);
    await act(async () => {
      appState.emit('active');
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });

    expect(fetchers.getPullRequest).toHaveBeenCalledTimes(1);
    expect(fetchers.listChecks).toHaveBeenCalledTimes(1);
    expect(fetchers.getMergeState).toHaveBeenCalledTimes(1);

    for (const procedure of [
      'listFiles',
      'listReviewThreads',
      'getFileLines',
      'listInbox',
    ] as const) {
      expect(fetchers[procedure]).not.toHaveBeenCalled();
      expect(queryClient.getQueryState(queryKeys[procedure])?.isInvalidated).not.toBe(true);
      expect(queryClient.getQueryState(queryKeys[procedure])?.data).toBe('cached');
    }
  } finally {
    act(() => {
      mounted.current?.unmount();
    });
    for (const unsubscribe of unsubscribes) {
      unsubscribe();
    }
    queryClient.clear();
  }
});
