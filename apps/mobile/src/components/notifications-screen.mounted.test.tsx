/* eslint-disable max-lines -- the four preview-row state tests share one mock harness in this file */

// Message-previews row state contract: the switch reflects the server
// `notificationPreviews` value (no optimistic flip), a change persists through
// the mutation, a retryable failure re-renders from the unchanged server value
// with an inline retry, a UNAUTHORIZED failure disables the row with no retry,
// and an unresolved preference query renders a skeleton with no control.

import { createElement, type ReactNode } from 'react';
import { onlineManager } from '@tanstack/react-query';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NotificationsScreen } from './notifications-screen';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';
import { i18n } from '@/i18n';
import ar from '@/i18n/locales/ar.json';
import en from '@/i18n/locales/en.json';
import ur from '@/i18n/locales/ur.json';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { recordMutationEpoch } from '@/lib/hooks/mutation-auth-fence';
import {
  NOTIFICATION_CATEGORY_SETTINGS,
  NOTIFICATION_DEVICE_SETTING,
  NOTIFICATION_GLANCEABLE_SETTING,
  NOTIFICATION_SETTINGS_SOURCES,
} from '@/lib/settings-search/notification-sources';

const prefsQueryFn = vi.hoisted(() => vi.fn());
const pushTokensQueryFn = vi.hoisted(() => vi.fn());
const setPreferenceMutationFn = vi.hoisted(() => vi.fn());
const registerTokenMutationFn = vi.hoisted(() => vi.fn());
const getNotificationPermissionStatus = vi.hoisted(() => vi.fn());
const getDevicePushToken = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
const registerTokenOptions = vi.hoisted(() => vi.fn());
const setPreferenceOptions = vi.hoisted(() => vi.fn());
const requestPermissionsAsync = vi.hoisted(() => vi.fn());
const registerForPushNotifications = vi.hoisted(() => vi.fn());

// The suite runs on iOS so the live-activity copy stays covered.
// Tests that need Android paint restore this afterwards.
const platform = vi.hoisted(() => ({ os: 'ios' as 'ios' | 'android' }));
const { openSettings, setLiveActivityEnabled, liveActivityEnabled, systemAllowsLiveActivities } =
  vi.hoisted(() => ({
    openSettings: vi.fn(),
    setLiveActivityEnabled: vi.fn(),
    liveActivityEnabled: vi.fn(() => true),
    systemAllowsLiveActivities: vi.fn(() => true),
  }));
const invalidateSystemSwitchCache = vi.hoisted(() => vi.fn());
const lifecycle = vi.hoisted(() => {
  let active = true;
  const listeners = new Set<() => void>();
  return {
    isActive: () => active,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setActive: (next: boolean) => {
      active = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
});

vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('react-native', () => ({
  View: 'View',
  Switch: 'Switch',
  Pressable: 'Pressable',
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: vi.fn() },
  Linking: { openSettings: openSettings },
  Platform: {
    get OS() {
      return platform.os;
    },
  },
  useColorScheme: () => 'light',
}));
// The Live Activity row: the preference is SecureStore-backed and the system
// switch is a native read, so both are stubbed the way every other native
// dependency on this screen is.
vi.mock('@/lib/hooks/use-live-activity-preference', () => ({
  useLiveActivityPreference: () => ({
    liveActivityEnabled: liveActivityEnabled(),
    hasLoaded: true,
    setLiveActivityEnabled,
  }),
}));
vi.mock('@/glanceable-ios/system-switch', () => ({
  invalidateLiveActivitiesSystemSwitchCache: invalidateSystemSwitchCache,
  liveActivitiesAllowedBySystem: () => systemAllowsLiveActivities(),
}));
vi.mock('expo-notifications', () => ({
  PermissionStatus: { GRANTED: 'granted', DENIED: 'denied', UNDETERMINED: 'undetermined' },
  requestPermissionsAsync,
}));
vi.mock('expo-application', () => ({ nativeApplicationVersion: '1.0.4' }));
vi.mock('sonner-native', () => ({ toast: { error: toastError, success: vi.fn() } }));
// RowFrame's trailing renderer calls the selection haptic; the real module loads
// expo-haptics' runtime, which reads `__DEV__`.
vi.mock('@/lib/haptics', () => ({ selectionHaptic: vi.fn() }));
vi.mock('@/components/ui/icons', () => ({
  Bell: 'Bell',
  BellOff: 'BellOff',
  Bot: 'Bot',
  Check: 'Check',
  CircleCheck: 'CircleCheck',
  KeyRound: 'KeyRound',
  ListTodo: 'ListTodo',
  MessageSquare: 'MessageSquare',
  RefreshCw: 'RefreshCw',
  ShieldAlert: 'ShieldAlert',
  Smartphone: 'Smartphone',
  Sparkles: 'Sparkles',
  Wallet: 'Wallet',
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: () => null }));
// The layout primitives the screen composes. Each mock renders the content the
// assertions drive: the row text, the control a row carries in its trailing
// slot, and a skeleton bar for the loading geometry.
vi.mock('@/components/ui/section', () => ({
  // The real `Section` draws its label through `SectionHeader`; the mock keeps
  // the label in the tree so the assertions can read the section names.
  Section: ({ label, children }: { label?: string; children?: ReactNode }): ReactNode =>
    createElement(
      'View',
      null,
      label === undefined ? null : createElement('Text', null, label),
      children
    ),
}));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: ({ children }: { children?: ReactNode }): ReactNode => children,
}));
vi.mock('@/components/ui/card', () => ({ Card: 'View' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Pressable' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: () => createElement('Skeleton') }));
vi.mock('@/components/ui/configure-row', () => ({
  ConfigureRow: (props: {
    title: string;
    subtitle?: string;
    subtitlePlaceholder?: ReactNode;
    trailing?: ReactNode;
  }) =>
    createElement(
      'View',
      null,
      createElement('Text', null, props.title),
      props.subtitle === undefined
        ? (props.subtitlePlaceholder ?? null)
        : createElement('Text', null, props.subtitle),
      props.trailing ?? null
    ),
}));
vi.mock('@/components/ui/preference-row', () => ({
  PreferenceRow: (props: {
    title: string;
    subtitle: string;
    value: boolean;
    disabled: boolean;
    accessibilityLabel?: string;
    onValueChange: (value: boolean) => void;
  }) =>
    createElement(
      'View',
      null,
      createElement('Text', null, props.title),
      createElement('Text', null, props.subtitle),
      createElement('Switch', {
        value: props.value,
        disabled: props.disabled,
        accessibilityLabel: props.accessibilityLabel ?? props.title,
        onValueChange: props.onValueChange,
      })
    ),
}));

// The briefing toggle reads the briefing preferences through the briefing API
// and the native SQLCipher dismissal journal; the notification categories this
// suite asserts are independent of it.
vi.mock('@/components/agent-briefing/briefing-notification-toggle', () => ({
  BriefingNotificationCategoryRow: () => null,
}));
// The settings-search wrappers read the route's target from the scroll context.
// The mock keeps each target addressable so the suite can assert which controls
// the index can reach, and renders the rows exactly as the real one does.
vi.mock('@/components/settings-search/settings-target', () => ({
  SettingsSearchScrollView: ({
    settingsTarget,
    children,
  }: {
    settingsTarget?: string;
    children?: ReactNode;
  }): ReactNode => createElement('SettingsSearchScrollView', { settingsTarget }, children),
  SettingsTarget: ({ item, children }: { item: { id: string }; children?: ReactNode }): ReactNode =>
    createElement('SettingsTarget', { item }, children),
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ hasSession: true, token: 'auth-token' }),
}));
vi.mock('@/lib/hooks/use-app-lifecycle', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useAppLifecycle: () => ({
      isActive: useSyncExternalStore(lifecycle.subscribe, lifecycle.isActive),
    }),
  };
});
vi.mock('@/lib/hooks/use-language-preference', () => ({ getResolvedLanguage: () => 'en' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    foreground: '#000',
    secondaryForeground: '#000',
    mutedForeground: '#666',
    destructive: '#B0483A',
    primaryForeground: '#fff',
    primary: '#4F5A10',
    primaryDisabled: '#6F6A61',
    mutedSoft: '#A9A39A',
  }),
}));
vi.mock('@/lib/notifications', () => ({
  DEVICE_PUSH_TOKEN_QUERY_KEY: ['devicePushToken'] as const,
  getNotificationPermissionStatus,
  getDevicePushToken,
  getPlatform: () => 'android',
  registerForPushNotifications,
}));
vi.mock('@/lib/auth/logout-reconciliation', () => ({
  awaitLogoutReconciliationSettled: () => Promise.resolve(),
  hasPendingPushUnregister: () => Promise.resolve(false),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    user: {
      getMyPushTokens: {
        queryOptions: () => ({ queryKey: ['getMyPushTokens'], queryFn: pushTokensQueryFn }),
      },
      getNotificationPreferences: {
        queryOptions: () => ({ queryKey: ['getNotificationPreferences'], queryFn: prefsQueryFn }),
      },
      registerPushToken: {
        mutationOptions: (opts: object) => {
          registerTokenOptions(opts);
          return {
            ...opts,
            mutationFn: registerTokenMutationFn,
            mutationKey: ['registerPushToken'],
          };
        },
      },
      setNotificationPreferences: {
        mutationOptions: (opts: object) => {
          setPreferenceOptions(opts);
          return {
            ...opts,
            mutationFn: setPreferenceMutationFn,
            mutationKey: ['setNotificationPreferences'],
          };
        },
      },
    },
  }),
}));
vi.mock('@/lib/utils', () => ({ cn: (...args: unknown[]) => args.filter(Boolean).join(' ') }));

