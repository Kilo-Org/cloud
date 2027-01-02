/* eslint-disable max-lines -- one press-routing suite for the aggregate and session cards, sharing one mock harness */
import { type UserInteractionEvent } from 'expo-widgets';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';
import { _setScopeStoreForTests } from '@/lib/glanceable/scope';
import { type WaitingAsk } from '@/lib/glanceable/waiting-ask';
import { ACTIVE_USER_ID_KEY, ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

import { encodeAggregateApproveTarget } from './approve-target';
import { GLANCEABLE_APPROVE_TARGET, handleGlanceableInteraction } from './interaction';
import type * as SessionCardScope from './session-card-scope';

const mocks = vi.hoisted(() => ({
  getInstances: vi.fn(),
  toastError: vi.fn(),
  runGlanceableApprove: vi.fn(),
  refreshGlanceableSnapshot: vi.fn(),
  readWaitingAsk: vi.fn(),
  recordWaitingAsk: vi.fn(),
  restorePersistedGlanceable: vi.fn(),
  setGlanceableActionNotice: vi.fn(),
  setGlanceableActionApproving: vi.fn(),
  renderStoredSnapshotWithNotice: vi.fn(),
  changeLanguage: vi.fn(),
  findSessionCard: vi.fn<(id: string) => unknown>(() => null),
  renderSessionCardPress: vi.fn(),
  beginSessionCardPress: vi.fn<(key: string) => unknown>(() => null),
  pressKey: (sessionId: string, approvalKey: string | null) =>
    `${sessionId}\u0000${approvalKey ?? ''}`,
  getItemAsync: vi.fn<(key: string) => Promise<string | null>>(),
  readSessionCardScopes: vi.fn(),
  liveActivityEnabled: true,
  whenLiveActivityPreferenceLoaded: vi.fn<() => Promise<boolean>>(),
  /** The approving flag as the sink would hold it, read at each render. */
  approving: false,
  renderedApproving: [] as boolean[],
  language: {
    whenLanguagePreferenceLoaded: vi.fn<() => Promise<void>>(),
    getResolvedLanguage: vi.fn(() => 'de'),
  },
}));

vi.mock('./active-agents-live-activity', () => ({
  LIVE_ACTIVITY_NAME: 'ActiveAgentsLiveActivity',
  getActiveAgentsLiveActivity: () => ({ getInstances: mocks.getInstances }),
}));
vi.mock('./ios-sink', () => ({
  setGlanceableActionNotice: mocks.setGlanceableActionNotice,
  setGlanceableActionApproving: mocks.setGlanceableActionApproving,
  renderStoredSnapshotWithNotice: mocks.renderStoredSnapshotWithNotice,
}));
vi.mock('sonner-native', () => ({ toast: { error: mocks.toastError } }));
vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key, language: 'en', changeLanguage: mocks.changeLanguage },
}));
// The press resolves the stored language itself; the real store needs the
// native SecureStore module, which this test does not load.
vi.mock('@/lib/hooks/use-language-preference', () => ({
  whenLanguagePreferenceLoaded: mocks.language.whenLanguagePreferenceLoaded,
  getResolvedLanguage: mocks.language.getResolvedLanguage,
}));
vi.mock('@/lib/glanceable/approve-ask', () => ({
  runGlanceableApprove: mocks.runGlanceableApprove,
  refreshGlanceableSnapshot: mocks.refreshGlanceableSnapshot,
}));
vi.mock('@/lib/glanceable/waiting-ask', () => ({
  readWaitingAsk: mocks.readWaitingAsk,
  recordWaitingAsk: mocks.recordWaitingAsk,
}));
// The press resolves the Live Activity switch itself; the real store needs the
// native SecureStore module, which this test does not load.
vi.mock('@/lib/hooks/use-live-activity-preference', () => ({
  getLiveActivityEnabled: () => mocks.liveActivityEnabled,
  whenLiveActivityPreferenceLoaded: mocks.whenLiveActivityPreferenceLoaded,
}));
// The persisted glanceable holds the scope key the mirrored ask is fenced
// against; the real store needs the native SecureStore module.
vi.mock('@/lib/glanceable/persist', () => ({
  restorePersistedGlanceable: mocks.restorePersistedGlanceable,
}));
vi.mock('./session-card-press', () => ({
  findSessionCard: mocks.findSessionCard,
  renderSessionCardPress: mocks.renderSessionCardPress,
  beginSessionCardPress: mocks.beginSessionCardPress,
  sessionCardPressKey: mocks.pressKey,
}));
vi.mock('./session-card-scope', async importOriginal => {
  const actual = await importOriginal<typeof SessionCardScope>();
  return { ...actual, readSessionCardScopes: mocks.readSessionCardScopes };
});

