/* eslint-disable max-lines -- one parity table covering both platform entry points end to end */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as SessionCardScope from '@/glanceable-ios/session-card-scope';
import { i18n } from '@/i18n';
import { type SupportedLanguage } from '@/i18n/languages';
import { type GlanceableApproveResult } from '@/lib/glanceable/approve-ask';
import { type WaitingAsk } from '@/lib/glanceable/waiting-ask';

/**
 * Cross-platform parity for aggregate activity presses.
 *
 * The two glanceable surfaces are different native transports — iOS renders an
 * ActivityKit Live Activity through `expo-widgets`, Android renders the Live
 * Update notification through its local Expo module and boots the answer as
 * headless JS — so a legacy press arrives through two platform entry points:
 * `@/glanceable-ios/interaction` and `@/glanceable-android/approve-task`.
 *
 * Both aggregate cards display counts only, never the session and command an
 * approval would authorize. This suite drives both entry points with the same
 * recorded ask and pins that neither answers the ask in place: no shared
 * approval runs, no ask is cleared, no failure line appears, and both restore
 * the persisted scope before reading the mirrored ask. iOS opens the waiting
 * session for in-app review; Android redraws the card without ending the ask.
 */

const ASK: WaitingAsk = {
  kiloSessionId: 'ses_1',
  status: 'permission',
  isCloudAgent: true,
  scopeKey: 'scope-key',
  organizationId: 'org_1',
  userId: 'u1',
  recordedAt: 1_750_000_000_000,
  statusUpdatedAt: null,
  boundPermissionId: 'perm_1',
};

/** The ActivityKit id the Live Activity's press reports as its source. */
const ACTIVITY_ID = 'activity-1';

const mocks = vi.hoisted(() => ({
  readWaitingAsk: vi.fn<() => Promise<WaitingAsk | null>>(),
  recordWaitingAsk: vi.fn<(ask: WaitingAsk | null) => void>(),
  restorePersistedGlanceable: vi.fn<() => Promise<void>>(),
  runGlanceableApprove: vi.fn<() => Promise<GlanceableApproveResult>>(),
  refreshGlanceableSnapshot: vi.fn<() => Promise<void>>(),
  linkingOpenURL: vi.fn<(url: string) => Promise<void>>(),
  readAppUnlockPreference: vi.fn<() => Promise<string>>(),
  language: {
    whenLanguagePreferenceLoaded: vi.fn<() => Promise<void>>(),
    getResolvedLanguage: vi.fn<() => SupportedLanguage>(),
  },
  liveActivity: {
    whenLoaded: vi.fn<() => Promise<boolean>>(),
  },
  getInstances: vi.fn(),
  iosNotice: vi.fn<(notice: string | null) => void>(),
  androidNotice: vi.fn<(notice: string | null) => void>(),
  registerHeadlessTask: vi.fn(),
}));

vi.mock('@/lib/glanceable/waiting-ask', () => ({
  readWaitingAsk: mocks.readWaitingAsk,
  recordWaitingAsk: mocks.recordWaitingAsk,
}));

// Both headless presses restore the persisted glanceable before reading the
// mirrored ask (the fence's scope key); the real store needs the native module.
vi.mock('@/lib/glanceable/persist', () => ({
  restorePersistedGlanceable: mocks.restorePersistedGlanceable,
}));

vi.mock('@/lib/glanceable/approve-ask', () => ({
  runGlanceableApprove: mocks.runGlanceableApprove,
  refreshGlanceableSnapshot: mocks.refreshGlanceableSnapshot,
}));

// Both presses resolve the stored language themselves; the real store needs the
// native SecureStore module, which this suite does not load.
vi.mock('@/lib/hooks/use-language-preference', () => ({
  whenLanguagePreferenceLoaded: mocks.language.whenLanguagePreferenceLoaded,
  getResolvedLanguage: mocks.language.getResolvedLanguage,
}));
vi.mock('@/lib/hooks/use-live-activity-preference', () => ({
  getLiveActivityEnabled: () => true,
  whenLiveActivityPreferenceLoaded: mocks.liveActivity.whenLoaded,
}));