beforeEach(() => {
  lifecycle.setActive(true);
});

type R = ReactTestRenderer;
type I = ReactTestInstance;

function fullCapabilities(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agentAttention: { available: true, unavailableReasonCode: null },
    agentUpdates: { available: true, unavailableReasonCode: null },
    sessionStatus: { available: true, unavailableReasonCode: null },
    balanceAlerts: { available: true, unavailableReasonCode: null },
    spendAlerts: { available: true, unavailableReasonCode: null },
    securityFindings: { available: true, unavailableReasonCode: null },
    ...overrides,
  };
}

function fullPrefs(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agentAttention: true,
    agentUpdates: true,
    sessionStatus: true,
    balanceAlerts: true,
    spendAlerts: true,
    securityFindings: true,
    agentPushEnabled: true,
    notificationPreviews: 'generic',
    capabilities: fullCapabilities(),
    ...overrides,
  };
}

function prefPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const payload = fullPrefs(overrides);
  delete payload.capabilities;
  return payload;
}

async function renderScreen() {
  const result = await renderWithProviders(createElement(NotificationsScreen));
  return result;
}

function switchesByLabel(root: I, label: string): I[] {
  return root.findAll(
    n =>
      typeof n.type === 'string' &&
      (n.type as string) === 'Switch' &&
      n.props.accessibilityLabel === label
  );
}

function previewRetry(root: I): I[] {
  return root.findAll(
    n =>
      typeof n.type === 'string' &&
      (n.type as string) === 'Pressable' &&
      n.props.accessibilityLabel === 'Retry saving notification previews'
  );
}

function activityIndicators(root: I): I[] {
  return root.findAll(
    n => typeof n.type === 'string' && (n.type as string) === 'ActivityIndicator'
  );
}

function skeletonCount(root: I): number {
  return root.findAll(n => typeof n.type === 'string' && (n.type as string) === 'Skeleton').length;
}

function switchOnValueChange(root: I, label: string): ((value: boolean) => void) | undefined {
  const sw = switchesByLabel(root, label)[0];
  return sw ? (sw.props as { onValueChange?: (value: boolean) => void }).onValueChange : undefined;
}

// The wrapper's paint props, as the native control receives them.
type SwitchPaint = {
  disabled?: boolean;
  trackColor?: { false?: string; true?: string };
  thumbColor?: string;
  value?: boolean;
};

function switchPaint(root: I, label: string): SwitchPaint | undefined {
  const sw = switchesByLabel(root, label)[0];
  if (!sw) {
    return undefined;
  }
  // The test renderer types host props as `unknown`; `SwitchPaint` names the
  // wrapper's native-control props this suite reads.
  const paint = sw.props as SwitchPaint;
  return paint;
}

function textWithChildren(root: I, content: string): I[] {
  return root.findAll(
    n => typeof n.type === 'string' && (n.type as string) === 'Text' && n.props.children === content
  );
}

// The switch renders as soon as the preference query resolves, but it stays
// disabled until the master gate settles (the device-token query is gated on
// the permission query, so it settles one cascade later). Wait for the switch
// to be enabled before driving a change, otherwise the disabled switch
// swallows the onValueChange.
async function waitForEnabledSwitch(renderer: R, label: string): Promise<void> {
  await waitFor(() => {
    const sw = switchesByLabel(renderer.root, label);
    return sw.length === 1 && sw[0]?.props.disabled === false;
  }, 200);
}

describe('NotificationsScreen message-previews row', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getNotificationPermissionStatus.mockResolvedValue('granted');
    getDevicePushToken.mockResolvedValue('device-token');
    pushTokensQueryFn.mockResolvedValue([{ token: 'device-token', platform: 'android' }]);
    setPreferenceMutationFn.mockResolvedValue({});
    registerTokenMutationFn.mockResolvedValue({ success: true });
  });

  it('happy: reflects the server value and persists a change', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs({ notificationPreviews: 'generic' }));
    setPreferenceMutationFn.mockResolvedValue(prefPayload({ notificationPreviews: 'full' }));
    const { renderer, queryClient } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Show full previews');

    expect(switchesByLabel(renderer.root, 'Show full previews')[0]?.props.value).toBe(false);

    // A change to "full" persists through the mutation and the returned value
    // merges into the cached row without refetching the preference query.
    act(() => {
      switchOnValueChange(renderer.root, 'Show full previews')?.(true);
    });
    await waitFor(() => setPreferenceMutationFn.mock.calls.length === 1);
    expect(setPreferenceMutationFn.mock.calls[0]?.[0]).toEqual({ notificationPreviews: 'full' });
    await waitFor(
      () => switchesByLabel(renderer.root, 'Show full previews')[0]?.props.value === true
    );
    expect(prefsQueryFn).toHaveBeenCalledTimes(1);
    expect(
      queryClient.getQueryData<Record<string, unknown>>(['getNotificationPreferences'])
        ?.capabilities
    ).toEqual(fullCapabilities());
    expect(toastError).not.toHaveBeenCalled();
  });

  it('retryable unhappy: mutation failure re-renders the server value and shows inline retry', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs({ notificationPreviews: 'generic' }));
    setPreferenceMutationFn.mockRejectedValue({
      data: { code: 'INTERNAL_SERVER_ERROR' },
      message: 'boom',
    });
    const { renderer } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Show full previews');

    act(() => {
      switchOnValueChange(renderer.root, 'Show full previews')?.(true);
    });
    // pending
    expect(activityIndicators(renderer.root).length).toBe(1);
    // settled
    await waitFor(() => activityIndicators(renderer.root).length === 0);

    // The switch re-renders from the unchanged server value (still generic).
    expect(switchesByLabel(renderer.root, 'Show full previews')[0]?.props.value).toBe(false);
    expect(previewRetry(renderer.root).length).toBe(1);
    expect(toastError).toHaveBeenCalledWith('boom');
  });

  it('non-retryable unhappy: UNAUTHORIZED disables the row with no retry affordance', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs({ notificationPreviews: 'generic' }));
    setPreferenceMutationFn.mockRejectedValue({
      data: { code: 'UNAUTHORIZED' },
      message: 'Unauthorized',
    });
    const { renderer } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Show full previews');

    act(() => {
      switchOnValueChange(renderer.root, 'Show full previews')?.(true);
    });
    // pending
    expect(activityIndicators(renderer.root).length).toBe(1);
    // settled
    await waitFor(() => activityIndicators(renderer.root).length === 0);

    expect(switchesByLabel(renderer.root, 'Show full previews')[0]?.props.disabled).toBe(true);
    expect(previewRetry(renderer.root).length).toBe(0);
    expect(toastError).toHaveBeenCalledWith('Unauthorized');
  });

  it('empty: an unresolved preference query renders a skeleton and no control', async () => {
    // never resolves
    prefsQueryFn.mockReturnValue(new Promise(() => undefined));
    const { renderer } = await renderScreen();

    expect(switchesByLabel(renderer.root, 'Show full previews').length).toBe(0);
    expect(skeletonCount(renderer.root)).toBeGreaterThan(0);
  });
});

