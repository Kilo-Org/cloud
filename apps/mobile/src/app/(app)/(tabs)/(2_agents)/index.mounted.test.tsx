/* eslint-disable max-lines -- mounted route outcomes and Settings recovery share the native boundary harness. */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildGlanceableSnapshot,
  type GlanceableAgentsSnapshot,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import AgentSessionList, { buildGitHubInstallOutcomeAlert } from './index';
import {
  getGitHubInstallReturnOutcome,
  setGitHubInstallReturnOutcome,
} from '@/lib/github-install-return';
import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';
import {
  _resetGlanceablePersistForTests,
  _setLastGlanceableSnapshotForTests,
} from '@/lib/glanceable/persist';
import { _setScopeStoreForTests } from '@/lib/glanceable/scope';
import {
  type GlanceableSink,
  registerGlanceableSink,
  unregisterGlanceableSink,
} from '@/lib/glanceable/sink-registry';
import { ACTIVE_USER_ID_KEY } from '@/lib/storage-keys';

const alertMock = vi.hoisted(() => vi.fn());
const platformMock = vi.hoisted(() => ({ OS: 'ios' }));
const handoffUrlMock = vi.hoisted(() => vi.fn());
const openAuthSessionMock = vi.hoisted(() => vi.fn());
const openBrowserMock = vi.hoisted(() => vi.fn());
const focusedRoute = vi.hoisted(() => ({ focused: true }));
const routeParams = vi.hoisted(() => {
  const params: Record<string, string | undefined> = {};
  return { params };
});
// One object, like the real `useRouter`: a fresh one per render would change
// the identity an effect keys on. Real `setParams` shallow-merges and cannot
// delete a key, and the real `useLocalSearchParams` then hides an undefined
// value, so the router suite's implementation writes the same merge below.
const routeRouter = vi.hoisted(() => ({ setParams: vi.fn() }));
const appStateListeners = vi.hoisted(() => new Set<(state: string) => void>());
const activityKit = vi.hoisted(() => ({ denied: false, available: false, settingsOpen: false }));
// The widget press sweep pulls the widget layout, expo-widgets, and the
// glanceable action chain (expo-crypto and friends) into the route. None of
// that native boundary runs under the mounted renderer, so the sweep is mocked
// at its module boundary like `@/glanceable-ios/ios-sink` above.
const widgetActionsMock = vi.hoisted(() => ({ runPendingWidgetActions: vi.fn() }));
// The account scope line and the Sessions | To-dos switch are built once by the
// route and handed to whichever view renders, so capture both deliveries.
const tabHeader = vi.hoisted(() => ({
  sessions: undefined as ReactNode,
  todos: undefined as ReactNode,
  onChange: undefined as ((view: 'sessions' | 'todos') => void) | undefined,
}));

vi.mock('react-native', () => ({
  Alert: { alert: alertMock },
  Platform: platformMock,
  View: 'View',
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appStateListeners.add(listener);
      return {
        remove: () => {
          appStateListeners.delete(listener);
        },
      };
    },
  },
  Linking: {
    openSettings: () => {
      activityKit.settingsOpen = true;
    },
  },
}));

vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return {
    useFocusEffect: (effect: Parameters<typeof useEffect>[0]) => {
      const focused = focusedRoute.focused;
      useEffect(() => (focused ? effect() : undefined), [effect, focused]);
    },
    useLocalSearchParams: () =>
      Object.fromEntries(
        Object.entries(routeParams.params).filter(([, value]) => value !== undefined)
      ),
    useRouter: () => routeRouter,
  };
});

// `failIdentityReadOnce` fails the identity read alone. The master-switch read
// runs first, and its own failure keeps the surfaces on rather than skipping
// recovery, so a first-call rejection would not exercise the identity path.
const storage = vi.hoisted(() => ({ failIdentityReadOnce: false }));
const scopeStore = {
  getItemAsync(key: string): Promise<string | null> {
    if (key === WIDGET_STORE_CLASS_MARKER.key) {
      return Promise.resolve(WIDGET_STORE_CLASS_MARKER.value);
    }
    if (key !== ACTIVE_USER_ID_KEY) {
      return Promise.resolve(null);
    }
    if (storage.failIdentityReadOnce) {
      storage.failIdentityReadOnce = false;
      return Promise.reject(new Error('storage unavailable'));
    }
    return Promise.resolve('u1');
  },
};
vi.mock('expo-secure-store', async () => {
  const { WIDGET_STORE_CLASS_MARKER: marker } = await import('@/lib/auth/secure-store-gated');
  return {
    getItemAsync: vi.fn((key: string) => {
      if (key === marker.key) {
        return marker.value;
      }
      if (key !== ACTIVE_USER_ID_KEY) {
        return null;
      }
      if (storage.failIdentityReadOnce) {
        storage.failIdentityReadOnce = false;
        throw new Error('storage unavailable');
      }
      return 'u1';
    }),
  };
});