vi.mock('@/glanceable-ios/ios-sink', () => ({
  setGlanceableActionNotice: mocks.iosNotice,
  setGlanceableActionApproving: vi.fn(),
  renderStoredSnapshotWithNotice: vi.fn(),
}));
vi.mock('@/glanceable-ios/active-agents-live-activity', () => ({
  LIVE_ACTIVITY_NAME: 'ActiveAgentsLiveActivity',
  OPEN_AGENTS_URL: 'kiloapp:///cloud/sessions',
  getActiveAgentsLiveActivity: () => ({ getInstances: mocks.getInstances }),
}));
// The press here comes from the aggregate card; no session card exists.
vi.mock('@/glanceable-ios/session-card-press', () => ({
  findSessionCard: () => null,
  renderSessionCardPress: vi.fn(),
}));
// A session card press reads the stored scope; the native store cannot load here.
vi.mock('@/lib/auth/secure-store-value', () => ({
  readStoredValue: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/auth/app-unlock-preference', () => ({
  readAppUnlockPreference: mocks.readAppUnlockPreference,
}));
vi.mock('@/glanceable-ios/session-card-scope', async importOriginal => {
  const actual = await importOriginal<typeof SessionCardScope>();
  return { ...actual, readSessionCardScopes: vi.fn().mockResolvedValue(new Map()) };
});

vi.mock('@/glanceable-android/android-sink', () => ({
  androidSink: { publish: vi.fn(), endImmediate: vi.fn(), startOrUpdate: vi.fn() },
  setGlanceableActionNotice: mocks.androidNotice,
  setGlanceableActionApproving: vi.fn(),
  renderStoredSnapshotWithNotice: vi.fn(),
}));

// The Android card's Approve retires the raise's app-owned needs-input
// notification; the real module loads expo-notifications, which this suite
// cannot.
vi.mock('@/lib/needs-input-notification', () => ({
  dismissNeedsInputNotification: vi.fn(),
}));

vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));

// The Android task runs with no Activity and no rendered tree: AppRegistry is
// the only React Native surface reachable from it.
vi.mock('react-native', () => ({
  AppRegistry: { registerHeadlessTask: mocks.registerHeadlessTask },
  Linking: { openURL: mocks.linkingOpenURL },
  Platform: { OS: 'ios', select: (options: Record<string, unknown>) => options.ios },
}));

const { handleGlanceableInteraction } = await import('@/glanceable-ios/interaction');
const { handleApproveTask } = await import('@/glanceable-android/approve-task');

/** One platform's press, and the surface that reports a failure line. */
type PlatformHarness = {
  readonly platform: 'ios' | 'android';
  press(): Promise<unknown>;
  readonly notice: typeof mocks.iosNotice | typeof mocks.androidNotice;
};

const IOS_HARNESS: PlatformHarness = {
  platform: 'ios',
  press: () =>
    handleGlanceableInteraction({
      source: ACTIVITY_ID,
      target: 'approve',
      timestamp: 1_750_000_000_000,
      type: 'ExpoWidgetsUserInteraction',
    }),
  notice: mocks.iosNotice,
};

const ANDROID_HARNESS: PlatformHarness = {
  platform: 'android',
  press: () =>
    handleApproveTask({
      action: 'com.kilocode.activeagentsliveupdate.action.APPROVE',
      session_id: 'ses_1',
      permission_id: 'perm_1',
    }),
  notice: mocks.androidNotice,
};

