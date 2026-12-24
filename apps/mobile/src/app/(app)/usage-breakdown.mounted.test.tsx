import { createElement } from 'react';
import { type QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearUsageFilters } from '@/components/usage/usage-filters';
import { type UsageBreakdownParams } from '@/components/usage/usage-table';
import { getRouteRecoveryScope } from '@/lib/navigation/route-recovery-scope';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import UsageBreakdownRoute from './usage-breakdown';

const TABLE_KEY = [['usageAnalytics', 'getTable']];
const SUMMARY_KEY = [['usageAnalytics', 'getSummary']];
const SCREEN_TYPE = 'PersonalUsageBreakdownScreen';

const params = vi.hoisted((): { current: Record<string, string | string[] | undefined> } => ({
  current: {},
}));

const focusEffect = vi.hoisted(() => ({
  effect: undefined as (() => void) | undefined,
}));

const nav = vi.hoisted(() => {
  const state = { focused: true };
  const navigation = {
    isFocused: () => state.focused,
    getParent: () => undefined,
  };
  return { state, navigation };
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

vi.mock('expo-router', () => ({
  useLocalSearchParams: () => params.current,
  useNavigation: () => nav.navigation,
  useFocusEffect: (effect: () => void) => {
    focusEffect.effect = effect;
  },
}));

vi.mock('react-native', () => ({
  AppState: { addEventListener: appState.addEventListener },
}));

vi.mock('@/components/usage/usage-breakdown-screen', () => ({
  PersonalUsageBreakdownScreen: 'PersonalUsageBreakdownScreen',
}));

type ScreenProps = {
  initial: UsageBreakdownParams;
};

type Rendered = Awaited<ReturnType<typeof renderWithProviders>>;

let rendered: Rendered | undefined = undefined;

async function mountRoute(
  routeParams: Record<string, string | string[] | undefined> = {}
): Promise<Rendered> {
  params.current = routeParams;
  const result = await renderWithProviders(createElement(UsageBreakdownRoute));
  rendered = result;
  return result;
}

function screenNodes(renderer: Rendered['renderer']) {
  return renderer.root.findAll(node => {
    const type: unknown = node.type;
    return typeof type === 'string' && type === SCREEN_TYPE;
  });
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
  nav.state.focused = true;
  focusEffect.effect = undefined;
});

afterEach(() => {
  const current = rendered;
  rendered = undefined;
  current?.unmount();
  appState.clear();
  focusEffect.effect = undefined;
});

describe('UsageBreakdownRoute query parsing and prop forwarding', () => {
  it('uses the first repeated values and decodes filters before forwarding props', async () => {
    const encodedFilters = encodeURIComponent(
      JSON.stringify({ models: ['acme/model'], excludedModels: ['acme/old'] })
    );

    const result = await mountRoute({
      range: ['7d', '90d'],
      dimension: ['model', 'none'],
      filters: [encodedFilters],
    });

    expect(screenProps(result.renderer)).toEqual({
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

  it('falls back to defaults for missing or invalid query values', async () => {
    const result = await mountRoute({ range: 'bogus', dimension: 'bogus', filters: '{not-json' });

    expect(screenProps(result.renderer)).toEqual({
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
      initial: {
        range: '30d',
        dimension: 'none',
        filters: clearUsageFilters(),
      },
    });
  });
});

describe('UsageBreakdownRoute foreground refresh and recovery scope', () => {
  it('registers the usage table recovery scope', async () => {
    await mountRoute();

    expect(getRouteRecoveryScope(nav.navigation)).toEqual([TABLE_KEY]);
  });

  it('invalidates only the usage table query on a focused active transition', async () => {
    const result = await mountRoute();
    seedQueries(result.queryClient);

    backgroundThenActive();

    await waitFor(() => result.queryClient.getQueryState(TABLE_KEY)?.isInvalidated === true);
    expect(result.queryClient.getQueryState(SUMMARY_KEY)?.isInvalidated).toBe(false);
  });

  it('does not invalidate on an active transition while the route is unfocused', async () => {
    nav.state.focused = false;
    const result = await mountRoute();
    seedQueries(result.queryClient);

    backgroundThenActive();
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.queryClient.getQueryState(TABLE_KEY)?.isInvalidated).toBe(false);
    expect(result.queryClient.getQueryState(SUMMARY_KEY)?.isInvalidated).toBe(false);
  });

  it('invalidates only the usage table query on a focus regain after the initial focus', async () => {
    const result = await mountRoute();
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