/** The ActivityKit id expo-widgets renders a Live Activity's content under. */
const ACTIVITY_ID = 'activity-1';

/** Another surface: the home-screen widget reports its widget name. */
const FOREIGN_SOURCE = 'ActiveAgentsWidget';

const ASK: WaitingAsk = {
  kiloSessionId: 'session-7',
  status: 'permission',
  isCloudAgent: true,
  scopeKey: 'scope-1',
  organizationId: 'org-1',
  userId: 'user-1',
  recordedAt: 1_750_000_000_000,
  statusUpdatedAt: null,
  boundPermissionId: 'perm_1',
};

function event(source: string, target: string): UserInteractionEvent {
  return { source, target, timestamp: 1_750_000_000_000, type: 'ExpoWidgetsUserInteraction' };
}

const ASK_TARGET = encodeAggregateApproveTarget(ASK.kiloSessionId, 'perm_1');

async function approveFromCard(target = ASK_TARGET) {
  const outcome = await handleGlanceableInteraction(event(ACTIVITY_ID, target));
  return outcome;
}

/** When a mock was called, relative to every other mock; fails when never called. */
function callOrder(mock: { mock: { invocationCallOrder: number[] } }, index = 0): number {
  const order = mock.mock.invocationCallOrder[index];
  if (order === undefined) {
    throw new Error('expected the mock to have been called');
  }
  return order;
}