vi.mock('@/glanceable-ios/ios-sink', () => ({
  getActivityKitDenied: () => activityKit.denied,
  clearActivityKitDeniedIfAvailable: () => {
    if (!activityKit.denied || !activityKit.available) {
      return false;
    }
    activityKit.denied = false;
    return true;
  },
}));

vi.mock('@/glanceable-ios/widget-actions', () => ({
  runPendingWidgetActions: widgetActionsMock.runPendingWidgetActions,
}));

vi.mock('expo-web-browser', () => ({
  openAuthSessionAsync: openAuthSessionMock,
  openBrowserAsync: openBrowserMock,
}));

vi.mock('@/lib/config', () => ({
  WEB_BASE_URL: 'https://web.test',
}));

vi.mock('@/lib/app-shell-handoff', () => ({
  appShellHandoffUrl: handoffUrlMock,
}));

vi.mock('@/components/agents/session-list-screen', () => ({
  AgentSessionListScreen: (props: { tabHeader?: ReactNode }) => {
    tabHeader.sessions = props.tabHeader;
    return props.tabHeader === undefined ? null : (props.tabHeader as ReactElement);
  },
}));

vi.mock('@/components/todos/agents-view-segment', () => ({
  AgentsViewSegment: (props: { onChange?: (view: string) => void }) => {
    tabHeader.onChange = props.onChange;
    return null;
  },
}));

vi.mock('@/components/todos/todo-lists-screen', () => ({
  TodoListsScreen: (props: { tabHeader?: ReactNode }) => {
    tabHeader.todos = props.tabHeader;
    return props.tabHeader === undefined ? null : (props.tabHeader as ReactElement);
  },
}));

type AlertButton = { text: string; onPress?: () => void };

const noOp = () => undefined;

function mountRoute() {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(AgentSessionList));
  });
  if (!ref.current) {
    throw new Error('route did not render');
  }
  return ref.current;
}