describe('NotificationsScreen category rows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getNotificationPermissionStatus.mockResolvedValue('granted');
    getDevicePushToken.mockResolvedValue('device-token');
    pushTokensQueryFn.mockResolvedValue([{ token: 'device-token', platform: 'android' }]);
    setPreferenceMutationFn.mockResolvedValue({});
    registerTokenMutationFn.mockResolvedValue({ success: true });
  });

  it('keeps agent preferences editable and omits retired categories', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs());
    const { renderer } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');
    expect(switchesByLabel(renderer.root, 'Chat messages')).toHaveLength(0);
    act(() => {
      switchOnValueChange(renderer.root, 'Agent updates')?.(false);
    });
    await waitFor(() => setPreferenceMutationFn.mock.calls.length === 1);
    expect(setPreferenceMutationFn.mock.calls[0]?.[0]).toEqual({ agentUpdates: false });
  });

  it('shows retry after preference loading fails', async () => {
    prefsQueryFn.mockRejectedValue(new Error('prefs boom'));
    const { renderer } = await renderScreen();

    await waitFor(
      () =>
        renderer.root.findAll(
          n =>
            typeof n.type === 'string' &&
            (n.type as string) === 'Pressable' &&
            n.props.accessibilityLabel === 'Retry loading notification categories'
        ).length === 1
    );
  });

  it('shows skeletons while preferences load', async () => {
    prefsQueryFn.mockReturnValue(new Promise(() => undefined));
    const { renderer } = await renderScreen();

    expect(skeletonCount(renderer.root)).toBeGreaterThan(0);
  });
});