describe('handleGlanceableInteraction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.liveActivityEnabled = true;
    mocks.whenLiveActivityPreferenceLoaded.mockResolvedValue(true);
    mocks.approving = false;
    mocks.renderedApproving = [];
    mocks.getInstances.mockReturnValue([{ getId: () => ACTIVITY_ID }]);
    mocks.readWaitingAsk.mockResolvedValue(ASK);
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'approved' });
    mocks.refreshGlanceableSnapshot.mockResolvedValue(undefined);
    mocks.setGlanceableActionApproving.mockImplementation((value: boolean) => {
      mocks.approving = value;
    });
    mocks.renderStoredSnapshotWithNotice.mockImplementation(async () => {
      mocks.renderedApproving.push(mocks.approving);
      await Promise.resolve();
    });
    mocks.restorePersistedGlanceable.mockResolvedValue(undefined);
    mocks.changeLanguage.mockResolvedValue(undefined);
    mocks.language.whenLanguagePreferenceLoaded.mockResolvedValue(undefined);
  });

  it('ignores a press from another layout', async () => {
    await expect(
      handleGlanceableInteraction(event(FOREIGN_SOURCE, GLANCEABLE_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'ignored' });

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('ignores a press whose source is an activity this app is not running', async () => {
    await expect(
      handleGlanceableInteraction(event('activity-9', GLANCEABLE_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'ignored' });

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
  });

  it('accepts a press from an ended-but-visible card', async () => {
    // A terminal card stays on screen until ActivityKit dismisses it, so the
    // press has to route: `getInstances()` omits ended instances unless it is
    // asked for them. A dismissed card is still no press source.
    mocks.getInstances.mockImplementation((includeEnded?: boolean) =>
      includeEnded === true ? [{ getId: () => ACTIVITY_ID }] : []
    );

    await expect(approveFromCard()).resolves.toEqual({ kind: 'approved' });
    expect(mocks.getInstances).toHaveBeenCalledWith(true);
  });

  it('ignores a press when the running activities cannot be read', async () => {
    mocks.getInstances.mockImplementation(() => {
      throw new Error('ActivityKit unavailable');
    });

    await expect(approveFromCard()).resolves.toEqual({ kind: 'ignored' });
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
  });

  it('accepts the registered name as this surface too', async () => {
    await expect(
      handleGlanceableInteraction(event('ActiveAgentsLiveActivity', ASK_TARGET))
    ).resolves.toEqual({ kind: 'approved' });
  });

  it('refuses a bare legacy approve target on the aggregate card', async () => {
    await expect(approveFromCard(GLANCEABLE_APPROVE_TARGET)).resolves.toEqual({ kind: 'none' });

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.setGlanceableActionApproving).not.toHaveBeenCalled();
    expect(mocks.renderStoredSnapshotWithNotice).not.toHaveBeenCalled();
    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
  });

  it('ignores a target no button declares, including the retired Open', async () => {
    await Promise.all(
      [
        'dismiss',
        'open',
        'approve:',
        'approve:session-7',
        'approve:session-7:',
        'approve::perm_1',
        'approve:%E0%A4%A:perm_1',
        'approve:session-7:perm_1:extra',
      ].map(async target => {
        await expect(handleGlanceableInteraction(event(ACTIVITY_ID, target))).resolves.toEqual({
          kind: 'unhandled',
        });
      })
    );

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
  });

  it('refuses a stale target without showing Approving or answering', async () => {
    const stale = encodeAggregateApproveTarget('session-7', 'perm_old');

    await expect(approveFromCard(stale)).resolves.toEqual({ kind: 'gone', replaced: true });

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.setGlanceableActionApproving).not.toHaveBeenCalled();
    expect(mocks.renderStoredSnapshotWithNotice).not.toHaveBeenCalled();
    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
    expect(mocks.refreshGlanceableSnapshot).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
      answeredKiloSessionId: 'session-7',
      askEnded: false,
    });
  });

  it('reports an undeclared target before reading the Live Activity switch', async () => {
    mocks.whenLiveActivityPreferenceLoaded.mockResolvedValue(false);

    await expect(handleGlanceableInteraction(event(ACTIVITY_ID, 'dismiss'))).resolves.toEqual({
      kind: 'unhandled',
    });

    expect(mocks.whenLiveActivityPreferenceLoaded).not.toHaveBeenCalled();
  });

  it('routes Approve through the shared flow and republishes the tray', async () => {
    await expect(approveFromCard()).resolves.toEqual({ kind: 'approved' });

    expect(mocks.runGlanceableApprove).toHaveBeenCalledTimes(1);
    expect(mocks.runGlanceableApprove).toHaveBeenCalledWith({
      now: expect.any(Function),
      aggregateTarget: { kiloSessionId: 'session-7', permissionId: 'perm_1' },
      onAggregateMismatch: expect.any(Function),
    });
    expect(mocks.refreshGlanceableSnapshot).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
      answeredKiloSessionId: 'session-7',
      askEnded: true,
    });
    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('shows Approving… on the card before the answer runs', async () => {
    let approvingDuringAnswer = false;
    mocks.runGlanceableApprove.mockImplementation(async () => {
      approvingDuringAnswer = mocks.approving;
      await Promise.resolve();
      return { kind: 'approved' };
    });

    await approveFromCard();

    expect(approvingDuringAnswer).toBe(true);
    // The first render carries the pill.
    expect(mocks.renderedApproving[0]).toBe(true);
  });

  it('overlaps the approving render with the answer and clears the card before the tray poll', async () => {
    const optimistic = Promise.withResolvers<undefined>();
    const renders: { approving: boolean; options?: { skipRestore?: boolean } }[] = [];
    mocks.renderStoredSnapshotWithNotice.mockImplementation(
      async (options?: { skipRestore?: boolean }) => {
        renders.push({ approving: mocks.approving, options });
        if (renders.length === 1) {
          await optimistic.promise;
        }
      }
    );
    let answerStarted = false;
    mocks.runGlanceableApprove.mockImplementation(() => {
      answerStarted = true;
      return Promise.resolve({ kind: 'approved' });
    });

    const press = approveFromCard();
    await vi.waitFor(() => {
      expect(answerStarted).toBe(true);
    });

    // The pill is set before the answer starts, and its render overlaps the
    // answer instead of blocking it.
    expect(mocks.approving).toBe(true);
    expect(renders).toEqual([{ approving: true, options: { skipRestore: true } }]);

    optimistic.resolve(undefined);
    await expect(press).resolves.toEqual({ kind: 'approved' });

    // The cleared state is drawn before the multi-poll tray refresh runs.
    expect(renders.map(render => render.approving)).toEqual([true, false]);
    expect(renders.every(render => render.options?.skipRestore === true)).toBe(true);
    expect(callOrder(mocks.renderStoredSnapshotWithNotice, 1)).toBeLessThan(
      callOrder(mocks.refreshGlanceableSnapshot)
    );
  });

  it.each([
    ['approved', ASK],
    ['gone', ASK],
    ['none', ASK],
    ['retryable', ASK],
  ] as const)('ends Approving… for a %s answer (ask %#)', async (kind, ask) => {
    mocks.readWaitingAsk.mockResolvedValue(ask);
    mocks.runGlanceableApprove.mockResolvedValue({ kind });

    await approveFromCard();

    expect(mocks.approving).toBe(false);
    // The last thing the card was handed no longer carries the pill.
    expect(mocks.renderedApproving.at(-1)).toBe(false);
  });

  it('refuses to approve when the Live Activity switch is off', async () => {
    mocks.liveActivityEnabled = false;

    await expect(approveFromCard()).resolves.toEqual({ kind: 'none' });

    expect(mocks.whenLiveActivityPreferenceLoaded).toHaveBeenCalledTimes(1);
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.setGlanceableActionApproving).not.toHaveBeenCalled();
    expect(mocks.renderStoredSnapshotWithNotice).not.toHaveBeenCalled();
  });

  it('refuses to approve when the stored Live Activity switch cannot be confirmed', async () => {
    mocks.whenLiveActivityPreferenceLoaded.mockResolvedValue(false);

    await expect(approveFromCard()).resolves.toEqual({ kind: 'retryable' });

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.setGlanceableActionApproving).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('waits for the stored Live Activity switch before deciding', async () => {
    mocks.liveActivityEnabled = true;
    mocks.whenLiveActivityPreferenceLoaded.mockImplementation(async () => {
      await Promise.resolve();
      mocks.liveActivityEnabled = false;
      return true;
    });

    await expect(approveFromCard()).resolves.toEqual({ kind: 'none' });

    expect(mocks.whenLiveActivityPreferenceLoaded).toHaveBeenCalledTimes(1);
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
  });

  it('clears Approving… silently and keeps Approve when the answer is locked', async () => {
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'locked' });

    await expect(approveFromCard()).resolves.toEqual({ kind: 'locked' });

    expect(mocks.approving).toBe(false);
    expect(mocks.renderedApproving.at(-1)).toBe(false);
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.setGlanceableActionNotice).not.toHaveBeenCalled();
    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
    expect(mocks.refreshGlanceableSnapshot).not.toHaveBeenCalled();
  });

  it('ends Approving… when the answer throws or the republish fails', async () => {
    mocks.runGlanceableApprove.mockRejectedValue(new Error('network'));
    await expect(approveFromCard()).resolves.toEqual({ kind: 'retryable' });
    expect(mocks.approving).toBe(false);
    expect(mocks.renderedApproving.at(-1)).toBe(false);

    mocks.renderedApproving = [];
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'approved' });
    mocks.refreshGlanceableSnapshot.mockRejectedValue(new Error('offline'));
    // The republish settles on its own; the pill still ends.
    await approveFromCard();
    expect(mocks.approving).toBe(false);
    expect(mocks.renderedApproving.at(-1)).toBe(false);
  });

  it('surfaces the retryable copy and leaves Approve in place', async () => {
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'retryable' });

    await expect(approveFromCard()).resolves.toEqual({ kind: 'retryable' });

    expect(mocks.toastError).toHaveBeenCalledWith('glanceable.approveFailed');
    // The card itself carries the failure line: the toast is only on screen
    // with the app up, and this press can arrive with it closed.
    expect(mocks.setGlanceableActionNotice).toHaveBeenLastCalledWith('glanceable.approveFailed');
    // One render for the pill, one for the failure line.
    expect(mocks.renderStoredSnapshotWithNotice).toHaveBeenCalledTimes(2);
    // The record stays, and the card is not republished as if it had changed.
    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
    expect(mocks.refreshGlanceableSnapshot).not.toHaveBeenCalled();
  });

  it('applies the stored language before the press translates anything', async () => {
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'retryable' });

    await approveFromCard();

    // A press can launch this process in the background, where nothing has
    // applied the stored language yet: the same wait the Android headless task
    // performs. Both the toast and the card's notice are translated after it,
    // so a non-English user never reads the English copy.
    expect(mocks.language.whenLanguagePreferenceLoaded).toHaveBeenCalledTimes(1);
    expect(mocks.changeLanguage).toHaveBeenCalledWith('de');
    expect(callOrder(mocks.changeLanguage)).toBeLessThan(callOrder(mocks.toastError));
    expect(callOrder(mocks.changeLanguage)).toBeLessThan(
      callOrder(mocks.setGlanceableActionNotice)
    );
  });

  it('keeps the retryable press when the card cannot be re-rendered', async () => {
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'retryable' });
    mocks.renderStoredSnapshotWithNotice.mockRejectedValue(new Error('surface unavailable'));

    await expect(approveFromCard()).resolves.toEqual({ kind: 'retryable' });

    // The notice was still offered to the sink, and the record still stands for
    // another tap: a failed re-render is not a second failure the user sees.
    expect(mocks.setGlanceableActionNotice).toHaveBeenLastCalledWith('glanceable.approveFailed');
    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
    expect(mocks.approving).toBe(false);
  });

  it('drops an answered-elsewhere ask and still refreshes', async () => {
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'gone' });

    await expect(approveFromCard()).resolves.toEqual({ kind: 'gone' });

    expect(mocks.recordWaitingAsk).toHaveBeenCalledWith(null);
    // Gone ends the ask, so its stale tray row is skipped like an answered one.
    expect(mocks.refreshGlanceableSnapshot).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
      answeredKiloSessionId: 'session-7',
      askEnded: true,
    });
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('drops a replaced request without ending the raise', async () => {
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'gone', replaced: true });

    await expect(approveFromCard()).resolves.toEqual({ kind: 'gone', replaced: true });

    // The record goes so the card re-reads the live request.
    expect(mocks.recordWaitingAsk).toHaveBeenCalledWith(null);
    // The session still waits on that live request, so its tray row is not a
    // stale one to skip.
    expect(mocks.refreshGlanceableSnapshot).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
      answeredKiloSessionId: 'session-7',
      askEnded: false,
    });
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('keeps a newer ask when the request is replaced mid-flight', async () => {
    const newerAsk: WaitingAsk = { ...ASK, boundPermissionId: 'perm_new' };
    mocks.readWaitingAsk.mockResolvedValueOnce(ASK).mockResolvedValue(newerAsk);
    mocks.runGlanceableApprove.mockImplementation(
      (options: { onAggregateMismatch?: () => void }) => {
        options.onAggregateMismatch?.();
        return Promise.resolve({ kind: 'gone', replaced: true });
      }
    );

    await expect(approveFromCard()).resolves.toEqual({ kind: 'gone', replaced: true });

    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
    expect(mocks.refreshGlanceableSnapshot).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
      answeredKiloSessionId: 'session-7',
      askEnded: false,
    });
  });

  it('re-reads the record to preserve a replacement without a mismatch callback', async () => {
    const newerAsk: WaitingAsk = { ...ASK, boundPermissionId: 'perm_new' };
    mocks.readWaitingAsk.mockResolvedValueOnce(ASK).mockResolvedValue(newerAsk);
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'gone', replaced: true });

    await expect(approveFromCard()).resolves.toEqual({ kind: 'gone', replaced: true });

    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
    expect(mocks.refreshGlanceableSnapshot).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
      answeredKiloSessionId: 'session-7',
      askEnded: false,
    });
  });

  it('refreshes without touching the record when nothing is approvable', async () => {
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'none' });

    await expect(approveFromCard()).resolves.toEqual({ kind: 'none' });

    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
    // `none` leaves the ask as it is, so the republish re-selects that row.
    expect(mocks.refreshGlanceableSnapshot).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
      answeredKiloSessionId: 'session-7',
      askEnded: false,
    });
  });

  it('does nothing on Approve without a record', async () => {
    mocks.readWaitingAsk.mockResolvedValue(null);
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'none' });

    await expect(approveFromCard()).resolves.toEqual({ kind: 'none' });

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.setGlanceableActionApproving).not.toHaveBeenCalled();
    expect(mocks.refreshGlanceableSnapshot).not.toHaveBeenCalled();
    expect(mocks.recordWaitingAsk).not.toHaveBeenCalled();
  });

  it('restores the persisted scope before Approve reads the mirrored ask', async () => {
    await approveFromCard();

    // A press can launch this process in the background, before any app root
    // restores the persisted glanceable — and the mirrored ask's cross-scope
    // fence compares against the scope key that restore fills. Reading the ask
    // first would accept an ask left by a signed-out account or another org.
    expect(mocks.restorePersistedGlanceable).toHaveBeenCalledTimes(1);
    expect(callOrder(mocks.restorePersistedGlanceable)).toBeLessThan(
      callOrder(mocks.readWaitingAsk)
    );
  });

  it('turns an escaping failure into a retryable press', async () => {
    mocks.readWaitingAsk.mockRejectedValue(new Error('storage unavailable'));

    await expect(approveFromCard()).resolves.toEqual({ kind: 'retryable' });

    // With no readable ask there is nothing to name and no approvable action to
    // promise, so the card carries no notice and never showed the pill.
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.setGlanceableActionNotice).not.toHaveBeenCalled();
    expect(mocks.setGlanceableActionApproving).not.toHaveBeenCalled();
    expect(mocks.renderStoredSnapshotWithNotice).not.toHaveBeenCalled();
  });
});

