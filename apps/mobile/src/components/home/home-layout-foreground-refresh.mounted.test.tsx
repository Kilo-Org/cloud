import { createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import HomeLayout, { unstable_settings } from '@/app/(app)/(tabs)/(0_home)/_layout';

type AppStateListener = (nextState: string) => void;

const state = vi.hoisted(() => ({
  invalidateQueries: vi.fn(),
  appStateListeners: new Set<AppStateListener>(),
  focusCallbacks: new Set<() => void>(),
  focused: true,
}));

vi.mock('@/components/app-screen-layout', () => ({
  appSceneLayout: ({ children }: { children: ReactElement }) => children,
}));
vi.mock('@/components/tab-stack-error-boundary', () => ({
  TabStackErrorBoundary: ({
    children,
    ...props
  }: {
    children: ReactElement;
    queryPrefixes: readonly (readonly unknown[])[];
  }) => createElement('TabStackErrorBoundary', props, children),
}));
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: state.invalidateQueries }),
}));
vi.mock('expo-router', () => ({
  Stack: (props: Record<string, unknown>) => createElement('Stack', props),
  useNavigation: () => ({ isFocused: () => state.focused }),
  useFocusEffect: (effect: () => void) => {
    state.focusCallbacks.add(effect);
  },
}));
vi.mock('react-native', () => ({
  AppState: {
    addEventListener: (event: string, listener: AppStateListener) => {
      if (event === 'change') {
        state.appStateListeners.add(listener);
      }
      return {
        remove: () => {
          state.appStateListeners.delete(listener);
        },
      };
    },
  },
}));

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function mount() {
  act(() => {
    renderer = TestRenderer.create(createElement(HomeLayout));
  });
  const mounted = renderer;
  if (!mounted) {
    throw new Error('renderer did not mount');
  }
  return mounted;
}

function runFocusEffect() {
  for (const effect of state.focusCallbacks) {
    effect();
  }
}

function fireAppState(nextState: string) {
  for (const listener of state.appStateListeners) {
    listener(nextState);
  }
}

function activeSessionInvalidations() {
  return state.invalidateQueries.mock.calls.filter(([options]) => {
    const queryKey = (options as { queryKey?: unknown } | undefined)?.queryKey;
    return JSON.stringify(queryKey) === JSON.stringify([['activeSessions']]);
  });
}

beforeEach(() => {
  state.focused = true;
  state.invalidateQueries.mockClear();
});

afterEach(() => {
  act(() => {
    renderer?.unmount();
  });
  renderer = undefined;
  state.appStateListeners.clear();
  state.focusCallbacks.clear();
});

describe('HomeLayout active sessions freshness', () => {
  it('does not invalidate activeSessions on an AppState active transition', () => {
    mount();

    act(() => {
      fireAppState('background');
      fireAppState('active');
    });

    expect(activeSessionInvalidations()).toEqual([]);
  });

  it('does not invalidate activeSessions on a Home tab focus regain', () => {
    mount();

    // The mount focus is the first focus effect run; the next is a regain.
    act(() => {
      runFocusEffect();
    });
    state.invalidateQueries.mockClear();

    act(() => {
      runFocusEffect();
    });

    expect(activeSessionInvalidations()).toEqual([]);
  });

  it('keeps activeSessions in the tab recovery prefixes and opts out of the root screen boundary', () => {
    const mounted = mount();
    const boundary = mounted.root.findByType('TabStackErrorBoundary' as never);
    const prefixes = boundary.props.queryPrefixes as readonly (readonly unknown[])[];

    expect(prefixes).toEqual(
      expect.arrayContaining([[['activeSessions']], [['agentBriefing']], [['todos']]])
    );
    expect(unstable_settings.screenErrorBoundary).toBeNull();
  });
});