describe('NotificationsScreen mutation serialization (scope.id + generation guard)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getNotificationPermissionStatus.mockResolvedValue('granted');
    getDevicePushToken.mockResolvedValue('device-token');
    pushTokensQueryFn.mockResolvedValue([{ token: 'device-token', platform: 'android' }]);
    setPreferenceMutationFn.mockResolvedValue({});
    registerTokenMutationFn.mockResolvedValue({ success: true });
  });

  it('scopes both mutations to their fixed cache entries', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs());
    const { renderer } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');

    expect(registerTokenOptions).toHaveBeenCalledWith(
      expect.objectContaining({ scope: { id: 'push-tokens' } })
    );
    expect(setPreferenceOptions).toHaveBeenCalledWith(
      expect.objectContaining({ scope: { id: 'notification-preferences' } })
    );
  });

  it('a failing older category mutation reconciles only its own category', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs({ agentUpdates: true, agentAttention: true }));
    const { renderer, queryClient } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');

    const opts = setPreferenceOptions.mock.calls[0]?.[0] as
      | {
          onMutate?: (vars: Record<string, unknown>) => Promise<unknown>;
          onError?: (error: Error, vars: Record<string, unknown>, context: unknown) => void;
        }
      | undefined;
    if (!opts?.onMutate || !opts.onError) {
      throw new Error('setNotificationPreferences options not captured');
    }

    const older = await opts.onMutate({ agentUpdates: false });
    const newer = await opts.onMutate({ agentAttention: false });

    // The older failure reverts only its own category; the newer optimistic
    // write to the other category stays in place.
    opts.onError(new Error('boom'), { agentUpdates: false }, older);
    const afterOlder = queryClient.getQueryData<Record<string, unknown>>([
      'getNotificationPreferences',
    ]);
    expect(afterOlder?.agentUpdates).toBe(true);
    expect(afterOlder?.agentAttention).toBe(false);

    // The newer failure reverts its own category without re-applying the
    // older failed flip.
    opts.onError(new Error('boom'), { agentAttention: false }, newer);
    const afterNewer = queryClient.getQueryData<Record<string, unknown>>([
      'getNotificationPreferences',
    ]);
    expect(afterNewer?.agentUpdates).toBe(true);
    expect(afterNewer?.agentAttention).toBe(true);
    expect(toastError).toHaveBeenCalledTimes(2);
  });

  it('a failing category mutation does not roll back into the next account cache', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs({ agentUpdates: true }));
    const { renderer, queryClient } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');

    const opts = setPreferenceOptions.mock.calls[0]?.[0] as
      | {
          onMutate?: (vars: Record<string, unknown>) => Promise<unknown>;
          onError?: (error: Error, vars: Record<string, unknown>, context: unknown) => void;
        }
      | undefined;
    if (!opts?.onMutate || !opts.onError) {
      throw new Error('setNotificationPreferences options not captured');
    }

    const context = await opts.onMutate({ agentUpdates: false });
    bumpAuthEpoch();
    const nextAccount = fullPrefs({ agentUpdates: false, agentAttention: false });
    queryClient.setQueryData(['getNotificationPreferences'], nextAccount);

    opts.onError(new Error('boom'), { agentUpdates: false }, context);
    expect(queryClient.getQueryData(['getNotificationPreferences'])).toEqual(nextAccount);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('does not dispatch a queued category toggle after an account switch', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs({ agentUpdates: true, agentAttention: true }));
    let resolveFirst: (value: unknown) => void = () => {
      throw new Error('first mutation was not resolved');
    };
    setPreferenceMutationFn.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveFirst = resolve;
        })
    );
    const { renderer, queryClient } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');

    act(() => {
      switchOnValueChange(renderer.root, 'Agent updates')?.(false);
    });
    await waitFor(() => setPreferenceMutationFn.mock.calls.length === 1);

    act(() => {
      switchOnValueChange(renderer.root, 'Agent needs you')?.(false);
    });

    bumpAuthEpoch();
    const nextAccount = fullPrefs({
      agentUpdates: true,
      agentAttention: true,
      sessionStatus: false,
    });
    queryClient.setQueryData(['getNotificationPreferences'], nextAccount);

    await act(async () => {
      resolveFirst(prefPayload({ agentUpdates: false }));
      await new Promise<void>(resolve => {
        setTimeout(resolve, 10);
      });
    });

    expect(setPreferenceMutationFn).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(['getNotificationPreferences'])).toEqual(nextAccount);
    expect(toastError).not.toHaveBeenCalled();
    expect(switchesByLabel(renderer.root, 'Agent updates')[0]?.props.disabled).toBe(false);
    expect(switchesByLabel(renderer.root, 'Agent needs you')[0]?.props.disabled).toBe(false);
  });

  it('does not dispatch a queued preview change after an account switch', async () => {
    prefsQueryFn.mockResolvedValue(
      fullPrefs({ agentUpdates: true, notificationPreviews: 'generic' })
    );
    let resolveFirst: (value: unknown) => void = () => {
      throw new Error('first mutation was not resolved');
    };
    setPreferenceMutationFn.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveFirst = resolve;
        })
    );
    const { renderer, queryClient } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');

    act(() => {
      switchOnValueChange(renderer.root, 'Agent updates')?.(false);
    });
    await waitFor(() => setPreferenceMutationFn.mock.calls.length === 1);

    act(() => {
      switchOnValueChange(renderer.root, 'Show full previews')?.(true);
    });

    bumpAuthEpoch();
    const nextAccount = fullPrefs({
      agentUpdates: true,
      notificationPreviews: 'generic',
      balanceAlerts: false,
    });
    queryClient.setQueryData(['getNotificationPreferences'], nextAccount);

    await act(async () => {
      resolveFirst(prefPayload({ agentUpdates: false }));
      await new Promise<void>(resolve => {
        setTimeout(resolve, 10);
      });
    });

    expect(setPreferenceMutationFn).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(['getNotificationPreferences'])).toEqual(nextAccount);
    expect(toastError).not.toHaveBeenCalled();
    expect(activityIndicators(renderer.root).length).toBe(0);
    expect(switchesByLabel(renderer.root, 'Show full previews')[0]?.props.disabled).toBe(false);
  });

  it('a stale category success does not overwrite a newer optimistic toggle', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs({ agentUpdates: true, agentAttention: true }));
    const { renderer, queryClient } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');

    const opts = setPreferenceOptions.mock.calls[0]?.[0] as
      | {
          onMutate?: (vars: Record<string, unknown>) => Promise<unknown>;
          onSuccess?: (
            data: Record<string, unknown>,
            vars: Record<string, unknown>,
            context: unknown
          ) => void;
        }
      | undefined;
    if (!opts?.onMutate || !opts.onSuccess) {
      throw new Error('setNotificationPreferences options not captured');
    }

    const older = await opts.onMutate({ agentUpdates: false });
    await opts.onMutate({ agentAttention: false });

    opts.onSuccess(
      prefPayload({ agentUpdates: false, agentAttention: true }),
      recordMutationEpoch({ agentUpdates: false }),
      older
    );
    const cached = queryClient.getQueryData<Record<string, unknown>>([
      'getNotificationPreferences',
    ]);
    expect(cached?.agentAttention).toBe(false);
  });

  it('a preview success keeps a concurrent optimistic category flip', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs({ notificationPreviews: 'generic' }));
    const { renderer, queryClient } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');

    const opts = setPreferenceOptions.mock.calls[0]?.[0] as
      | {
          onMutate?: (vars: Record<string, unknown>) => Promise<unknown>;
          onSuccess?: (
            data: Record<string, unknown>,
            vars: Record<string, unknown>,
            context: unknown
          ) => void;
        }
      | undefined;
    if (!opts?.onMutate || !opts.onSuccess) {
      throw new Error('setNotificationPreferences options not captured');
    }

    await opts.onMutate({ agentUpdates: false });
    opts.onSuccess(
      prefPayload({ agentUpdates: true, notificationPreviews: 'full' }),
      recordMutationEpoch({ notificationPreviews: 'full' }),
      undefined
    );
    const cached = queryClient.getQueryData<Record<string, unknown>>([
      'getNotificationPreferences',
    ]);
    expect(cached?.agentUpdates).toBe(false);
    expect(cached?.notificationPreviews).toBe('full');
  });

  it('a failing category mutation keeps a concurrent successful preview change', async () => {
    prefsQueryFn.mockResolvedValue(
      fullPrefs({ agentUpdates: true, notificationPreviews: 'generic' })
    );
    const { renderer, queryClient } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');

    const opts = setPreferenceOptions.mock.calls[0]?.[0] as
      | {
          onMutate?: (vars: Record<string, unknown>) => Promise<unknown>;
          onSuccess?: (
            data: Record<string, unknown>,
            vars: Record<string, unknown>,
            context: unknown
          ) => void;
          onError?: (error: Error, vars: Record<string, unknown>, context: unknown) => void;
        }
      | undefined;
    if (!opts?.onMutate || !opts.onSuccess || !opts.onError) {
      throw new Error('setNotificationPreferences options not captured');
    }

    const categoryContext = await opts.onMutate({ agentUpdates: false });
    opts.onSuccess(
      prefPayload({ agentUpdates: false, notificationPreviews: 'full' }),
      recordMutationEpoch({ notificationPreviews: 'full' }),
      undefined
    );
    opts.onError(new Error('boom'), { agentUpdates: false }, categoryContext);

    const cached = queryClient.getQueryData<Record<string, unknown>>([
      'getNotificationPreferences',
    ]);
    expect(cached?.agentUpdates).toBe(true);
    expect(cached?.notificationPreviews).toBe('full');
  });

  it('falls back to invalidating preferences when the cached entry is missing', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs());
    const { renderer, queryClient } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');

    const opts = setPreferenceOptions.mock.calls[0]?.[0] as
      | { onSuccess?: (data: Record<string, unknown>, vars: Record<string, unknown>) => void }
      | undefined;
    if (!opts?.onSuccess) {
      throw new Error('setNotificationPreferences options not captured');
    }

    queryClient.removeQueries({ queryKey: ['getNotificationPreferences'] });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    opts.onSuccess(
      prefPayload({ agentUpdates: false }),
      recordMutationEpoch({ agentUpdates: false })
    );
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['getNotificationPreferences'] });
    expect(queryClient.getQueryData(['getNotificationPreferences'])).toBeUndefined();
    invalidateSpy.mockRestore();
  });

  it('does not refetch preferences after category, preview, or push-token mutations', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs({ notificationPreviews: 'generic' }));
    setPreferenceMutationFn
      .mockResolvedValueOnce(prefPayload({ agentUpdates: false, agentPushEnabled: false }))
      .mockResolvedValueOnce(prefPayload({ notificationPreviews: 'full' }));
    const { renderer, queryClient } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');
    expect(prefsQueryFn).toHaveBeenCalledTimes(1);

    act(() => {
      switchOnValueChange(renderer.root, 'Agent updates')?.(false);
    });
    await waitFor(() => switchesByLabel(renderer.root, 'Agent updates')[0]?.props.value === false);
    expect(prefsQueryFn).toHaveBeenCalledTimes(1);

    act(() => {
      switchOnValueChange(renderer.root, 'Show full previews')?.(true);
    });
    await waitFor(
      () => switchesByLabel(renderer.root, 'Show full previews')[0]?.props.value === true
    );
    expect(prefsQueryFn).toHaveBeenCalledTimes(1);
    expect(
      queryClient.getQueryData<Record<string, unknown>>(['getNotificationPreferences'])
        ?.capabilities
    ).toEqual(fullCapabilities());

    const registerOpts = registerTokenOptions.mock.calls[0]?.[0] as
      | { onSettled?: () => void }
      | undefined;
    if (!registerOpts?.onSettled) {
      throw new Error('registerPushToken options not captured');
    }
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    await act(async () => {
      registerOpts.onSettled?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => pushTokensQueryFn.mock.calls.length > 1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['getMyPushTokens'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['devicePushToken'] });
    invalidateSpy.mockRestore();
    expect(prefsQueryFn).toHaveBeenCalledTimes(1);
  });
});