describe('handleGlanceableInteraction on a session card', () => {
  const SESSION_ACTIVITY_ID = 'session-activity-1';
  const KEY = 'b'.repeat(64);
  const SESSION_APPROVE_TARGET = `${GLANCEABLE_APPROVE_TARGET}:${KEY}`;
  const card = (props: Record<string, unknown>) => ({
    getId: () => SESSION_ACTIVITY_ID,
    getProps: () => props,
  });
  const WAITING = {
    sessionId: 'session-3',
    statusKind: 'needsInput',
    awaitingPermission: true,
    approvalKey: KEY,
  };
  const PRESS_KEY = mocks.pressKey('session-3', KEY);
  /** The attempt the press flow admits; one per tap. */
  const pressAttempt = { fail: vi.fn(), abandon: vi.fn(), succeed: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.liveActivityEnabled = true;
    mocks.whenLiveActivityPreferenceLoaded.mockResolvedValue(true);
    mocks.getInstances.mockReturnValue([{ getId: () => ACTIVITY_ID }]);
    mocks.findSessionCard.mockImplementation(id =>
      id === SESSION_ACTIVITY_ID ? card(WAITING) : null
    );
    mocks.getItemAsync.mockImplementation(key => {
      if (key === WIDGET_STORE_CLASS_MARKER.key) {
        return Promise.resolve(WIDGET_STORE_CLASS_MARKER.value);
      }
      if (key === ACTIVE_USER_ID_KEY) {
        return Promise.resolve('user-1');
      }
      if (key === ORGANIZATION_STORAGE_KEY) {
        return Promise.resolve('org-1');
      }
      return Promise.resolve(null);
    });
    _setScopeStoreForTests({ getItemAsync: mocks.getItemAsync });
    mocks.readSessionCardScopes.mockResolvedValue(
      new Map([['session-3', { userId: 'user-1', organizationId: 'org-1', revision: 1 }]])
    );
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'approved' });
    mocks.renderSessionCardPress.mockResolvedValue(undefined);
    mocks.beginSessionCardPress.mockReturnValue(pressAttempt);
    mocks.changeLanguage.mockResolvedValue(undefined);
    mocks.language.whenLanguagePreferenceLoaded.mockResolvedValue(undefined);
  });

  afterEach(() => {
    _setScopeStoreForTests(null);
  });

  it('answers the exact request the card shows, never the recorded ask', async () => {
    await expect(
      handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'approved' });

    expect(mocks.runGlanceableApprove).toHaveBeenCalledWith(
      expect.objectContaining({
        target: {
          kiloSessionId: 'session-3',
          organizationId: 'org-1',
          approvalKey: KEY,
        },
      })
    );
    expect(mocks.readWaitingAsk).not.toHaveBeenCalled();
    expect(mocks.setGlanceableActionApproving).not.toHaveBeenCalled();
    // The request is the press key; Approving… first, then the card without Approve.
    expect(mocks.beginSessionCardPress).toHaveBeenCalledWith(PRESS_KEY);
    expect(mocks.renderSessionCardPress.mock.calls.map(call => call.slice(1))).toEqual([
      [PRESS_KEY],
      [PRESS_KEY, true],
    ]);
    expect(pressAttempt.abandon).toHaveBeenCalledTimes(1);
    expect(pressAttempt.fail).not.toHaveBeenCalled();
  });

  it('runs the optimistic card render concurrently with the answer', async () => {
    const optimistic = Promise.withResolvers<undefined>();
    mocks.renderSessionCardPress.mockImplementationOnce(() => optimistic.promise);
    let answerStarted = false;
    mocks.runGlanceableApprove.mockImplementation(() => {
      answerStarted = true;
      return Promise.resolve({ kind: 'approved' });
    });

    const press = handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET));
    await vi.waitFor(
      () => {
        expect(answerStarted).toBe(true);
      },
      { timeout: 500 }
    );

    // The optimistic render is still pending; the answer did not wait for it,
    // and the post-answer render waits for both.
    expect(mocks.renderSessionCardPress).toHaveBeenCalledTimes(1);
    expect(mocks.runGlanceableApprove).toHaveBeenCalledTimes(1);

    optimistic.resolve(undefined);
    await expect(press).resolves.toEqual({ kind: 'approved' });
    expect(mocks.renderSessionCardPress).toHaveBeenCalledTimes(2);
  });

  it('starts reading the session-card scopes while the signed-in identity read is pending', async () => {
    const identity = Promise.withResolvers<string | null>();
    mocks.getItemAsync.mockImplementation(key => {
      if (key === WIDGET_STORE_CLASS_MARKER.key) {
        return Promise.resolve(WIDGET_STORE_CLASS_MARKER.value);
      }
      if (key === ACTIVE_USER_ID_KEY) {
        return identity.promise;
      }
      if (key === ORGANIZATION_STORAGE_KEY) {
        return Promise.resolve('org-1');
      }
      return Promise.resolve(null);
    });

    const press = handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET));
    let scopeReadWhileIdentityPending = true;
    try {
      await vi.waitFor(
        () => {
          expect(mocks.readSessionCardScopes).toHaveBeenCalledTimes(1);
        },
        { timeout: 500 }
      );
    } catch {
      scopeReadWhileIdentityPending = false;
    }
    identity.resolve('user-1');

    await expect(press).resolves.toEqual({ kind: 'approved' });
    expect(scopeReadWhileIdentityPending).toBe(true);
  });

  it('keeps Approve with the failure line after a retryable failure', async () => {
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'retryable' });

    await expect(
      handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'retryable' });

    expect(mocks.toastError).toHaveBeenCalledWith('glanceable.approveFailed');
    expect(pressAttempt.fail).toHaveBeenCalledWith({
      kind: 'approve-failed',
      notice: 'glanceable.approveFailed',
    });
    // The failure entry is drawn, not a bare props object, so a tray rebuild
    // of the same request keeps the line.
    expect(mocks.renderSessionCardPress).toHaveBeenLastCalledWith(expect.anything(), PRESS_KEY);
    expect(pressAttempt.abandon).not.toHaveBeenCalled();
  });

  it('turns an unreadable stored scope into a retryable press with the failure line', async () => {
    mocks.getItemAsync.mockRejectedValue(new Error('keychain locked'));

    await expect(
      handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'retryable' });

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(pressAttempt.fail).toHaveBeenCalledWith({
      kind: 'approve-failed',
      notice: 'glanceable.approveFailed',
    });
  });

  it('turns an unconfirmed stored scope into a retryable press with the failure line', async () => {
    mocks.getItemAsync.mockImplementation(key =>
      Promise.resolve(key === ACTIVE_USER_ID_KEY ? 'user-1' : null)
    );

    await expect(
      handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'retryable' });

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(pressAttempt.fail).toHaveBeenCalledWith({
      kind: 'approve-failed',
      notice: 'glanceable.approveFailed',
    });
  });

  it('turns an unreadable session-card scope store into a retryable press', async () => {
    mocks.readSessionCardScopes.mockResolvedValue(null);

    await expect(
      handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'retryable' });

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(pressAttempt.fail).toHaveBeenCalledWith({
      kind: 'approve-failed',
      notice: 'glanceable.approveFailed',
    });
  });

  it('answers nothing when the session card scope does not match the active account', async () => {
    mocks.readSessionCardScopes.mockResolvedValue(
      new Map([['session-3', { userId: 'other-user', organizationId: 'org-1', revision: 1 }]])
    );

    await expect(
      handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'none' });

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('answers nothing when signed out during a session-card press', async () => {
    mocks.getItemAsync.mockImplementation(key => {
      if (key === WIDGET_STORE_CLASS_MARKER.key) {
        return Promise.resolve(WIDGET_STORE_CLASS_MARKER.value);
      }
      return Promise.resolve(null);
    });

    await expect(
      handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'none' });

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('refuses a session-card press when the Live Activity switch is off', async () => {
    mocks.liveActivityEnabled = true;
    mocks.whenLiveActivityPreferenceLoaded.mockImplementation(async () => {
      await Promise.resolve();
      mocks.liveActivityEnabled = false;
      return true;
    });

    await expect(
      handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'none' });

    expect(mocks.whenLiveActivityPreferenceLoaded).toHaveBeenCalledTimes(1);
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.beginSessionCardPress).not.toHaveBeenCalled();
  });

  it('refuses a session-card press when the stored Live Activity switch cannot be confirmed', async () => {
    mocks.whenLiveActivityPreferenceLoaded.mockResolvedValue(false);

    await expect(
      handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'retryable' });

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.beginSessionCardPress).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('clears Approving… silently and keeps Approve when a session-card answer is locked', async () => {
    mocks.runGlanceableApprove.mockResolvedValue({ kind: 'locked' });

    await expect(
      handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'locked' });

    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(pressAttempt.fail).not.toHaveBeenCalled();
    expect(pressAttempt.abandon).toHaveBeenCalledTimes(1);
    expect(mocks.renderSessionCardPress.mock.calls.map(call => call.slice(1))).toEqual([
      [PRESS_KEY],
      [PRESS_KEY, false],
    ]);
  });

  it('answers nothing when the card carries no approval key', async () => {
    mocks.findSessionCard.mockReturnValue(card({ ...WAITING, approvalKey: null }));

    await expect(
      handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'none' });
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.beginSessionCardPress).not.toHaveBeenCalled();
  });

  it.each([
    GLANCEABLE_APPROVE_TARGET,
    'approve:',
    `approve:${'A'.repeat(64)}`,
    `approve:${'a'.repeat(63)}`,
  ])('refuses a session-card target without a valid request key: %s', async target => {
    await expect(handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, target))).resolves.toEqual({
      kind: 'unhandled',
    });

    expect(mocks.whenLiveActivityPreferenceLoaded).not.toHaveBeenCalled();
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.beginSessionCardPress).not.toHaveBeenCalled();
    expect(mocks.renderSessionCardPress).not.toHaveBeenCalled();
  });

  it('refuses an aggregate press carrying a session-card target', async () => {
    await expect(
      handleGlanceableInteraction(event(ACTIVITY_ID, SESSION_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'unhandled' });

    expect(mocks.whenLiveActivityPreferenceLoaded).not.toHaveBeenCalled();
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.beginSessionCardPress).not.toHaveBeenCalled();
  });

  it('answers nothing when the card shows a replacement request for an earlier tap', async () => {
    const replacementKey = 'c'.repeat(64);
    mocks.findSessionCard.mockReturnValue(card({ ...WAITING, approvalKey: replacementKey }));

    await expect(
      handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'none' });

    expect(mocks.whenLiveActivityPreferenceLoaded).not.toHaveBeenCalled();
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.beginSessionCardPress).not.toHaveBeenCalled();
    expect(mocks.renderSessionCardPress).not.toHaveBeenCalled();
  });

  it('answers nothing when a push replaces the request before the switch read settles', async () => {
    const replacementKey = 'c'.repeat(64);
    let props: Record<string, unknown> = { ...WAITING };
    mocks.findSessionCard.mockReturnValue({
      getId: () => SESSION_ACTIVITY_ID,
      getProps: () => props,
    });
    mocks.whenLiveActivityPreferenceLoaded.mockImplementation(async () => {
      await Promise.resolve();
      props = { ...WAITING, approvalKey: replacementKey };
      return true;
    });

    await expect(
      handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'none' });

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.beginSessionCardPress).not.toHaveBeenCalled();
    expect(mocks.renderSessionCardPress).not.toHaveBeenCalled();
  });

  it('answers nothing when a push replaces the request during the language restore', async () => {
    const replacementKey = 'c'.repeat(64);
    let props: Record<string, unknown> = { ...WAITING };
    mocks.findSessionCard.mockReturnValue({
      getId: () => SESSION_ACTIVITY_ID,
      getProps: () => props,
    });
    mocks.language.whenLanguagePreferenceLoaded.mockImplementation(async () => {
      await Promise.resolve();
      props = { ...WAITING, approvalKey: replacementKey };
    });

    await expect(
      handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'none' });

    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.beginSessionCardPress).not.toHaveBeenCalled();
    expect(mocks.renderSessionCardPress).not.toHaveBeenCalled();
  });

  it('refuses a second tap while the first request is still in flight', async () => {
    mocks.beginSessionCardPress.mockReturnValue(null);

    await expect(
      handleGlanceableInteraction(event(SESSION_ACTIVITY_ID, SESSION_APPROVE_TARGET))
    ).resolves.toEqual({ kind: 'none' });
    expect(mocks.runGlanceableApprove).not.toHaveBeenCalled();
    expect(mocks.renderSessionCardPress).not.toHaveBeenCalled();
  });

  it('routes an aggregate press to the aggregate flow only', async () => {
    mocks.readWaitingAsk.mockResolvedValue(ASK);
    mocks.refreshGlanceableSnapshot.mockResolvedValue(undefined);
    mocks.restorePersistedGlanceable.mockResolvedValue(undefined);
    mocks.renderStoredSnapshotWithNotice.mockResolvedValue(undefined);

    await approveFromCard();

    expect(mocks.findSessionCard).not.toHaveBeenCalled();
    expect(mocks.runGlanceableApprove).toHaveBeenCalledWith({
      now: expect.any(Function),
      aggregateTarget: { kiloSessionId: 'session-7', permissionId: 'perm_1' },
      onAggregateMismatch: expect.any(Function),
    });
  });
});
