import {
  InfiniteQueryObserver,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from '@tanstack/react-query';
import { createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, expect, it, vi } from 'vitest';

import type * as ProfileRouteStackModule from '@/lib/profile-route-stack';
import { profileStackRepairScreenOptions, TRIGGER_ROUTE_NAMES } from '@/lib/profile-route-stack';

import ProfileLayout from './_layout';

// A route the real contract does not name. The layout must register whatever
// `TRIGGER_ROUTE_NAMES` exports, not a duplicated literal list.
const invoicesQueryKeysSentinel = vi.hoisted(() => ({
  ORGANIZATION_INVOICES_QUERY_KEY: [['organizations', 'invoicesPageSentinel']] as const,
  PERSONAL_INVOICES_QUERY_KEY: [['user', 'invoicesPageSentinel']] as const,
}));
vi.mock('@/lib/invoices-query-key', () => invoicesQueryKeysSentinel);
const creditTransactionsQueryKeySentinel = vi.hoisted(
  () => [['organizations', 'creditTransactionsPageSentinel']] as const
);
vi.mock('@/lib/credit-transactions-query-key', () => ({
  CREDIT_TRANSACTIONS_QUERY_KEY: creditTransactionsQueryKeySentinel,
}));
const creditHistoryForegroundRefreshKeysSentinel = vi.hoisted(() => [
  [['user', 'getCreditDeductionHistorySentinel']] as const,
  [['user', 'getCreditPurchaseHistorySentinel']] as const,
]);
vi.mock('@/lib/credit-history-query-key', () => ({
  CREDIT_HISTORY_FOREGROUND_REFRESH_KEYS: creditHistoryForegroundRefreshKeysSentinel,
}));
const triggerRouteSentinel = vi.hoisted(() => 'triggers/sentinel-route');
vi.mock('@/lib/profile-route-stack', async importOriginal => {
  const actual = (await importOriginal()) as typeof ProfileRouteStackModule;
  return {
    ...actual,
    TRIGGER_ROUTE_NAMES: [...actual.TRIGGER_ROUTE_NAMES, triggerRouteSentinel],
  };
});

const capturedQueryPrefixes = vi.hoisted(() => ({
  queryPrefixes: undefined as readonly (readonly unknown[])[] | undefined,
}));

// The tab's recovery boundary owns the error surface and its reads, which its
// own suite covers. Here it must only capture them and still wrap the
// navigator: a screen throw has to reach it while the scene gate under the
// Stack hides covered scenes.
vi.mock('@/components/tab-stack-error-boundary', () => ({
  TabStackErrorBoundary: ({
    children,
    queryPrefixes,
  }: {
    children: ReactElement;
    queryPrefixes: readonly (readonly unknown[])[];
  }) => {
    capturedQueryPrefixes.queryPrefixes = queryPrefixes;
    return createElement('TabStackErrorBoundary', null, children);
  },
}));
vi.mock('@/components/app-unlock-screen', () => ({
  appUnlockScreenLayout: ({ children }: { children: ReactElement }) => children,
}));
vi.mock('@/components/centered-state-surface', () => ({
  NativeStateSurface: ({ children }: { children: ReactElement }) => children,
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
vi.mock('react-native', () => ({
  View: 'View',
  AppState: { addEventListener: appState.addEventListener },
}));

/**
 * The scene's own navigation object, handed to the layout by the stack. The
 * tab stack's own layout mounts this one, so the gate must sit inside the
 * recovery boundary rather than above it: the boundary replaces the navigator
 * on a throw, and the gate keeps applying to the scenes the navigator mounts.
 */
const scene = vi.hoisted(() => {
  const listeners = new Map<string, Set<(event?: unknown) => void>>();
  let focused = true;
  return {
    setFocused(next: boolean) {
      focused = next;
      for (const listener of listeners.get(next ? 'focus' : 'blur') ?? []) {
        listener();
      }
    },
    navigation: {
      isFocused: () => focused,
      addListener: (event: string, listener: (event?: unknown) => void) => {
        const set = listeners.get(event) ?? new Set<(event?: unknown) => void>();
        set.add(listener);
        listeners.set(event, set);
        return () => {
          set.delete(listener);
        };
      },
    },
  };
});

vi.mock('expo-router', () => ({
  // The real Stack applies the scene layout it is given to each scene it keeps
  // and mounts the screens it is given as children.
  Stack: Object.assign(
    ({
      screenLayout,
      children,
    }: {
      screenLayout: (props: unknown) => ReactElement;
      children?: unknown;
    }) =>
      createElement(
        'TabStack',
        null,
        screenLayout({
          navigation: scene.navigation,
          options: {},
          children: createElement('SceneBody'),
        }),
        children as ReactElement
      ),
    {
      Screen: ({ name, options }: { name: string; options?: unknown }) =>
        createElement('RegisteredScreen', { name, options }),
    }
  ),
  // The tab root settles its switch-input window on focus.
  useFocusEffect: () => undefined,
  useNavigation: () => scene.navigation,
}));

function mount(queryClient = new QueryClient()) {
  const mounted: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    mounted.current = TestRenderer.create(
      createElement(QueryClientProvider, { client: queryClient }, createElement(ProfileLayout))
    );
  });
  const renderer = mounted.current;
  if (!renderer) {
    throw new Error('renderer did not mount');
  }
  return renderer;
}

function gate(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.find(
    node => (node.type as string) === 'View' && node.props.collapsable === false
  );
}

beforeEach(() => {
  scene.setFocused(true);
  appState.clear();
  capturedQueryPrefixes.queryPrefixes = undefined;
});

it('foreground-refreshes its prefixes except infinite and security-owned reads', () => {
  const queryClient = new QueryClient();
  const trpcQueryKey = (path: string[]) => [path, { input: {}, type: 'query' }] as const;
  const refreshedKeys: readonly (readonly unknown[])[] = [
    trpcQueryKey(['user', 'getMe']),
    trpcQueryKey(['user', 'getCreditGrantHistory']),
    trpcQueryKey(['organizations', 'list']),
    trpcQueryKey(['organizations', 'groups', 'list']),
    trpcQueryKey(['personalReviewAgent', 'list']),
    trpcQueryKey(['kiloPass', 'summary']),
    trpcQueryKey(['agentProfiles', 'list']),
  ];
  const excludedKeys: readonly (readonly unknown[])[] = [
    trpcQueryKey(['user', 'getNotificationHistory']),
    trpcQueryKey(['user', 'getCreditDeductionHistorySentinel']),
    trpcQueryKey(['user', 'getCreditPurchaseHistorySentinel']),
    trpcQueryKey(['user', 'invoicesPageSentinel']),
    trpcQueryKey(['organizations', 'creditTransactionsPageSentinel']),
    trpcQueryKey(['organizations', 'invoicesPageSentinel']),
    trpcQueryKey(['organizations', 'groups', 'searchMembers']),
    trpcQueryKey(['organizations', 'securityAgent']),
    trpcQueryKey(['kiloPass', 'getBillingHistory']),
    trpcQueryKey(['kiloPass', 'getCreditHistory']),
    trpcQueryKey(['kiloPass', 'getState']),
  ];
  const securityKey = trpcQueryKey(['securityAgent', 'list']);
  for (const key of [...refreshedKeys, ...excludedKeys, securityKey]) {
    queryClient.setQueryData(key, { marker: true });
  }
  const renderer = mount(queryClient);
  act(() => {
    appState.emit('background');
  });
  act(() => {
    appState.emit('active');
  });
  for (const key of refreshedKeys) {
    expect(queryClient.getQueryState(key)?.isInvalidated, String(key[0])).toBe(true);
  }
  for (const key of [...excludedKeys, securityKey]) {
    expect(queryClient.getQueryState(key)?.isInvalidated, String(key[0])).not.toBe(true);
  }
  act(() => {
    renderer.unmount();
  });
});

it('performs zero refetches for an active multi-page infinite query under an excluded prefix', async () => {
  const queryClient = new QueryClient();
  const infiniteKey = [['user', 'getNotificationHistory'], { input: {}, type: 'query' }] as const;
  const queryFn = vi.fn(({ pageParam }: { pageParam: number }) =>
    Promise.resolve({ page: pageParam })
  );
  const observer = new InfiniteQueryObserver(queryClient, {
    queryKey: infiniteKey,
    queryFn,
    initialPageParam: 0,
    getNextPageParam: (lastPage: { page: number }) =>
      lastPage.page < 2 ? lastPage.page + 1 : undefined,
    staleTime: Infinity,
  });
  await observer.refetch();
  await observer.fetchNextPage();
  await observer.fetchNextPage();
  expect(queryFn).toHaveBeenCalledTimes(3);
  expect(observer.getCurrentResult().data?.pages).toHaveLength(3);
  const unsubscribe = observer.subscribe(() => undefined);
  queryFn.mockClear();

  const renderer = mount(queryClient);
  act(() => {
    appState.emit('background');
  });
  act(() => {
    appState.emit('active');
  });
  await act(async () => {
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
  });

  expect(queryFn).not.toHaveBeenCalled();
  expect(queryClient.getQueryState(infiniteKey)?.isInvalidated).not.toBe(true);

  unsubscribe();
  act(() => {
    renderer.unmount();
  });
});

it.each([
  { name: 'fresh', staleTime: 5 * 60 * 1000, refetches: 0 },
  { name: 'stale', staleTime: 0, refetches: 1 },
])(
  'refetches an active kiloPass.getState observer only while stale ($name)',
  async ({ staleTime, refetches }) => {
    const queryClient = new QueryClient();
    const stateKey = [['kiloPass', 'getState'], { input: {}, type: 'query' }] as const;
    const queryFn = vi.fn(() => Promise.resolve({ marker: true }));
    const observer = new QueryObserver(queryClient, {
      queryKey: stateKey,
      queryFn,
      staleTime,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await act(async () => {
      await observer.refetch();
    });
    queryFn.mockClear();

    const renderer = mount(queryClient);
    act(() => {
      appState.emit('background');
    });
    act(() => {
      appState.emit('active');
    });
    await act(async () => {
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
    });

    expect(queryFn).toHaveBeenCalledTimes(refetches);
    expect(queryClient.getQueryState(stateKey)?.isInvalidated).not.toBe(true);

    unsubscribe();
    act(() => {
      renderer.unmount();
    });
  }
);

it('registers every canonical trigger route with the stack-repair screen options', () => {
  const renderer = mount();
  const triggerScreens = renderer.root
    .findAll(node => (node.type as string) === 'RegisteredScreen')
    .filter(node => String(node.props.name).startsWith('triggers/'));
  expect(triggerScreens.map(node => node.props.name)).toEqual([...TRIGGER_ROUTE_NAMES]);
  expect(triggerScreens.map(node => node.props.name)).toContain(triggerRouteSentinel);
  for (const screen of triggerScreens) {
    expect(screen.props.options).toBe(profileStackRepairScreenOptions);
  }
  act(() => {
    renderer.unmount();
  });
});

it('includes every profile root in the recovery boundary query prefixes', () => {
  const renderer = mount();
  const roots = (capturedQueryPrefixes.queryPrefixes ?? []).flatMap(prefix =>
    prefix.flatMap(part => (Array.isArray(part) ? String(part[0]) : String(part)))
  );
  expect(new Set(roots)).toEqual(
    new Set([
      'user',
      'organizations',
      'personalReviewAgent',
      'kiloPass',
      'agentProfiles',
      'platformIntegrations',
      'githubApps',
      'codingPlans',
      'securityAgent',
      'codeReviews',
      'reviewMemory',
      'spendAlerts',
      'cloudAgentNext',
      'cloudEnvironments',
      'webhookTriggers',
      'moderation',
      'userExports',
      'byok',
    ])
  );
  act(() => {
    renderer.unmount();
  });
});

it('keeps the recovery boundary around the navigator that the gate covers', () => {
  const renderer = mount();
  const boundary = renderer.root.findByType('TabStackErrorBoundary' as never);
  expect(boundary.findAllByType('TabStack' as never).length).toBe(1);
  expect(boundary.findAllByType('SceneBody' as never).length).toBe(1);
  expect(gate(renderer).props).toMatchObject({
    accessibilityElementsHidden: false,
    importantForAccessibility: 'auto',
  });
  act(() => {
    renderer.unmount();
  });
});

it('hides the covered scene inside the boundary and restores it on focus', () => {
  const renderer = mount();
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
});