describe('NotificationsScreen spend alerts row', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getNotificationPermissionStatus.mockResolvedValue('granted');
    getDevicePushToken.mockResolvedValue('device-token');
    pushTokensQueryFn.mockResolvedValue([{ token: 'device-token', platform: 'android' }]);
    setPreferenceMutationFn.mockResolvedValue({});
    registerTokenMutationFn.mockResolvedValue({ success: true });
  });

  it('happy: renders the row with its capability and flipping it sends exactly spendAlerts', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs());
    const { renderer } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Spend alerts category');

    // The row renders beside balance alerts, enabled because the server
    // reported the spend capability available.
    expect(textWithChildren(renderer.root, 'Spend alerts').length).toBe(1);
    expect(switchesByLabel(renderer.root, 'Spend alerts category')[0]?.props.value).toBe(true);
    expect(switchesByLabel(renderer.root, 'Spend alerts category')[0]?.props.disabled).toBe(false);

    // Exactly one category key per call: the payload is what the spend view's
    // own column write must agree with.
    prefsQueryFn.mockResolvedValue(fullPrefs({ spendAlerts: false }));
    act(() => {
      switchOnValueChange(renderer.root, 'Spend alerts category')?.(false);
    });
    await waitFor(() => setPreferenceMutationFn.mock.calls.length === 1);
    expect(setPreferenceMutationFn.mock.calls[0]?.[0]).toEqual({ spendAlerts: false });
    await waitFor(
      () => switchesByLabel(renderer.root, 'Spend alerts category')[0]?.props.value === false
    );
    expect(toastError).not.toHaveBeenCalled();
  });

  it('non-retryable unhappy: an unavailable spend capability disables the row and shows the catalog subtitle', async () => {
    // The spend row has no gated reason of its own (every signed-in account has
    // a personal scope), but the screen must never render the server's English
    // prose if one arrives: it falls back to the category subtitle.
    prefsQueryFn.mockResolvedValue(
      fullPrefs({
        capabilities: fullCapabilities({
          spendAlerts: {
            available: false,
            unavailableReason: 'Spend alerts are unavailable.',
          },
        }),
      })
    );
    const { renderer } = await renderScreen();

    // Waiting on an available sibling proves the master gate settled, so the
    // spend row's disabled state below is the server capability, not the gate.
    await waitForEnabledSwitch(renderer, 'Agent updates');

    expect(switchesByLabel(renderer.root, 'Spend alerts category')[0]?.props.disabled).toBe(true);
    expect(
      textWithChildren(renderer.root, en.notifications.category.spendAlertsSubtitle).length
    ).toBe(1);
    expect(textWithChildren(renderer.root, 'Spend alerts are unavailable.').length).toBe(0);
  });

  it('retryable unhappy: a spend toggle failure rolls back the optimistic flip', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs());
    setPreferenceMutationFn.mockRejectedValue({
      data: { code: 'INTERNAL_SERVER_ERROR' },
      message: 'boom',
    });
    const { renderer } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Spend alerts category');

    act(() => {
      switchOnValueChange(renderer.root, 'Spend alerts category')?.(false);
    });
    await waitFor(() => setPreferenceMutationFn.mock.calls.length === 1);
    await waitFor(() => activityIndicators(renderer.root).length === 0);

    // The switch returns to the unchanged server value and the error surfaces.
    expect(switchesByLabel(renderer.root, 'Spend alerts category')[0]?.props.value).toBe(true);
    expect(toastError).toHaveBeenCalledWith('boom');
  });
});

