/* eslint-disable max-lines -- one parity table covering both platform entry points end to end */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as SessionCardScope from '@/glanceable-ios/session-card-scope';
import { i18n } from '@/i18n';
import { type SupportedLanguage } from '@/i18n/languages';
import { type GlanceableApproveResult } from '@/lib/glanceable/approve-ask';
import { type WaitingAsk } from '@/lib/glanceable/waiting-ask';

/**
 * Cross-platform parity for aggregate card presses.
 *
 * The aggregate Live Activity card shows only counts, never the waiting session
 * or command. Neither platform may approve it headlessly: Android refuses the
 * aggregate intent, and iOS opens the waiting session in the app for informed
 * review and confirmation. Both leave the recorded ask intact and never invoke
 * the shared approval flow.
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
  openURL: vi.fn<() => Promise<void>>(),
  language: {
    whenLanguagePreferenceLoaded: vi.fn<() => Promise<void>>(),
    getResolvedLanguage: vi.fn<() => SupportedLanguage>(),
  },
  liveActivity: {
    whenLoaded: vi.fn<() => Promise<boolean>>(),
  },
  getInstances: vi.fn(),
  toastError: vi.fn(),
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

vi.mock('@/glanceable-ios/active-agents-live-activity', () => ({
  LIVE_ACTIVITY_NAME: 'ActiveAgentsLiveActivity',
  OPEN_AGENTS_URL: 'kiloapp:///cloud/sessions',
  getActiveAgentsLiveActivity: () => ({ getInstances: mocks.getInstances }),
}));
vi.mock('@/glanceable-ios/session-card-press', () => ({
  findSessionCard: () => null,
  renderSessionCardPress: vi.fn(),
  beginSessionCardPress: vi.fn(),
  sessionCardPressKey: vi.fn(),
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
}));
vi.mock('@/lib/glanceable/session-follow', () => ({
  approveFollowedSession: vi.fn(),
  restoreFollowedSessionsFromStorage: vi.fn(),
  unfollowDismissedSession: vi.fn(),
}));

vi.mock('sonner-native', () => ({ toast: { error: mocks.toastError } }));

vi.mock('react-native', () => ({
  AppRegistry: { registerHeadlessTask: mocks.registerHeadlessTask },
  Platform: { OS: 'ios', select: (options: Record<string, unknown>) => options.ios },
  Linking: { openURL: mocks.openURL },
}));

const { handleGlanceableInteraction } = await import('@/glanceable-ios/interaction');
const { handleApproveTask } = await import('@/glanceable-android/approve-task');

const PLATFORMS = ['ios', 'android'] as const;

async function press(platform: (typeof PLATFORMS)[number]): Promise<void> {
  if (platform === 'ios') {
    await handleGlanceableInteraction({
      source: ACTIVITY_ID,
      target: 'approve:ses_1:perm_1',
      timestamp: 1_750_000_000_000,
      type: 'ExpoWidgetsUserInteraction',
    });
    return;
  }
  await handleApproveTask({
    action: 'com.kilocode.activeagentsliveupdate.action.APPROVE',
    session_id: 'ses_1',
    permission_id: 'perm_1',
  });
}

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
  mocks.openURL.mockResolvedValue(undefined);
  await i18n.changeLanguage('en');
});

describe('aggregate card press safety across platforms', () => {
  it.each(PLATFORMS)('never approves or mutates the ask headlessly on %s', async platform => {
    await press(platform);

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
    expect(mocks.refreshGlanceableSnapshot).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('opens the waiting session on iOS for in-app confirmation', async () => {
    await press('ios');

    expect(mocks.openURL).toHaveBeenCalledExactlyOnceWith('kiloapp:///cloud/sessions/ses_1');
    expect(mocks.restorePersistedGlanceable).toHaveBeenCalledTimes(1);
    expect(mocks.restorePersistedGlanceable.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.readWaitingAsk.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
  });

  it('does not open or read the ask on Android', async () => {
    await press('android');

    expect(mocks.openURL).not.toHaveBeenCalled();
    expect(mocks.restorePersistedGlanceable).not.toHaveBeenCalled();
    expect(mocks.readWaitingAsk).not.toHaveBeenCalled();
  });

  it('does nothing on an iOS press with no recorded ask', async () => {
    mocks.readWaitingAsk.mockResolvedValue(null);

    await press('ios');

    expect(mocks.openURL).not.toHaveBeenCalled();
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
  });

  it('contains a failed iOS deep link without approving', async () => {
    mocks.openURL.mockRejectedValue(new Error('host refused'));

    await expect(press('ios')).resolves.toBeUndefined();

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
  });
});
