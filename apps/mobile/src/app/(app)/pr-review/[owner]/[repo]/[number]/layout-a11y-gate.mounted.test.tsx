import type * as ReactQuery from '@tanstack/react-query';
import { createElement, type ElementType, type ReactElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, expect, it, vi } from 'vitest';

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

const foregroundRefresh = vi.hoisted(() => ({
  keys: undefined as readonly (readonly unknown[])[] | undefined,
  options: undefined as { onRefresh?: () => void | Promise<void> } | undefined,
  queryClient: { getQueryCache: () => undefined, invalidateQueries: () => undefined },
  reconcileCalls: [] as { queryClient: unknown; queryKey: readonly unknown[] }[],
}));

vi.mock('@/lib/hooks/use-current-user-id', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useCurrentUserId: () => ({
      userId: useSyncExternalStore(identity.subscribe, identity.get),
    }),
  };
});
vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQueryClient: () => foregroundRefresh.queryClient,
  };
});
vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: (
    keys: readonly (readonly unknown[])[],
    options?: { onRefresh?: () => void | Promise<void> }
  ) => {
    foregroundRefresh.keys = keys;
    foregroundRefresh.options = options;
  },
}));
vi.mock('@/lib/query/infinite-retention', () => ({
  reconcileFirstPage: (queryClient: unknown, queryKey: readonly unknown[]) => {
    foregroundRefresh.reconcileCalls.push({ queryClient, queryKey });
    return Promise.resolve();
  },
}));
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
vi.mock('react-native', () => ({ Platform: { OS: 'android' }, View: 'View' }));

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
  };
});

const SceneBody = 'SceneBody' as ElementType;
const RegisteredScreen = 'RegisteredScreen' as ElementType;

function gate(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.find(
    node => (node.type as string) === 'View' && node.props.collapsable === false
  );
}

beforeEach(() => {
  scene.setFocused(true);
  identity.reset();
  stackState.mounts = 0;
  stackState.renders = 0;
  stackState.screenOptions.length = 0;
  pendingProviderState.userIds.length = 0;
  foregroundRefresh.keys = undefined;
  foregroundRefresh.options = undefined;
  foregroundRefresh.reconcileCalls.length = 0;
});

it('reconciles page one on foreground refresh with the namespace recovery scope', async () => {
  const mounted: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    mounted.current = TestRenderer.create(createElement(PrReviewNumberLayout));
  });
  const renderer = mounted.current;
  if (!renderer) {
    throw new Error('renderer did not mount');
  }

  expect(foregroundRefresh.keys).toEqual([[['githubPrReview']]]);
  await act(async () => {
    await foregroundRefresh.options?.onRefresh?.();
  });
  expect(foregroundRefresh.reconcileCalls).toEqual([
    { queryClient: foregroundRefresh.queryClient, queryKey: [['githubPrReview']] },
  ]);

  act(() => {
    renderer.unmount();
  });
  expect(scene.listenerCount()).toBe(0);
});

it('hides the PR review overview when a review sheet covers it', () => {
  const mounted: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    mounted.current = TestRenderer.create(createElement(PrReviewNumberLayout));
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
  const mounted: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    mounted.current = TestRenderer.create(createElement(PrReviewNumberLayout));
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
    renderer.update(createElement(PrReviewNumberLayout));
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
