/* eslint-disable max-lines -- mounted route suite covers scope, repair, parsing, and refresh contracts */
import { createElement } from 'react';
import { type QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearUsageFilters } from '@/components/usage/usage-filters';
import { type UsageBreakdownParams } from '@/components/usage/usage-table';
import { getRouteRecoveryScope } from '@/lib/navigation/route-recovery-scope';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import OrganizationUsageBreakdownRoute from './usage-breakdown';

const TABLE_KEY = [['usageAnalytics', 'getTable']];
const SUMMARY_KEY = [['usageAnalytics', 'getSummary']];
const ORGANIZATION_BREAKDOWN_PATH = '/(app)/(tabs)/(3_profile)/organization/usage-breakdown';
const SCREEN_TYPE = 'OrganizationUsageBreakdownScreen';

type RouteParams = Record<string, string | string[] | undefined>;
type StackRoute = { key: string; name: string; params?: object };
type StackState = { routes: StackRoute[]; index: number };

const params = vi.hoisted((): { current: Record<string, string | string[] | undefined> } => ({
  current: {},
}));

const router = vi.hoisted(() => ({
  push: vi.fn<(href: string) => void>(),
  dismissTo: vi.fn<(href: string) => void>(),
  back: vi.fn<() => void>(),
  replace: vi.fn<(href: string) => void>(),
}));

const pathname = vi.hoisted(() => ({
  current: '/organization/usage-breakdown',
}));

const focusEffect = vi.hoisted(() => ({
  effect: undefined as (() => void) | undefined,
}));

const nav = vi.hoisted(() => {
  type Listener = () => void;
  const listeners = new Map<string, Set<Listener>>();
  const stack: StackState = { routes: [], index: 0 };
  const state = { focused: true, stack };
  const navigation = {
    getState: () => state.stack,
    isFocused: () => state.focused,
    getParent: () => undefined,
    addListener: (event: string, listener: Listener) => {
      const listenersForEvent = listeners.get(event) ?? new Set<Listener>();
      listeners.set(event, listenersForEvent);
      listenersForEvent.add(listener);
      return () => {
        listenersForEvent.delete(listener);
      };
    },
    reset: vi.fn(),
  };
  return { state, navigation, listeners };
});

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

const orgStore = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let snapshot: { organizationId: string | null; isLoaded: boolean } = {
    organizationId: 'org-a',
    isLoaded: true,
  };
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next: { organizationId: string | null; isLoaded: boolean }) => {
      snapshot = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
});

vi.mock('expo-router', () => ({
  useLocalSearchParams: () => params.current,
  usePathname: () => pathname.current,
  useRouter: () => router,
  useNavigation: () => nav.navigation,
  useFocusEffect: (effect: () => void) => {
    focusEffect.effect = effect;
  },
}));

// `route-focus.ts` reads the vendored focus context directly; mocking the
// concrete module keeps a Node test off the navigation stack's build output
// and leaves the no-navigator degradation (a focused route).
vi.mock('expo-router/build/react-navigation/core/NavigationContext', async () => {
  const { createContext } = await import('react');
  return { NavigationContext: createContext<unknown>(undefined) };
});

vi.mock('react-native', () => ({
  AppState: { addEventListener: appState.addEventListener },
}));

vi.mock('@/lib/organization-context', async () => {
  const React = await import('react');
  return {
    useOrganization: () =>
      React.useSyncExternalStore(orgStore.subscribe, orgStore.getSnapshot, orgStore.getSnapshot),
  };
});

vi.mock('@/components/usage/usage-breakdown-screen', () => ({
  OrganizationUsageBreakdownScreen: 'OrganizationUsageBreakdownScreen',
}));

type ScreenProps = {
  organizationIdOverride?: string;
  initial: UsageBreakdownParams;
};

type Rendered = Awaited<ReturnType<typeof renderWithProviders>>;

let rendered: Rendered | undefined = undefined;

const WITH_HUB_STACK: StackState = {
  routes: [
    { key: 'tabs', name: '(tabs)' },
    { key: 'hub', name: 'index' },
    { key: 'usage', name: 'usage-breakdown' },
  ],
  index: 2,
};

function setStack(stack: StackState): void {
  nav.state.stack = stack;
}

async function mountRoute(
  routeParams: RouteParams = {},
  stack: StackState = WITH_HUB_STACK
): Promise<Rendered> {
  params.current = routeParams;
  setStack(stack);
  const result = await renderWithProviders(createElement(OrganizationUsageBreakdownRoute));
  rendered = result;
  return result;
}

function screenNodes(renderer: Rendered['renderer']) {
  return renderer.root.findAll(
    node => typeof node.type === 'string' && (node.type as string) === SCREEN_TYPE
  );
}