const PLATFORMS: readonly PlatformHarness[] = [IOS_HARNESS, ANDROID_HARNESS];

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.language.whenLanguagePreferenceLoaded.mockResolvedValue(undefined);
  mocks.language.getResolvedLanguage.mockReturnValue('en');
  mocks.liveActivity.whenLoaded.mockResolvedValue(true);
  mocks.getInstances.mockReturnValue([{ getId: () => ACTIVITY_ID }]);
  mocks.readWaitingAsk.mockResolvedValue(ASK);
  mocks.runGlanceableApprove.mockResolvedValue({ kind: 'approved' });
  mocks.refreshGlanceableSnapshot.mockResolvedValue(undefined);
  mocks.restorePersistedGlanceable.mockResolvedValue(undefined);
  mocks.linkingOpenURL.mockResolvedValue(undefined);
  mocks.readAppUnlockPreference.mockResolvedValue('disabled');
  await i18n.changeLanguage('en');
});

describe('aggregate activity presses across platforms', () => {
  it.each(PLATFORMS)(
    'keeps aggregate card presses out of the shared approval flow on $platform',
    async harness => {
      await harness.press();

      expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
      expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
      expect(harness.notice).not.toHaveBeenCalled();
    }
  );

  it('opens the waiting session on iOS instead of approving in place', async () => {
    await expect(IOS_HARNESS.press()).resolves.toEqual({ kind: 'none' });

    expect(mocks.linkingOpenURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions/ses_1');
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.refreshGlanceableSnapshot).not.toHaveBeenCalled();
  });

  it('opens the agents list on iOS when no ask is recorded', async () => {
    mocks.readWaitingAsk.mockResolvedValue(null);

    await expect(IOS_HARNESS.press()).resolves.toEqual({ kind: 'none' });

    expect(mocks.linkingOpenURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions');
    expect(mocks.refreshGlanceableSnapshot).not.toHaveBeenCalled();
  });

  it('redraws the Android card without ending the recorded ask', async () => {
    await ANDROID_HARNESS.press();

    expect(mocks.refreshGlanceableSnapshot).toHaveBeenCalledWith({
      userId: 'u1',
      organizationId: 'org_1',
      answeredKiloSessionId: 'ses_1',
      askEnded: false,
    });
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
  });

  it('does not redraw Android when no ask is recorded', async () => {
    mocks.readWaitingAsk.mockResolvedValue(null);

    await ANDROID_HARNESS.press();

    expect(mocks.refreshGlanceableSnapshot).not.toHaveBeenCalled();
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
  });

  it('skips the Android redraw while Biometric App Lock holds', async () => {
    mocks.readAppUnlockPreference.mockResolvedValue('enabled');

    await ANDROID_HARNESS.press();

    expect(mocks.restorePersistedGlanceable).not.toHaveBeenCalled();
    expect(mocks.readWaitingAsk).not.toHaveBeenCalled();
    expect(mocks.refreshGlanceableSnapshot).not.toHaveBeenCalled();
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
  });

  it.each(PLATFORMS)(
    'fences the mirrored ask behind the restored scope on $platform',
    async harness => {
      await harness.press();

      // Both presses can launch the process headless, where the persisted
      // glanceable holds the scope key the mirrored ask is fenced against.
      // Reading the ask first would accept one that belongs to another scope.
      expect(mocks.restorePersistedGlanceable).toHaveBeenCalledTimes(1);
      expect(mocks.restorePersistedGlanceable.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.readWaitingAsk.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
      );
    }
  );

  it.each(PLATFORMS)(
    'settles the press when restoring the persisted scope fails on $platform',
    async harness => {
      mocks.restorePersistedGlanceable.mockRejectedValue(new Error('state unavailable'));

      await harness.press();

      expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
      expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
      expect(harness.notice).not.toHaveBeenCalled();
    }
  );

  it.each(PLATFORMS)(
    'settles the press when the tray refresh fails on $platform',
    async harness => {
      mocks.refreshGlanceableSnapshot.mockRejectedValue(new Error('tray unavailable'));

      await harness.press();

      expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
      expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
      expect(harness.notice).not.toHaveBeenCalled();
    }
  );
});
