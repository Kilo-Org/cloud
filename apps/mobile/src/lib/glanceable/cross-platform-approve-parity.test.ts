/* eslint-disable max-lines -- one parity table covering both platform entry points end to end */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as SessionCardScope from '@/glanceable-ios/session-card-scope';
import { type GlanceableApproveResult } from '@/lib/glanceable/approve-ask';
import { type WaitingAsk } from '@/lib/glanceable/waiting-ask';

/**
 * Cross-platform parity for the aggregate activity Approve press.
 *
 * The two glanceable surfaces are different native transports — iOS renders an
 * ActivityKit Live Activity through `expo-widgets`, Android renders the Live
 * Update notification through its local Expo module and boots the action as
 * headless JS — so the press arrives through two platform entry points:
 * `@/glanceable-ios/interaction` and `@/glanceable-android/approve-task`.
 *
 * Neither entry point approves a privileged request from a counts-only surface.
 * Both fail closed without calling the shared approval body, touching the
 * recorded ask, or writing failure state; iOS opens the waiting session so the
 * user can confirm in the app, while Android leaves opening to the card's Open
 * action.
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
  language: {
    whenLanguagePreferenceLoaded: vi.fn<() => Promise<void>>(),
    getResolvedLanguage: vi.fn(() => 'en'),
  },
  liveActivity: {
    whenLoaded: vi.fn<() => Promise<boolean>>(),
  },
  getInstances: vi.fn(),
  linkingOpenURL: vi.fn<() => Promise<void>>(),
  toastError: vi.fn(),
  iosNotice: vi.fn<(notice: string | null) => void>(),
  iosRender: vi.fn<() => void | Promise<void>>(),
  androidNotice: vi.fn<(notice: string | null) => void>(),
  androidRender:
    vi.fn<(ctx: { userId: string; organizationId: string | null }) => void | Promise<void>>(),
  registerHeadlessTask: vi.fn(),
}));

vi.mock('@/lib/glanceable/waiting-ask', () => ({
  readWaitingAsk: mocks.readWaitingAsk,
  recordWaitingAsk: mocks.recordWaitingAsk,
}));

vi.mock('@/lib/glanceable/persist', () => ({
  restorePersistedGlanceable: mocks.restorePersistedGlanceable,
}));

vi.mock('@/lib/glanceable/approve-ask', () => ({
  runGlanceableApprove: mocks.runGlanceableApprove,
  refreshGlanceableSnapshot: mocks.refreshGlanceableSnapshot,
}));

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
  renderStoredSnapshotWithNotice: mocks.iosRender,
}));
vi.mock('@/glanceable-ios/active-agents-live-activity', () => ({
  LIVE_ACTIVITY_NAME: 'ActiveAgentsLiveActivity',
  OPEN_AGENTS_URL: 'kiloapp:///cloud/sessions',
  getActiveAgentsLiveActivity: () => ({ getInstances: mocks.getInstances }),
}));
vi.mock('@/glanceable-ios/session-card-press', () => ({
  findSessionCard: () => null,
  renderSessionCardPress: vi.fn(),
}));
vi.mock('@/lib/auth/secure-store-value', () => ({
  readStoredValue: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/auth/app-unlock-preference', () => ({
  readAppUnlockPreference: vi.fn().mockResolvedValue('disabled'),
}));
vi.mock('@/glanceable-ios/session-card-scope', async importOriginal => {
  const actual = await importOriginal<typeof SessionCardScope>();
  return { ...actual, readSessionCardScopes: vi.fn().mockResolvedValue(new Map()) };
});

vi.mock('@/glanceable-android/android-sink', () => ({
  androidSink: { publish: vi.fn(), endImmediate: vi.fn(), startOrUpdate: vi.fn() },
  setGlanceableActionNotice: mocks.androidNotice,
  setGlanceableActionApproving: vi.fn(),
  renderStoredSnapshotWithNotice: mocks.androidRender,
}));

vi.mock('sonner-native', () => ({ toast: { error: mocks.toastError } }));

vi.mock('react-native', () => ({
  AppRegistry: { registerHeadlessTask: mocks.registerHeadlessTask },
  Platform: { OS: 'ios', select: (options: Record<string, unknown>) => options.ios },
  Linking: { openURL: mocks.linkingOpenURL },
}));

const { handleGlanceableInteraction } = await import('@/glanceable-ios/interaction');
const { handleApproveTask } = await import('@/glanceable-android/approve-task');

/** One platform's aggregate press and the surface that reports state. */
type PlatformHarness = {
  readonly platform: 'ios' | 'android';
  press(): Promise<unknown>;
  readonly notice: typeof mocks.iosNotice | typeof mocks.androidNotice;
  readonly render: typeof mocks.iosRender | typeof mocks.androidRender;
};

const PLATFORMS: readonly PlatformHarness[] = [
  {
    platform: 'ios',
    press: async () => {
      await handleGlanceableInteraction({
        source: ACTIVITY_ID,
        target: 'approve:ses_1:perm_1',
        timestamp: 1_750_000_000_000,
        type: 'ExpoWidgetsUserInteraction',
      });
    },
    notice: mocks.iosNotice,
    render: mocks.iosRender,
  },
  {
    platform: 'android',
    press: async () => {
      await handleApproveTask({
        action: 'com.kilocode.activeagentsliveupdate.action.APPROVE',
        session_id: 'ses_1',
        permission_id: 'perm_1',
      });
    },
    notice: mocks.androidNotice,
    render: mocks.androidRender,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.language.whenLanguagePreferenceLoaded.mockResolvedValue(undefined);
  mocks.liveActivity.whenLoaded.mockResolvedValue(true);
  mocks.getInstances.mockReturnValue([{ getId: () => ACTIVITY_ID }]);
  mocks.linkingOpenURL.mockResolvedValue(undefined);
  mocks.readWaitingAsk.mockResolvedValue(ASK);
  mocks.runGlanceableApprove.mockResolvedValue({ kind: 'approved' });
  mocks.refreshGlanceableSnapshot.mockResolvedValue(undefined);
  mocks.restorePersistedGlanceable.mockResolvedValue(undefined);
});

describe('aggregate activity Approve parity across platforms', () => {
  it.each(PLATFORMS)('never approves headlessly on $platform', async harness => {
    await expect(harness.press()).resolves.toBeUndefined();

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.readWaitingAsk).not.toHaveBeenCalled();
    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
    expect(mocks.restorePersistedGlanceable).not.toHaveBeenCalled();
    expect(mocks.refreshGlanceableSnapshot).not.toHaveBeenCalled();
    expect(harness.notice).not.toHaveBeenCalled();
    expect(harness.render).not.toHaveBeenCalled();
  });

  it.each(PLATFORMS)('routes the press to the app on $platform', async harness => {
    await harness.press();

    if (harness.platform === 'ios') {
      expect(mocks.linkingOpenURL).toHaveBeenCalledExactlyOnceWith(
        'kiloapp:///cloud/sessions/ses_1'
      );
    } else {
      expect(mocks.linkingOpenURL).not.toHaveBeenCalled();
    }
  });
});