describe('NotificationsScreen category availability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getNotificationPermissionStatus.mockResolvedValue('granted');
    getDevicePushToken.mockResolvedValue('device-token');
    pushTokensQueryFn.mockResolvedValue([{ token: 'device-token', platform: 'android' }]);
    setPreferenceMutationFn.mockResolvedValue({});
    registerTokenMutationFn.mockResolvedValue({ success: true });
  });

  afterEach(async () => {
    platform.os = 'ios';
    await i18n.changeLanguage('en');
  });

  it('happy: an available category toggle flips and persists', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs());
    const { renderer } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');

    expect(switchesByLabel(renderer.root, 'Agent updates')[0]?.props.value).toBe(true);

    prefsQueryFn.mockResolvedValue(fullPrefs({ agentUpdates: false }));
    act(() => {
      switchOnValueChange(renderer.root, 'Agent updates')?.(false);
    });
    await waitFor(() => setPreferenceMutationFn.mock.calls.length === 1);
    expect(setPreferenceMutationFn.mock.calls[0]?.[0]).toEqual({ agentUpdates: false });
    await waitFor(() => switchesByLabel(renderer.root, 'Agent updates')[0]?.props.value === false);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('non-retryable unhappy: an unavailable category disables the switch and shows the catalog reason', async () => {
    // The server names the reason with a machine-readable code. A response that
    // still carries the old English `unavailableReason` prose must never render
    // it: the row shows catalog copy instead.
    prefsQueryFn.mockResolvedValue(
      fullPrefs({
        capabilities: fullCapabilities({
          balanceAlerts: {
            available: false,
            unavailableReasonCode: 'organizationRequired',
            unavailableReason: 'SERVER PROSE SENTINEL',
          },
        }),
      })
    );
    const { renderer } = await renderScreen();

    // Wait for an available sibling row to be enabled first: the master gate
    // disables every row until the permission/device-token/push-token queries
    // settle, so the unavailable row is disabled from the first render. Waiting
    // on the sibling proves the gate settled and capabilities loaded.
    await waitForEnabledSwitch(renderer, 'Agent updates');

    expect(switchesByLabel(renderer.root, 'Balance alerts')[0]?.props.disabled).toBe(true);
    expect(
      textWithChildren(renderer.root, en.notifications.category.balanceAlertsUnavailable).length
    ).toBe(1);
    expect(textWithChildren(renderer.root, 'SERVER PROSE SENTINEL').length).toBe(0);
  });

  it('disables the unavailable row and keeps its available sibling enabled', async () => {
    // The switch's own paint is `PreferenceRow`'s (its suite asserts the muted
    // pair); this screen owns which rows the capability disables.
    platform.os = 'android';
    prefsQueryFn.mockResolvedValue(
      fullPrefs({
        capabilities: fullCapabilities({
          balanceAlerts: { available: false, unavailableReasonCode: 'organizationRequired' },
        }),
      })
    );
    const { renderer } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');

    const unavailable = switchPaint(renderer.root, 'Balance alerts');
    expect(unavailable?.disabled).toBe(true);
    expect(unavailable?.value).toBe(true);

    const available = switchPaint(renderer.root, 'Agent updates');
    expect(available?.disabled).toBe(false);
  });

  it('non-retryable unhappy: an unavailable category keeps its translated description, never the response sentence', async () => {
    // The defect: the row rendered the response's `unavailableReason`, an
    // English sentence, inside a localized screen. The description must come
    // from the catalog, so a stale response string must never reach the screen.
    // A server that predates the reason code sends no code at all.
    const staleServerReason = 'stale server prose';
    prefsQueryFn.mockResolvedValue(
      fullPrefs({
        capabilities: fullCapabilities({
          balanceAlerts: { available: false, unavailableReason: staleServerReason },
        }),
      })
    );
    const { renderer } = await renderScreen();

    // Wait for an available sibling row to be enabled first: the master gate
    // disables every row until the permission/device-token/push-token queries
    // settle, so the unavailable row is disabled from the first render. Waiting
    // on the sibling proves the gate settled and capabilities loaded.
    await waitForEnabledSwitch(renderer, 'Agent updates');

    expect(switchesByLabel(renderer.root, 'Balance alerts')[0]?.props.disabled).toBe(true);
    expect(
      textWithChildren(renderer.root, en.notifications.category.balanceAlertsUnavailable).length
    ).toBe(1);
    expect(textWithChildren(renderer.root, staleServerReason).length).toBe(0);
  });

  it('repro: an unavailable Security findings row reads in the app language, never the server prose', async () => {
    // The finding: the Arabic list showed the server's English sentence
    // 'Enable Kilo Security Agent on a scope to get security findings.' The
    // row must ignore that prose and render the catalog copy instead.
    //
    // The server reason is a sentinel because in English the catalog value IS
    // that exact sentence (asserted below), so only a distinct string can
    // prove the response's prose is never the rendered source.
    prefsQueryFn.mockResolvedValue(
      fullPrefs({
        capabilities: fullCapabilities({
          securityFindings: { available: false, unavailableReason: 'SERVER PROSE SENTINEL' },
        }),
      })
    );
    const { renderer } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');

    // The catalog owns the finding's sentence.
    expect(i18n.t('notifications.category.securityFindingsUnavailable')).toBe(
      'Enable Kilo Security Agent on a scope to get security findings.'
    );
    // The reported defect: the row rendered the server's prose.
    expect(textWithChildren(renderer.root, 'SERVER PROSE SENTINEL').length).toBe(0);
    expect(
      textWithChildren(renderer.root, i18n.t('notifications.category.securityFindingsUnavailable'))
        .length
    ).toBe(1);
    expect(switchesByLabel(renderer.root, 'Security findings')[0]?.props.disabled).toBe(true);

    // The finding's screen: the Arabic list carries the catalog copy, resolved
    // in the active language (s2 supplies the Arabic value; until then it
    // falls back to English, so the assertion holds either way).
    await act(async () => {
      await i18n.changeLanguage('ar');
    });
    expect(
      textWithChildren(renderer.root, i18n.t('notifications.category.securityFindingsUnavailable'))
        .length
    ).toBe(1);
    expect(textWithChildren(renderer.root, 'SERVER PROSE SENTINEL').length).toBe(0);
  });

  it('non-retryable unhappy: an unknown reason code falls back to the category subtitle', async () => {
    prefsQueryFn.mockResolvedValue(
      fullPrefs({
        capabilities: fullCapabilities({
          securityFindings: { available: false, unavailableReasonCode: 'madeUpCode' },
        }),
      })
    );
    const { renderer } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');

    expect(switchesByLabel(renderer.root, 'Security findings')[0]?.props.disabled).toBe(true);
    expect(
      textWithChildren(renderer.root, en.notifications.category.securityFindingsSubtitle).length
    ).toBe(1);
    expect(textWithChildren(renderer.root, 'madeUpCode').length).toBe(0);
  });

  // A code naming an inherited Object.prototype member is still a code the
  // catalog does not know: it must fall back to the subtitle, not render the
  // prototype member. `in` matched these; an own-property guard must not.
  it.each(['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__'])(
    'non-retryable unhappy: the inherited prototype name %s falls back to the category subtitle',
    async code => {
      prefsQueryFn.mockResolvedValue(
        fullPrefs({
          capabilities: fullCapabilities({
            securityFindings: { available: false, unavailableReasonCode: code },
          }),
        })
      );
      const { renderer } = await renderScreen();
      await waitForEnabledSwitch(renderer, 'Agent updates');

      expect(switchesByLabel(renderer.root, 'Security findings')[0]?.props.disabled).toBe(true);
      expect(
        textWithChildren(renderer.root, en.notifications.category.securityFindingsSubtitle).length
      ).toBe(1);
      expect(textWithChildren(renderer.root, code).length).toBe(0);
    }
  );

  it('non-retryable unhappy: an unavailable category reads its description from the active catalog', async () => {
    // The exact finding, on the screen that reported it: an Urdu Notifications
    // screen showed the response's English sentence on the Security findings
    // row. The row must read its copy from the catalog of the active language,
    // so a localized screen never prints the response sentence.
    // `securityFindingsUnavailable` is translated in ur.json, so this proves the
    // Urdu screen, not an English fallback.
    const serverReason = 'Enable Kilo Security Agent on a scope to get security findings.';
    prefsQueryFn.mockResolvedValue(
      fullPrefs({
        capabilities: fullCapabilities({
          securityFindings: { available: false, unavailableReason: serverReason },
        }),
      })
    );

    await i18n.changeLanguage('ur');
    const { renderer, unmount } = await renderScreen();
    try {
      await waitForEnabledSwitch(renderer, ur.notifications.category.agentUpdatesTitle);

      expect(
        switchesByLabel(renderer.root, ur.notifications.channel.security)[0]?.props.disabled
      ).toBe(true);
      expect(
        textWithChildren(renderer.root, ur.notifications.category.securityFindingsUnavailable)
          .length
      ).toBe(1);
      expect(textWithChildren(renderer.root, serverReason).length).toBe(0);
    } finally {
      unmount();
      await i18n.changeLanguage('en');
    }
  });

  it('retryable unhappy: a category save failure rolls back the optimistic flip', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs());
    setPreferenceMutationFn.mockRejectedValue({
      data: { code: 'INTERNAL_SERVER_ERROR' },
      message: 'boom',
    });
    const { renderer } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');

    act(() => {
      switchOnValueChange(renderer.root, 'Agent updates')?.(false);
    });
    await waitFor(() => setPreferenceMutationFn.mock.calls.length === 1);
    await waitFor(() => activityIndicators(renderer.root).length === 0);

    expect(switchesByLabel(renderer.root, 'Agent updates')[0]?.props.value).toBe(true);
    expect(toastError).toHaveBeenCalledWith('boom');
  });

  it('happy: a preferences response without capabilities renders every row as available', async () => {
    prefsQueryFn.mockResolvedValue({
      agentAttention: true,
      agentUpdates: true,
      sessionStatus: true,
      balanceAlerts: true,
      spendAlerts: true,
      securityFindings: true,
      agentPushEnabled: true,
      notificationPreviews: 'generic',
    });
    const { renderer } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');

    expect(switchesByLabel(renderer.root, 'Agent updates')[0]?.props.disabled).toBe(false);
    expect(switchesByLabel(renderer.root, 'Balance alerts')[0]?.props.disabled).toBe(false);
    expect(switchesByLabel(renderer.root, 'Spend alerts category')[0]?.props.disabled).toBe(false);
  });

  it('retryable unhappy: a capabilities query failure keeps last good availability and shows retry', async () => {
    prefsQueryFn.mockResolvedValue(fullPrefs());
    const { renderer, queryClient } = await renderScreen();
    await waitForEnabledSwitch(renderer, 'Agent updates');

    prefsQueryFn.mockRejectedValue(new Error('prefs boom'));
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['getNotificationPreferences'] });
    });

    await waitFor(
      () =>
        renderer.root.findAll(
          n =>
            typeof n.type === 'string' &&
            (n.type as string) === 'Pressable' &&
            n.props.accessibilityLabel === 'Retry loading notification categories'
        ).length === 1
    );
    // Last good availability is preserved: rows stay rendered and enabled.
    expect(switchesByLabel(renderer.root, 'Agent updates')[0]?.props.disabled).toBe(false);
    expect(switchesByLabel(renderer.root, 'Balance alerts')[0]?.props.disabled).toBe(false);
  });
});

describe('NotificationsScreen sections below the master gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prefsQueryFn.mockResolvedValue(fullPrefs());
    setPreferenceMutationFn.mockResolvedValue({});
    registerTokenMutationFn.mockResolvedValue({ success: true });
  });

  it('holds the categories and previews until the master gate settles', async () => {
    // The gate's settled height is not known while the OS permission read is
    // outstanding: the Push row gains its description line and the Enable card
    // mounts when push is off. Rendering the sections below it before that
    // point pushed them about 111 dp down after the first layout.
    const permission = Promise.withResolvers<'granted' | 'denied'>();
    getNotificationPermissionStatus.mockReturnValue(permission.promise);
    getDevicePushToken.mockResolvedValue(null);
    pushTokensQueryFn.mockResolvedValue([]);

    const { renderer, unmount } = await renderScreen();
    try {
      expect(textWithChildren(renderer.root, 'Categories')).toHaveLength(0);
      expect(textWithChildren(renderer.root, 'Message previews')).toHaveLength(0);
      expect(switchesByLabel(renderer.root, 'Agent updates')).toHaveLength(0);

      permission.resolve('denied');
      await waitFor(() => textWithChildren(renderer.root, 'Categories').length === 1);
      expect(switchesByLabel(renderer.root, 'Agent updates')).toHaveLength(1);
      expect(textWithChildren(renderer.root, 'Message previews')).toHaveLength(1);
      // A closed gate cannot enable pushes regardless of registered tokens, so
      // the server token read must not run until permission is granted.
      expect(pushTokensQueryFn).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });
});