function screenProps(renderer: Rendered['renderer']): ScreenProps {
  const screens = screenNodes(renderer);
  expect(screens).toHaveLength(1);
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- renderer props are an index signature */
  return screens[0]?.props as ScreenProps;
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

function backgroundThenActive(): void {
  act(() => {
    appState.emit('background');
  });
  act(() => {
    appState.emit('active');
  });
}

function seedQueries(queryClient: QueryClient): void {
  queryClient.setQueryData(TABLE_KEY, { rows: [] });
  queryClient.setQueryData(SUMMARY_KEY, { total: 0 });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  params.current = {};
  pathname.current = '/organization/usage-breakdown';
  nav.state.focused = true;
  setStack(WITH_HUB_STACK);
  nav.listeners.clear();
  router.push.mockReset();
  router.dismissTo.mockReset();
  router.back.mockReset();
  router.replace.mockReset();
  nav.navigation.reset.mockReset();
  focusEffect.effect = undefined;
  orgStore.set({ organizationId: 'org-a', isLoaded: true });
});

afterEach(() => {
  const current = rendered;
  rendered = undefined;
  current?.unmount();
  appState.clear();
  focusEffect.effect = undefined;
});

describe('OrganizationUsageBreakdownRoute stale organization scope', () => {
  it.each<(string | string[] | undefined)[]>([[undefined], [''], [['', 'org-b']]])(
    'suppresses the screen and dismisses to the hub when the active organization switches away from an implicit scope (%j)',
    async org => {
      const result = await mountRoute(org === undefined ? {} : { org });
      expect(screenNodes(result.renderer)).toHaveLength(1);

      act(() => {
        orgStore.set({ organizationId: 'org-b', isLoaded: true });
      });

      expect(screenNodes(result.renderer)).toHaveLength(0);
      expect(router.dismissTo).toHaveBeenCalledWith(ORGANIZATION_HUB_PATH);
    }
  );

  it.each<(string | string[])[]>([['org-b'], [['org-b', 'org-c']]])(
    'keeps the screen mounted for an explicit organization scope %j across an active organization switch',
    async org => {
      const result = await mountRoute({ org });
      expect(screenProps(result.renderer).organizationIdOverride).toBe('org-b');

      act(() => {
        orgStore.set({ organizationId: 'org-c', isLoaded: true });
      });

      expect(screenNodes(result.renderer)).toHaveLength(1);
      expect(screenProps(result.renderer).organizationIdOverride).toBe('org-b');
      expect(router.dismissTo).not.toHaveBeenCalled();
    }
  );
});

describe('OrganizationUsageBreakdownRoute stack repair', () => {
  it('pushes the missing hub and rebuilt self href with serialized query, encoded filters, encoded org, and stackRebuilt', async () => {
    const encodedFilters = encodeURIComponent(JSON.stringify({ models: ['acme/model'] }));

    await mountRoute(
      {
        range: '7d',
        dimension: 'model',
        filters: encodedFilters,
        org: 'org 1&2',
      },
      {
        routes: [
          { key: 'tabs', name: '(tabs)' },
          { key: 'usage', name: 'usage-breakdown' },
        ],
        index: 1,
      }
    );

    expect(router.push).toHaveBeenCalledTimes(2);
    expect(router.push).toHaveBeenNthCalledWith(
      1,
      '/(app)/(tabs)/(3_profile)/organization?stackRebuilt=1'
    );
    expect(router.push).toHaveBeenNthCalledWith(
      2,
      `${ORGANIZATION_BREAKDOWN_PATH}?range=7d&dimension=model&filters=%7B%22models%22%3A%5B%22acme%2Fmodel%22%5D%7D&org=org%201%262&stackRebuilt=1`
    );
  });

  it('omits filters and org when absent from the rebuilt self href', async () => {
    await mountRoute(
      { range: '90d', dimension: 'feature' },
      {
        routes: [
          { key: 'tabs', name: '(tabs)' },
          { key: 'usage', name: 'usage-breakdown' },
        ],
        index: 1,
      }
    );

    expect(router.push).toHaveBeenCalledTimes(2);
    expect(router.push).toHaveBeenNthCalledWith(
      1,
      '/(app)/(tabs)/(3_profile)/organization?stackRebuilt=1'
    );
    expect(router.push).toHaveBeenNthCalledWith(
      2,
      `${ORGANIZATION_BREAKDOWN_PATH}?range=90d&dimension=feature&stackRebuilt=1`
    );
  });

  it('preserves the first serialized, URL-encoded scope after filters and before org and stackRebuilt in the rebuilt self href', async () => {
    const encodedFilters = encodeURIComponent(JSON.stringify({ models: ['acme/model'] }));
    const encodedScope = encodeURIComponent('org 1&2');
    const encodedOrg = encodeURIComponent('team 3&4');

    await mountRoute(
      {
        range: '7d',
        dimension: 'model',
        filters: encodedFilters,
        scope: ['org 1&2', 'all-orgs'],
        org: 'team 3&4',
      },
      {
        routes: [
          { key: 'tabs', name: '(tabs)' },
          { key: 'usage', name: 'usage-breakdown' },
        ],
        index: 1,
      }
    );

    expect(router.push).toHaveBeenCalledTimes(2);
    expect(router.push).toHaveBeenNthCalledWith(
      1,
      '/(app)/(tabs)/(3_profile)/organization?stackRebuilt=1'
    );
    expect(router.push).toHaveBeenNthCalledWith(
      2,
      `${ORGANIZATION_BREAKDOWN_PATH}?range=7d&dimension=model&filters=%7B%22models%22%3A%5B%22acme%2Fmodel%22%5D%7D&scope=${encodedScope}&org=${encodedOrg}&stackRebuilt=1`
    );
  });

  it('does not repair when the hub is already beneath the focused screen', async () => {
    await mountRoute({ range: '7d', dimension: 'model' });

    expect(router.push).not.toHaveBeenCalled();
  });
});