async function flushMicrotasks() {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

function lastAlertButtons(): AlertButton[] | undefined {
  return alertMock.mock.calls.at(-1)?.[2] as AlertButton[] | undefined;
}

describe('buildGitHubInstallOutcomeAlert (C13 outcome states)', () => {
  it('returns null for the empty state (no return outcome)', () => {
    expect(buildGitHubInstallOutcomeAlert(null, () => undefined)).toBeNull();
  });

  it('happy state: connected message and Continue, no recovery action', () => {
    expect(buildGitHubInstallOutcomeAlert({ kind: 'success' }, () => undefined)).toEqual({
      title: 'GitHub App installed',
      message: 'Your repositories are now connected.',
      buttons: [{ text: 'Continue' }],
    });
  });

  it('pending state: admin approval message and Done', () => {
    expect(buildGitHubInstallOutcomeAlert({ kind: 'pending' }, () => undefined)).toEqual({
      title: 'Awaiting admin approval',
      message: 'An organization admin must approve the installation request.',
      buttons: [{ text: 'Done' }],
    });
  });

  it('retryable state: Try again wires the recovery callback', () => {
    const alert = buildGitHubInstallOutcomeAlert(
      { kind: 'error', code: 'installation_failed' },
      noOp
    );
    expect(alert?.title).toBe('Installation did not complete');
    expect(alert?.buttons).toHaveLength(1);
    expect(alert?.buttons[0]?.text).toBe('Try again');
    expect(alert?.buttons[0]?.onPress).toBe(noOp);
  });

  it('non-retryable states: show the reason and Back, never retry', () => {
    for (const code of [
      'install_state_user_mismatch',
      'not_installation_admin',
      'installation_already_claimed',
      'shared_installation_disabled',
      'incompatible_workflow',
      'installation_unavailable',
      'multiple_installations_disabled',
      'installation_start_refused',
    ] as const) {
      const alert = buildGitHubInstallOutcomeAlert({ kind: 'error', code }, () => undefined);
      expect(alert?.buttons).toEqual([{ text: 'Back' }]);
      expect(alert?.buttons[0]?.onPress).toBeUndefined();
    }
    expect(
      buildGitHubInstallOutcomeAlert(
        { kind: 'error', code: 'shared_installation_disabled' },
        () => undefined
      )
    ).toEqual({
      title: 'Cannot complete installation',
      message:
        'That GitHub installation is already connected to another Kilo account. Disconnect it there first.',
      buttons: [{ text: 'Back' }],
    });
    expect(
      buildGitHubInstallOutcomeAlert(
        { kind: 'error', code: 'incompatible_workflow' },
        () => undefined
      )
    ).toEqual({
      title: 'Cannot complete installation',
      message:
        'That GitHub installation is already connected to another Kilo account. Disconnect it there first.',
      buttons: [{ text: 'Back' }],
    });
    expect(
      buildGitHubInstallOutcomeAlert(
        { kind: 'error', code: 'installation_start_refused' },
        () => undefined
      )
    ).toEqual({
      title: 'Cannot complete installation',
      message:
        'Only a GitHub admin of that account can connect it. Ask an organization admin to install Kilo.',
      buttons: [{ text: 'Back' }],
    });
    expect(
      buildGitHubInstallOutcomeAlert(
        { kind: 'error', code: 'install_state_user_mismatch' },
        () => undefined
      )?.title
    ).toBe('Account mismatch');
    expect(
      buildGitHubInstallOutcomeAlert(
        { kind: 'error', code: 'not_installation_admin' },
        () => undefined
      )?.title
    ).toBe('Cannot complete installation');
    expect(
      buildGitHubInstallOutcomeAlert(
        { kind: 'error', code: 'installation_unavailable' },
        () => undefined
      )?.message
    ).toBe(
      'This GitHub App installation is suspended or no longer available. Restore or reinstall it in GitHub, then start again.'
    );
    expect(
      buildGitHubInstallOutcomeAlert(
        { kind: 'error', code: 'multiple_installations_disabled' },
        () => undefined
      )
    ).toEqual({
      title: 'Cannot complete installation',
      message: 'This Kilo organization can currently connect only one GitHub organization.',
      buttons: [{ text: 'Back' }],
    });
  });
});

describe('Agents tab return-outcome rendering', () => {
  beforeEach(() => {
    alertMock.mockReset();
    handoffUrlMock.mockReset();
    handoffUrlMock.mockResolvedValue('https://web.test/app-shell/handoff?token=fresh-token');
    openAuthSessionMock.mockReset();
    openAuthSessionMock.mockResolvedValue(undefined);
    openBrowserMock.mockReset();
    openBrowserMock.mockResolvedValue(undefined);
    platformMock.OS = 'ios';
    setGitHubInstallReturnOutcome(null);
  });

  it('empty state: renders the agent list without an outcome alert', () => {
    const renderer = mountRoute();
    expect(alertMock).not.toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });

  it('happy state: shows the connected alert on mount and consumes the outcome', () => {
    setGitHubInstallReturnOutcome({ kind: 'success' });
    const renderer = mountRoute();

    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(alertMock).toHaveBeenCalledWith(
      'GitHub App installed',
      'Your repositories are now connected.',
      [{ text: 'Continue' }],
      { cancelable: true }
    );
    expect(getGitHubInstallReturnOutcome()).toBeNull();
    act(() => {
      renderer.unmount();
    });
  });

  it('retryable state: pressing Try again mints a fresh token and reopens the flow', async () => {
    setGitHubInstallReturnOutcome({ kind: 'error', code: 'installation_failed' });
    const renderer = mountRoute();

    const tryAgain = lastAlertButtons()?.find(button => button.text === 'Try again');
    expect(tryAgain?.onPress).toBeDefined();

    act(() => {
      tryAgain?.onPress?.();
    });
    await flushMicrotasks();

    expect(handoffUrlMock).toHaveBeenCalledWith({ page: 'github-app' });
    expect(openAuthSessionMock).toHaveBeenCalledWith(
      'https://web.test/app-shell/handoff?token=fresh-token'
    );
    expect(openBrowserMock).not.toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });

  it('retryable state: org-scoped outcome retries with the original organizationId', async () => {
    setGitHubInstallReturnOutcome({
      kind: 'error',
      code: 'installation_failed',
      organizationId: 'org-123',
    });
    const renderer = mountRoute();

    const tryAgain = lastAlertButtons()?.find(button => button.text === 'Try again');
    expect(tryAgain?.onPress).toBeDefined();

    act(() => {
      tryAgain?.onPress?.();
    });
    await flushMicrotasks();

    expect(handoffUrlMock).toHaveBeenCalledWith({
      page: 'github-app',
      organizationId: 'org-123',
    });
    expect(openAuthSessionMock).toHaveBeenCalledWith(
      'https://web.test/app-shell/handoff?token=fresh-token'
    );
    act(() => {
      renderer.unmount();
    });
  });

  it('retryable state: mint failure keeps a working Try again in the failure alert', async () => {
    setGitHubInstallReturnOutcome({ kind: 'error', code: 'installation_failed' });
    const renderer = mountRoute();

    handoffUrlMock.mockRejectedValueOnce(new Error('network'));
    const tryAgain = lastAlertButtons()?.find(button => button.text === 'Try again');
    act(() => {
      tryAgain?.onPress?.();
    });
    await flushMicrotasks();

    const failureButtons = lastAlertButtons();
    expect(failureButtons?.[0]?.text).toBe('Try again');
    expect(failureButtons?.[0]?.onPress).toBeDefined();

    // Pressing the failure alert retry re-mints and reopens the flow.
    act(() => {
      failureButtons?.[0]?.onPress?.();
    });
    await flushMicrotasks();
    expect(handoffUrlMock).toHaveBeenCalledTimes(2);
    expect(openAuthSessionMock).toHaveBeenCalledWith(
      'https://web.test/app-shell/handoff?token=fresh-token'
    );
    act(() => {
      renderer.unmount();
    });
  });

  it('pending state: shows the awaiting-approval alert with Done on mount', () => {
    setGitHubInstallReturnOutcome({ kind: 'pending' });
    const renderer = mountRoute();

    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(alertMock).toHaveBeenCalledWith(
      'Awaiting admin approval',
      'An organization admin must approve the installation request.',
      [{ text: 'Done' }],
      { cancelable: true }
    );
    expect(getGitHubInstallReturnOutcome()).toBeNull();
    act(() => {
      renderer.unmount();
    });
  });

  it('non-retryable state: shows the reason with Back and never offers retry', () => {
    setGitHubInstallReturnOutcome({ kind: 'error', code: 'not_installation_admin' });
    const renderer = mountRoute();

    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(alertMock).toHaveBeenCalledWith(
      'Cannot complete installation',
      'Only a GitHub admin of that account can connect it. Ask an organization admin to install Kilo.',
      [{ text: 'Back' }],
      { cancelable: true }
    );
    const backButton = lastAlertButtons()?.[0];
    expect(backButton?.text).toBe('Back');
    expect(backButton?.onPress).toBeUndefined();
    expect(getGitHubInstallReturnOutcome()).toBeNull();
    act(() => {
      renderer.unmount();
    });
  });

  it('shared refusal state: mounted alert offers Back and never retry', () => {
    setGitHubInstallReturnOutcome({ kind: 'error', code: 'shared_installation_disabled' });
    const renderer = mountRoute();

    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(alertMock).toHaveBeenCalledWith(
      'Cannot complete installation',
      'That GitHub installation is already connected to another Kilo account. Disconnect it there first.',
      [{ text: 'Back' }],
      { cancelable: true }
    );
    const backButton = lastAlertButtons()?.[0];
    expect(backButton?.text).toBe('Back');
    expect(backButton?.onPress).toBeUndefined();
    expect(getGitHubInstallReturnOutcome()).toBeNull();
    act(() => {
      renderer.unmount();
    });
  });

  it('retryable state on Android: reopening uses the browser launcher', async () => {
    setGitHubInstallReturnOutcome({ kind: 'error', code: 'installation_failed' });
    platformMock.OS = 'android';
    const renderer = mountRoute();

    const tryAgain = lastAlertButtons()?.find(button => button.text === 'Try again');

    act(() => {
      tryAgain?.onPress?.();
    });
    await flushMicrotasks();

    expect(openBrowserMock).toHaveBeenCalledWith(
      'https://web.test/app-shell/handoff?token=fresh-token'
    );
    expect(openAuthSessionMock).not.toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });
});

describe('Agents tab header', () => {
  beforeEach(() => {
    tabHeader.sessions = undefined;
    tabHeader.todos = undefined;
    tabHeader.onChange = undefined;
    routeParams.params = {};
    routeRouter.setParams.mockReset();
    routeRouter.setParams.mockImplementation((params: Record<string, string | undefined>) => {
      Object.assign(routeParams.params, params);
    });
  });

  it('gives both views the same lightweight view switch', () => {
    const renderer = mountRoute();

    expect(tabHeader.sessions).toBeDefined();
    expect((tabHeader.sessions as ReactElement<{ value: string }>).props.value).toBe('sessions');

    // A press changes the view the tab shows and nothing else: `view` stays
    // off the route's params, so no later navigation to the tab inherits it.
    act(() => {
      tabHeader.onChange?.('todos');
    });
    expect(routeRouter.setParams).not.toHaveBeenCalled();

    act(() => {
      renderer.update(createElement(AgentSessionList));
    });
    expect(tabHeader.todos).toBeDefined();
    expect((tabHeader.todos as ReactElement<{ value: string }>).props.value).toBe('todos');

    act(() => {
      tabHeader.onChange?.('sessions');
    });
    act(() => {
      renderer.update(createElement(AgentSessionList));
    });
    expect((tabHeader.sessions as ReactElement<{ value: string }>).props.value).toBe('sessions');
    expect(routeRouter.setParams).not.toHaveBeenCalled();

    act(() => {
      renderer.unmount();
    });
  });

  it('opens the To-dos list when the route names it, and clears the name', () => {
    routeParams.params = { view: 'todos' };
    const renderer = mountRoute();

    expect(tabHeader.todos).toBeDefined();
    expect((tabHeader.todos as ReactElement<{ value: string }>).props.value).toBe('todos');
    expect(tabHeader.sessions).toBeUndefined();
    // The link's name is consumed: it must not stay on the route for the next
    // navigation to inherit.
    expect(routeRouter.setParams).toHaveBeenCalledExactlyOnceWith({ view: undefined });

    act(() => {
      renderer.unmount();
    });
  });

  it('applies a second link that arrives while the tab is mounted', () => {
    routeParams.params = { view: 'todos' };
    const renderer = mountRoute();
    expect(tabHeader.todos).toBeDefined();

    act(() => {
      tabHeader.onChange?.('sessions');
    });
    act(() => {
      renderer.update(createElement(AgentSessionList));
    });
    expect(tabHeader.sessions).toBeDefined();

    // A new arrival carrying `view=todos` is a new answer, not the one the
    // first link gave.
    routeParams.params = { view: 'todos' };
    act(() => {
      renderer.update(createElement(AgentSessionList));
    });
    expect((tabHeader.todos as ReactElement<{ value: string }>).props.value).toBe('todos');

    act(() => {
      renderer.unmount();
    });
  });

  it('shows the sessions list when a navigation leaves a stale view parameter', () => {
    // The state a bare-string navigation used to inherit: the tab was left on
    // To-dos and a `view` written by the segment was still on the route. The
    // segment writes nothing now, so the arrival carries no name and the tab
    // reads its own default.
    routeParams.params = {};
    const renderer = mountRoute();

    expect(tabHeader.sessions).toBeDefined();
    expect((tabHeader.sessions as ReactElement<{ value: string }>).props.value).toBe('sessions');
    expect(routeRouter.setParams).not.toHaveBeenCalled();

    act(() => {
      renderer.unmount();
    });
  });

  it('opens the Sessions list for a view it does not know', () => {
    routeParams.params = { view: 'not-a-view' };
    const renderer = mountRoute();

    expect(tabHeader.sessions).toBeDefined();
    expect((tabHeader.sessions as ReactElement<{ value: string }>).props.value).toBe('sessions');
    expect(tabHeader.todos).toBeUndefined();

    act(() => {
      renderer.unmount();
    });
  });
});

describe('Agents ActivityKit Settings recovery', () => {
  const surface: { activity: GlanceableAgentsSnapshot | null } = { activity: null };
  const sink: GlanceableSink = {
    publish: () => undefined,
    endImmediate() {
      surface.activity = null;
    },
    startOrUpdate(snapshot) {
      surface.activity = snapshot;
    },
  };
  const snapshot = buildGlanceableSnapshot({
    sessions: [{ status: 'busy' }, { status: 'question' }],
    userId: 'u1',
    organizationId: null,
    now: 1_750_000_000_000,
  });

  beforeEach(() => {
    alertMock.mockClear();
    platformMock.OS = 'ios';
    focusedRoute.focused = true;
    activityKit.denied = false;
    activityKit.available = false;
    activityKit.settingsOpen = false;
    surface.activity = null;
    appStateListeners.clear();
    setGitHubInstallReturnOutcome(null);
    _resetGlanceablePersistForTests();
    _setLastGlanceableSnapshotForTests(snapshot);
    registerGlanceableSink(sink);
    _setScopeStoreForTests(scopeStore);
  });

  afterEach(() => {
    _setScopeStoreForTests(null);
    unregisterGlanceableSink(sink);
    storage.failIdentityReadOnce = false;
  });

  function changeAppState(state: string) {
    act(() => {
      for (const listener of appStateListeners) {
        listener(state);
      }
    });
  }

  it('recovers on direct Settings return without refocusing, and never alerts', async () => {
    activityKit.denied = true;
    const renderer = mountRoute();
    await flushMicrotasks();
    expect(surface.activity).toBeNull();
    // This screen used to alert on every cold launch, asking the user to undo a
    // choice they had just made. The state now lives on the notifications
    // screen, where they went to set it.
    expect(alertMock).not.toHaveBeenCalled();

    changeAppState('background');
    changeAppState('active');
    await flushMicrotasks();
    expect(surface.activity).toBeNull();

    changeAppState('background');
    activityKit.available = true;
    changeAppState('inactive');
    await flushMicrotasks();
    expect(surface.activity).toBeNull();
    changeAppState('active');
    await flushMicrotasks();

    expect(surface.activity).toEqual(snapshot);
    expect(alertMock).not.toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });

  it('retries the same snapshot after a failed Settings-return identity read', async () => {
    activityKit.denied = true;
    const renderer = mountRoute();
    await flushMicrotasks();
    alertMock.mockClear();

    changeAppState('background');
    activityKit.available = true;
    storage.failIdentityReadOnce = true;
    changeAppState('active');
    await flushMicrotasks();
    expect(surface.activity).toBeNull();

    changeAppState('background');
    changeAppState('active');
    await flushMicrotasks();

    expect(surface.activity).toEqual(snapshot);
    expect(alertMock.mock.calls).toHaveLength(0);
    act(() => {
      renderer.unmount();
    });
  });

  it.each(['blur', 'unmount'])('stops foreground recovery after route %s', async transition => {
    const renderer = mountRoute();
    if (transition === 'blur') {
      focusedRoute.focused = false;
      act(() => {
        renderer.update(createElement(AgentSessionList));
      });
    } else {
      act(() => {
        renderer.unmount();
      });
    }
    activityKit.denied = true;
    activityKit.available = true;
    changeAppState('active');
    await flushMicrotasks();

    expect(surface.activity).toBeNull();
    expect(appStateListeners.size).toBe(0);
    if (transition === 'blur') {
      act(() => {
        renderer.unmount();
      });
    }
  });

  it('sweeps a pending widget press on focus and on every foreground', async () => {
    widgetActionsMock.runPendingWidgetActions.mockClear();
    const renderer = mountRoute();
    await flushMicrotasks();
    expect(widgetActionsMock.runPendingWidgetActions).toHaveBeenCalledTimes(1);

    changeAppState('background');
    changeAppState('active');
    await flushMicrotasks();
    expect(widgetActionsMock.runPendingWidgetActions).toHaveBeenCalledTimes(2);
    act(() => {
      renderer.unmount();
    });
  });

  it('skips the iOS widget press sweep on Android focus and foreground', async () => {
    platformMock.OS = 'android';
    widgetActionsMock.runPendingWidgetActions.mockClear();
    const renderer = mountRoute();
    await flushMicrotasks();
    expect(widgetActionsMock.runPendingWidgetActions).not.toHaveBeenCalled();

    changeAppState('background');
    changeAppState('active');
    await flushMicrotasks();
    expect(widgetActionsMock.runPendingWidgetActions).not.toHaveBeenCalled();
    act(() => {
      renderer.unmount();
    });
  });
});