describe('NotificationsScreen offline gate settling', () => {
  // renderScreen() runs while the shared onlineManager singleton is offline, so
  // restore it even when the mount rejects before the test's own cleanup runs.
  afterEach(() => {
    onlineManager.setOnline(true);
  });

  it('settles the master gate while offline and renders the settled off settings', async () => {
    vi.clearAllMocks();
    getNotificationPermissionStatus.mockResolvedValue('granted');
    getDevicePushToken.mockResolvedValue(null);
    pushTokensQueryFn.mockResolvedValue([]);
    prefsQueryFn.mockResolvedValue(fullPrefs());

    onlineManager.setOnline(false);
    const { renderer, unmount } = await renderScreen();
    try {
      await waitFor(() => textWithChildren(renderer.root, 'Categories').length === 1, 200);
      expect(getNotificationPermissionStatus).toHaveBeenCalled();
      expect(getDevicePushToken).toHaveBeenCalled();
      expect(pushTokensQueryFn).toHaveBeenCalled();
      expect(
        renderer.root.findAll(
          n =>
            typeof n.type === 'string' &&
            (n.type as string) === 'Pressable' &&
            n.props.accessibilityLabel === 'Enable notifications'
        )
      ).toHaveLength(1);
      expect(textWithChildren(renderer.root, 'Message previews')).toHaveLength(1);
    } finally {
      unmount();
    }
  });

  it('fetches push tokens once permission is granted after a denied mount', async () => {
    vi.clearAllMocks();
    getNotificationPermissionStatus.mockResolvedValue('denied');
    getDevicePushToken.mockResolvedValue(null);
    pushTokensQueryFn.mockResolvedValue([]);
    prefsQueryFn.mockResolvedValue(fullPrefs());

    const { renderer, queryClient, unmount } = await renderScreen();
    try {
      await waitFor(() => textWithChildren(renderer.root, 'Categories').length === 1, 200);
      expect(pushTokensQueryFn).not.toHaveBeenCalled();

      getNotificationPermissionStatus.mockResolvedValue('granted');
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ['notificationPermission'] });
      });

      await waitFor(() => pushTokensQueryFn.mock.calls.length === 1, 200);
    } finally {
      unmount();
    }
  });
});

describe('NotificationsScreen Arabic Security findings row', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getNotificationPermissionStatus.mockResolvedValue('granted');
    getDevicePushToken.mockResolvedValue('device-token');
    pushTokensQueryFn.mockResolvedValue([{ token: 'device-token', platform: 'android' }]);
    setPreferenceMutationFn.mockResolvedValue({});
    registerTokenMutationFn.mockResolvedValue({ success: true });
    await i18n.changeLanguage('ar');
  });

  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it.each(['Enable Kilo Security Agent on a scope to get security findings.', null])(
    'non-retryable empty: no enabled scope shows localized setup guidance for reason %s',
    async serverReason => {
      prefsQueryFn.mockResolvedValue(
        fullPrefs({
          capabilities: fullCapabilities({
            securityFindings: { available: false, unavailableReason: serverReason },
          }),
        })
      );
      const { renderer, unmount } = await renderScreen();
      try {
        await waitForEnabledSwitch(renderer, ar.notifications.category.agentUpdatesTitle);

        expect(
          switchesByLabel(renderer.root, ar.notifications.channel.security)[0]?.props.disabled
        ).toBe(true);
        expect(
          textWithChildren(
            renderer.root,
            'Enable Kilo Security Agent on a scope to get security findings.'
          )
        ).toHaveLength(0);
        expect(
          textWithChildren(renderer.root, ar.notifications.category.securityFindingsUnavailable)
        ).toHaveLength(1);
        expect(textWithChildren(renderer.root, ar.common.retry)).toHaveLength(0);

        act(() => {
          switchOnValueChange(renderer.root, ar.notifications.channel.security)?.(false);
        });
        expect(setPreferenceMutationFn).not.toHaveBeenCalled();
      } finally {
        unmount();
      }
    }
  );

  it.each([fullCapabilities(), undefined])(
    'happy: available or legacy capabilities %j keep the localized subtitle and working switch',
    async capabilities => {
      prefsQueryFn.mockResolvedValue(fullPrefs({ capabilities }));
      const { renderer, unmount } = await renderScreen();
      try {
        await waitForEnabledSwitch(renderer, ar.notifications.channel.security);
        expect(
          textWithChildren(renderer.root, ar.notifications.category.securityFindingsSubtitle)
        ).toHaveLength(1);
        expect(
          textWithChildren(renderer.root, ar.notifications.category.securityFindingsUnavailable)
        ).toHaveLength(0);

        prefsQueryFn.mockResolvedValue(fullPrefs({ securityFindings: false, capabilities }));
        act(() => {
          switchOnValueChange(renderer.root, ar.notifications.channel.security)?.(false);
        });
        await waitFor(() => setPreferenceMutationFn.mock.calls.length === 1);
        expect(setPreferenceMutationFn.mock.calls[0]?.[0]).toEqual({ securityFindings: false });
        await waitFor(() => activityIndicators(renderer.root).length === 0);
        expect(
          switchesByLabel(renderer.root, ar.notifications.channel.security)[0]?.props.value
        ).toBe(false);
      } finally {
        unmount();
      }
    }
  );

  it('retryable unhappy: retrying the preferences query recovers localized setup guidance', async () => {
    prefsQueryFn.mockRejectedValue(new Error('offline'));
    const { renderer, unmount } = await renderScreen();
    try {
      await waitFor(
        () =>
          renderer.root.findAllByProps({ accessibilityLabel: ar.notifications.retryCategories })
            .length === 1
      );
      expect(switchesByLabel(renderer.root, ar.notifications.channel.security)).toHaveLength(0);
      prefsQueryFn.mockResolvedValue(
        fullPrefs({
          capabilities: fullCapabilities({
            securityFindings: { available: false, unavailableReason: null },
          }),
        })
      );
      const retry = renderer.root.findByProps({
        accessibilityLabel: ar.notifications.retryCategories,
      }).props as { onPress: () => void };
      act(() => {
        retry.onPress();
      });
      await waitForEnabledSwitch(renderer, ar.notifications.category.agentUpdatesTitle);
      expect(
        textWithChildren(renderer.root, ar.notifications.category.securityFindingsUnavailable)
      ).toHaveLength(1);
      expect(
        renderer.root.findAllByProps({ accessibilityLabel: ar.notifications.retryCategories })
      ).toHaveLength(0);
    } finally {
      unmount();
    }
  });

  it('loading: unresolved preferences show skeletons without a Security findings control', async () => {
    prefsQueryFn.mockReturnValue(new Promise(() => undefined));
    const { renderer, unmount } = await renderScreen();
    try {
      expect(skeletonCount(renderer.root)).toBeGreaterThan(0);
      expect(switchesByLabel(renderer.root, ar.notifications.channel.security)).toHaveLength(0);
      expect(
        textWithChildren(renderer.root, ar.notifications.category.securityFindingsUnavailable)
      ).toHaveLength(0);
    } finally {
      unmount();
    }
  });
});