describe('OrganizationUsageBreakdownRoute query parsing and prop forwarding', () => {
  it('uses the first repeated values and decodes filters before forwarding props', async () => {
    const encodedFilters = encodeURIComponent(
      JSON.stringify({ models: ['acme/model'], excludedModels: ['acme/old'] })
    );

    const result = await mountRoute({
      range: ['7d', '90d'],
      dimension: ['model', 'none'],
      filters: [encodedFilters],
      org: ['org-b', 'org-c'],
    });

    expect(screenProps(result.renderer)).toEqual({
      organizationIdOverride: 'org-b',
      initial: {
        range: '7d',
        dimension: 'model',
        filters: {
          ...clearUsageFilters(),
          models: ['acme/model'],
          excludedModels: ['acme/old'],
        },
      },
    });
  });

  it('forwards the first repeated scope value as initial.scope', async () => {
    const result = await mountRoute({
      scope: ['all-orgs', 'self'],
    });

    expect(screenProps(result.renderer)).toEqual({
      organizationIdOverride: undefined,
      initial: {
        range: '30d',
        dimension: 'none',
        filters: clearUsageFilters(),
        scope: 'all-orgs',
      },
    });
  });

  it('omits scope from initial when the leading scope value is empty', async () => {
    const result = await mountRoute({
      scope: ['', 'all-orgs'],
    });

    expect(screenProps(result.renderer)).toEqual({
      organizationIdOverride: undefined,
      initial: {
        range: '30d',
        dimension: 'none',
        filters: clearUsageFilters(),
      },
    });
  });

  it('falls back to defaults for missing or invalid query values', async () => {
    const result = await mountRoute({
      range: 'bogus',
      dimension: 'bogus',
      filters: '{not-json',
      org: ['', 'org-b'],
    });

    expect(screenProps(result.renderer)).toEqual({
      organizationIdOverride: undefined,
      initial: {
        range: '30d',
        dimension: 'none',
        filters: clearUsageFilters(),
      },
    });
  });

  it('uses defaults when no query params are present', async () => {
    const result = await mountRoute();

    expect(screenProps(result.renderer)).toEqual({
      organizationIdOverride: undefined,
      initial: {
        range: '30d',
        dimension: 'none',
        filters: clearUsageFilters(),
      },
    });
  });
});

describe('OrganizationUsageBreakdownRoute foreground refresh and recovery scope', () => {
  it('registers the usage table recovery scope', async () => {
    await mountRoute({ org: 'org-b' });

    expect(getRouteRecoveryScope(nav.navigation)).toEqual([TABLE_KEY]);
  });

  it('invalidates only the usage table query on a focused active transition', async () => {
    const result = await mountRoute({ org: 'org-b' });
    seedQueries(result.queryClient);

    backgroundThenActive();

    await waitFor(() => result.queryClient.getQueryState(TABLE_KEY)?.isInvalidated === true);
    expect(result.queryClient.getQueryState(SUMMARY_KEY)?.isInvalidated).toBe(false);
  });

  it('does not invalidate on an active transition while the route is unfocused', async () => {
    nav.state.focused = false;
    const result = await mountRoute({ org: 'org-b' });
    seedQueries(result.queryClient);

    backgroundThenActive();
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.queryClient.getQueryState(TABLE_KEY)?.isInvalidated).toBe(false);
    expect(result.queryClient.getQueryState(SUMMARY_KEY)?.isInvalidated).toBe(false);
  });

  it('invalidates only the usage table query on a focus regain after the initial focus', async () => {
    const result = await mountRoute({ org: 'org-b' });
    seedQueries(result.queryClient);

    act(() => {
      focusEffect.effect?.();
    });
    expect(result.queryClient.getQueryState(TABLE_KEY)?.isInvalidated).toBe(false);

    act(() => {
      focusEffect.effect?.();
    });

    await waitFor(() => result.queryClient.getQueryState(TABLE_KEY)?.isInvalidated === true);
    expect(result.queryClient.getQueryState(SUMMARY_KEY)?.isInvalidated).toBe(false);
  });
});
