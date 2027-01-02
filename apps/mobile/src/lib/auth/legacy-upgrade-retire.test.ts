import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => new Map<string, string>());

const notificationsMock = vi.hoisted(() => ({
  getPermissionsAsync: vi.fn(),
  requestPermissionsAsync: vi.fn(),
  getExpoPushTokenAsync: vi.fn(),
}));

/* eslint-disable import/first */
vi.mock('expo-background-task', () => ({}));
vi.mock('expo-constants', () => ({
  default: { expoConfig: { extra: { eas: { projectId: 'proj-1' } } } },
}));
vi.mock('expo-notifications', () => ({
  PermissionStatus: { GRANTED: 'granted', DENIED: 'denied', UNDETERMINED: 'undetermined' },
  AndroidImportance: { HIGH: 4, DEFAULT: 3 },
  getPermissionsAsync: notificationsMock.getPermissionsAsync,
  requestPermissionsAsync: notificationsMock.requestPermissionsAsync,
  getExpoPushTokenAsync: notificationsMock.getExpoPushTokenAsync,
  setNotificationHandler: vi.fn(),
  setBadgeCountAsync: vi.fn(),
  getNotificationChannelAsync: vi.fn(),
  setNotificationChannelAsync: vi.fn(),
  deleteNotificationChannelAsync: vi.fn(),
  scheduleNotificationAsync: vi.fn(),
  dismissNotificationAsync: vi.fn(),
  getPresentedNotificationsAsync: vi.fn(),
  addNotificationResponseReceivedListener: vi.fn(() => ({ remove: vi.fn() })),
  getLastNotificationResponse: vi.fn(() => null),
  clearLastNotificationResponse: vi.fn(),
  registerTaskAsync: vi.fn(),
  BackgroundNotificationTaskResult: { NewData: 0, NoData: 1, Failed: 2 },
}));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
}));
vi.mock('@sentry/react-native', () => ({
  captureException: vi.fn(),
  addBreadcrumb: vi.fn(),
  captureEvent: vi.fn(),
}));
vi.mock('@/lib/analytics/posthog', () => ({ captureEvent: vi.fn() }));
vi.mock('@/lib/active-sessions-live-sync', () => ({
  refreshActiveSessionsFromPush: vi.fn(),
}));
vi.mock('@/lib/auth/auth-epoch', () => ({
  currentAuthEpoch: () => 0,
  isCurrentAuthEpoch: () => true,
}));
vi.mock('@/lib/auth/trpc-unauthorized', () => ({ isUnauthorizedTrpcError: () => false }));
vi.mock('@/lib/auth/uts-error', () => ({
  MobileUtsError: class MobileUtsError extends Error {},
}));
vi.mock('@/lib/glanceable/apply-stored-language', () => ({
  applyStoredLanguage: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/glanceable/session-activity-tokens-android', () => ({
  releaseAndroidSessionToken: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/glanceable/session-follow', () => ({
  applySessionLiveUpdate: vi.fn(() => Promise.resolve(false)),
  isSessionFollowed: () => false,
  restoreFollowedSessionsFromStorage: vi.fn(() => Promise.resolve(true)),
}));
vi.mock('@/lib/glanceable/cleanup', () => ({
  getTerminalBlankEpoch: () => 0,
  writeLostOrgSnapshotAndEnd: vi.fn(),
  writePrivacySnapshotAndEnd: vi.fn(),
  writeSignedOutSnapshotAndEnd: vi.fn(),
}));
vi.mock('@/lib/glanceable/home-widget-data', () => ({
  rememberHomeWidgetSnapshot: vi.fn(),
  setHomeWidgetDetails: vi.fn(),
}));
vi.mock('@/lib/glanceable/persist', () => ({
  getGlanceableSnapshotForSignedInScope: vi.fn(),
  getLastGlanceableSnapshot: vi.fn(() => null),
  getLocalScopeKey: () => null,
  getRestoredSignedInScope: () => null,
  persistGlanceableSink: vi.fn(),
  restorePersistedGlanceable: vi.fn(),
}));
vi.mock('@/lib/glanceable/live-activity-switch', () => ({
  setNotificationPermissionGrantedValue: vi.fn(),
  refreshLiveActivityPreference: vi.fn(),
}));
vi.mock('@/lib/glanceable/scope', () => ({
  getActiveUserId: () => null,
  getSelectedOrganizationId: () => null,
  readSignedInScope: () => Promise.resolve({ status: 'absent' }),
}));
vi.mock('@/lib/glanceable/sink-registry', () => ({
  getGlanceableDelivery: () => ({
    unregisterTokens: vi.fn(() => Promise.resolve({ tokens: [] })),
  }),
  getGlanceableSinks: () => [],
  registerGlanceableSink: vi.fn(),
  unregisterGlanceableSink: vi.fn(),
}));
vi.mock('@/lib/glanceable/tray-refresh', () => ({ publishTrayOnce: vi.fn() }));
vi.mock('@/lib/glanceable/waiting-ask', () => ({
  readWaitingAsk: vi.fn(() => Promise.resolve(null)),
}));
vi.mock('@/lib/hooks/use-live-activity-preference', () => ({
  refreshLiveActivityPreference: vi.fn(),
  whenLiveActivityPreferenceLoaded: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('@/lib/trpc-error', () => ({
  isAccountBlockedTrpcError: () => false,
  isPermissionDeniedError: () => false,
}));
vi.mock('@/glanceable-android/live-update', () => ({ getDndAccessGranted: () => null }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key, language: 'en' } }));
vi.mock('@/lib/deep-link-launch', () => ({ setPendingDeepLink: vi.fn() }));
vi.mock('@/lib/notification-background-task', () => ({
  registerNotificationBackgroundTask: vi.fn(),
}));
vi.mock('@/lib/notification-actions', () => ({
  handleNeedsInputNotificationResponse: vi.fn(),
  isNeedsInputActionIdentifier: () => false,
  isNeedsInputAnswerActionIdentifier: () => false,
  pendingDeepLinkOptionsForData: () => undefined,
  restoreReplyDraftFromData: vi.fn(),
}));
vi.mock('@/lib/notification-focus-filter', () => ({
  isAgentProgressAllowedInActiveFocus: () => true,
}));
vi.mock('@/lib/notification-path', () => ({ notificationPathForData: () => null }));
vi.mock('@/lib/retired-push-types', () => ({ isRetiredPushType: () => false }));
vi.mock('@/lib/needs-input-presentation', () => ({
  isAppOwnedNeedsInputNotification: () => false,
  readNeedsInputPresentation: () => null,
}));
vi.mock('@/lib/auth/logout-reconciliation', () => ({
  fenceLegacyUpgradeCleanup: async (work: () => Promise<void>) => {
    await work();
  },
}));
vi.mock('@/lib/auth/secure-store', () => ({
  getItemAsync: (key: string) => Promise.resolve(storage.get(key) ?? null),
  setItemAsync: (key: string, value: string) => {
    storage.set(key, value);
    return Promise.resolve();
  },
  deleteItemAsync: (key: string) => {
    storage.delete(key);
    return Promise.resolve();
  },
}));
vi.mock('@/lib/auth/secure-store-value', () => ({
  readStoredValueForUpdate: (key: string) =>
    Promise.resolve({
      status: 'value',
      value: storage.get(key) ?? null,
    }),
}));
vi.mock('@/lib/auth/unreadable-store-report', () => ({
  forgetUnreadableStoreReports: vi.fn(),
  reportUnreadableStore: vi.fn(),
}));
vi.mock('@/lib/protected-data', () => ({
  assertProtectedDataAvailable: vi.fn(),
  isProtectedDataAvailable: () => true,
  setProtectedDataAvailable: vi.fn(),
  subscribeToProtectedDataChange: vi.fn(() => () => undefined),
}));
vi.mock('@/lib/query-client', () => ({ queryClient: {} }));
vi.mock('@/lib/persist/read-cache', () => ({ readCachedUserId: () => null }));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://web.example.test' }));
vi.mock('@/lib/telemetry/secure-store-events', () => ({
  isKeychainInteractionRefused: () => false,
  reportSecureStoreFailure: vi.fn(),
}));
vi.mock('@/lib/glanceable/unregister-session', () => ({
  observedRegistrationVersions: () => [],
}));

import {
  _resetLogoutCleanupCacheForTests,
  readLogoutCleanupRecords,
} from '@/lib/auth/logout-cleanup';
import { tombstoneLegacyUpgradePushRegistration } from '@/lib/auth/legacy-upgrade-retire';
import { AUTH_TOKEN_KEY } from '@/lib/storage-keys';
/* eslint-enable import/first */

const LEGACY_JWT = 'header.eyJraWxvVXNlcklkIjoibGVnYWN5LXVzZXIifQ.sig';

function mockUnregisterResponse(ok: boolean): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(new Response(null, { status: ok ? 200 : 500 })))
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  storage.clear();
  storage.set(AUTH_TOKEN_KEY, LEGACY_JWT);
  _resetLogoutCleanupCacheForTests();
  notificationsMock.requestPermissionsAsync.mockResolvedValue({ status: 'denied' });
  notificationsMock.getExpoPushTokenAsync.mockResolvedValue({ data: 'push-device-1' });
  mockUnregisterResponse(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('tombstoneLegacyUpgradePushRegistration', () => {
  it('unregisters the legacy push row when notification permission is denied', async () => {
    notificationsMock.getPermissionsAsync.mockResolvedValue({ status: 'denied' });

    const retired = await tombstoneLegacyUpgradePushRegistration(null);

    expect(retired).toBe(true);
    expect(notificationsMock.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(notificationsMock.getExpoPushTokenAsync).toHaveBeenCalledWith({ projectId: 'proj-1' });
    const fetchMock = vi.mocked(fetch);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0];
    expect(call?.[0]).toBe('https://web.example.test/api/trpc/user.unregisterPushToken');
    expect(call?.[1]?.body).toBe(JSON.stringify({ token: 'push-device-1' }));
    expect(storage.has(AUTH_TOKEN_KEY)).toBe(false);
    await expect(readLogoutCleanupRecords()).resolves.toEqual([]);
  });

  it('records a pending lookup tombstone when the denied-permission token read fails', async () => {
    notificationsMock.getPermissionsAsync.mockResolvedValue({ status: 'denied' });
    notificationsMock.getExpoPushTokenAsync.mockRejectedValue(new Error('native unavailable'));

    await tombstoneLegacyUpgradePushRegistration(null);

    expect(fetch).not.toHaveBeenCalled();
    expect(storage.has(AUTH_TOKEN_KEY)).toBe(false);
    await expect(readLogoutCleanupRecords()).resolves.toMatchObject([
      {
        userId: 'legacy-user',
        pushTokens: [],
        pushLookupPending: true,
      },
    ]);
  });

  it('records the token tombstone when the denied-permission unregister fails', async () => {
    notificationsMock.getPermissionsAsync.mockResolvedValue({ status: 'denied' });
    mockUnregisterResponse(false);

    await tombstoneLegacyUpgradePushRegistration(null);

    expect(storage.has(AUTH_TOKEN_KEY)).toBe(false);
    await expect(readLogoutCleanupRecords()).resolves.toMatchObject([
      {
        userId: 'legacy-user',
        pushTokens: ['push-device-1'],
        pushLookupPending: false,
      },
    ]);
  });

  it('skips push cleanup and tombstone when permission was never decided', async () => {
    notificationsMock.getPermissionsAsync.mockResolvedValue({ status: 'undetermined' });

    await tombstoneLegacyUpgradePushRegistration(null);

    expect(notificationsMock.getExpoPushTokenAsync).not.toHaveBeenCalled();
    expect(notificationsMock.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(storage.has(AUTH_TOKEN_KEY)).toBe(false);
    await expect(readLogoutCleanupRecords()).resolves.toEqual([]);
  });

  it('unregisters the legacy push row when permission is granted', async () => {
    notificationsMock.getPermissionsAsync.mockResolvedValue({ status: 'granted' });

    await tombstoneLegacyUpgradePushRegistration(null);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(storage.has(AUTH_TOKEN_KEY)).toBe(false);
    await expect(readLogoutCleanupRecords()).resolves.toEqual([]);
  });
});