describe('NotificationsScreen enable flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getNotificationPermissionStatus.mockResolvedValue('granted');
    getDevicePushToken.mockResolvedValue(null);
    pushTokensQueryFn.mockResolvedValue([]);
    prefsQueryFn.mockResolvedValue(fullPrefs());
    registerTokenMutationFn.mockResolvedValue({ success: true });
    requestPermissionsAsync.mockResolvedValue({ status: 'granted', granted: true });
    registerForPushNotifications.mockResolvedValue('expo-token');
    setPreferenceMutationFn.mockResolvedValue({});
  });

  function enableCta(root: I): I | undefined {
    return root.findAll(
      n =>
        typeof n.type === 'string' &&
        (n.type as string) === 'Pressable' &&
        n.props.accessibilityLabel === 'Enable notifications'
    )[0];
  }

  it('requests the permission once for two taps in the same tick', async () => {
    const { renderer, unmount } = await renderScreen();
    try {
      await waitFor(() => enableCta(renderer.root) !== undefined, 200);
      const onPress = enableCta(renderer.root)?.props.onPress as (() => void) | undefined;

      // Both taps land before the first render that could disable the CTA: the
      // permission read is the window, so only a synchronous lock closes it.
      await act(async () => {
        onPress?.();
        onPress?.();
        await Promise.resolve();
      });

      await waitFor(() => registerForPushNotifications.mock.calls.length > 0, 200);
      expect(requestPermissionsAsync).toHaveBeenCalledTimes(1);
      expect(registerForPushNotifications).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
    }
  });
});

describe('NotificationsScreen live activity system switch cache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lifecycle.setActive(true);
    getNotificationPermissionStatus.mockResolvedValue('granted');
    getDevicePushToken.mockResolvedValue('device-token');
    pushTokensQueryFn.mockResolvedValue([{ token: 'device-token', platform: 'ios' }]);
    prefsQueryFn.mockResolvedValue(fullPrefs());
    setPreferenceMutationFn.mockResolvedValue({});
    registerTokenMutationFn.mockResolvedValue({ success: true });
  });

  it('invalidates the cached system switch before the mount read', async () => {
    const { renderer, unmount } = await renderScreen();
    try {
      await waitForEnabledSwitch(renderer, 'Agent updates');
      expect(invalidateSystemSwitchCache).toHaveBeenCalled();
      expect(systemAllowsLiveActivities).toHaveBeenCalled();
      expect(invalidateSystemSwitchCache.mock.invocationCallOrder[0]).toBeLessThan(
        systemAllowsLiveActivities.mock.invocationCallOrder[0] ?? Infinity
      );
    } finally {
      unmount();
    }
  });

  it('invalidates the cached system switch before re-reading on foreground return', async () => {
    systemAllowsLiveActivities.mockReturnValueOnce(true).mockReturnValueOnce(false);
    const { renderer, unmount } = await renderScreen();
    try {
      await waitForEnabledSwitch(renderer, 'Agent updates');
      const invalidationsAtMount = invalidateSystemSwitchCache.mock.calls.length;
      const readsAtMount = systemAllowsLiveActivities.mock.calls.length;

      act(() => {
        lifecycle.setActive(false);
      });
      act(() => {
        lifecycle.setActive(true);
      });

      expect(invalidateSystemSwitchCache.mock.calls.length).toBeGreaterThan(invalidationsAtMount);
      expect(systemAllowsLiveActivities.mock.calls.length).toBeGreaterThan(readsAtMount);
      const lastInvalidation =
        invalidateSystemSwitchCache.mock.invocationCallOrder.at(-1) ?? Infinity;
      const lastRead = systemAllowsLiveActivities.mock.invocationCallOrder.at(-1) ?? -Infinity;
      expect(lastInvalidation).toBeLessThan(lastRead);
    } finally {
      unmount();
    }
  });
});

describe('NotificationsScreen settings search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getNotificationPermissionStatus.mockResolvedValue('granted');
    getDevicePushToken.mockResolvedValue('device-token');
    pushTokensQueryFn.mockResolvedValue([{ token: 'device-token', platform: 'android' }]);
    prefsQueryFn.mockResolvedValue(fullPrefs());
    setPreferenceMutationFn.mockResolvedValue({});
    registerTokenMutationFn.mockResolvedValue({ success: true });
  });

  afterEach(async () => {
    platform.os = 'ios';
    await i18n.changeLanguage('en');
  });

  const NOTIFICATION_SOURCES = NOTIFICATION_SETTINGS_SOURCES.filter(
    source => source.path === '/(app)/notifications'
  );

  // The test renderer types host props as `unknown`; these name the props the
  // mocked settings-search wrappers receive.
  type MockSettingsTargetProps = { item: { id: string } };
  type MockSettingsScrollProps = { settingsTarget?: string };

  function targetIds(root: I): string[] {
    return root
      .findAll(n => typeof n.type === 'string' && (n.type as string) === 'SettingsTarget')
      .map(target => {
        const props = target.props as MockSettingsTargetProps;
        return props.item.id;
      });
  }

  it('indexes the notification screen and only it', () => {
    expect(NOTIFICATION_SOURCES.length).toBeGreaterThan(0);
    for (const source of NOTIFICATION_SOURCES) {
      expect(source.path).toBe('/(app)/notifications');
      expect(source.settings.length).toBeGreaterThan(0);
    }
    const ids = NOTIFICATION_SOURCES.flatMap(source => source.settings.map(item => item.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('registers a target for every indexed notification setting', async () => {
    const { renderer, unmount } = await renderScreen();
    try {
      // An enabled sibling proves the master gate settled and preferences loaded.
      await waitForEnabledSwitch(renderer, i18n.t('notifications.category.agentUpdatesTitle'));

      const indexed = NOTIFICATION_SOURCES.flatMap(source => source.settings.map(item => item.id));
      const rendered = new Set(targetIds(renderer.root));
      expect(indexed.filter(id => !rendered.has(id))).toEqual([]);
    } finally {
      unmount();
    }
  });

  it('names the target rows with the index labels', async () => {
    const { renderer, unmount } = await renderScreen();
    try {
      await waitForEnabledSwitch(renderer, i18n.t('notifications.category.agentUpdatesTitle'));

      // The device row, the glanceable row, and the six categories render their
      // definition label as the visible title; the preview row (value title) and
      // the agent brief row (its own component) are covered by the target test.
      const labelled = [
        NOTIFICATION_DEVICE_SETTING,
        NOTIFICATION_GLANCEABLE_SETTING,
        ...Object.values(NOTIFICATION_CATEGORY_SETTINGS),
      ];
      for (const setting of labelled) {
        expect(textWithChildren(renderer.root, i18n.t(setting.label))).toHaveLength(1);
      }
    } finally {
      unmount();
    }
  });

  it('forwards the route target to the scroll surface and keeps it across the gate states', async () => {
    getDevicePushToken.mockResolvedValue(null);
    pushTokensQueryFn.mockResolvedValue([]);
    const { renderer, unmount } = await renderWithProviders(
      createElement(NotificationsScreen, {
        settingsTarget: NOTIFICATION_DEVICE_SETTING.id,
      })
    );
    try {
      await waitFor(
        () =>
          renderer.root.findAll(
            n =>
              typeof n.type === 'string' &&
              (n.type as string) === 'Pressable' &&
              n.props.accessibilityLabel === 'Enable notifications'
          ).length === 1,
        200
      );
      const surface = renderer.root.find(
        n => typeof n.type === 'string' && (n.type as string) === 'SettingsSearchScrollView'
      );
      const surfaceProps = surface.props as MockSettingsScrollProps;
      expect(surfaceProps.settingsTarget).toBe(NOTIFICATION_DEVICE_SETTING.id);
      // The gate is off, so its target is the Enable card, still one target.
      expect(targetIds(renderer.root)).toContain(NOTIFICATION_DEVICE_SETTING.id);
    } finally {
      unmount();
    }
  });
});
