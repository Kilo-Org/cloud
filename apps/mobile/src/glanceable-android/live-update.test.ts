import {
  buildGlanceableSnapshot,
  type GlanceableSessionRow,
  type GlanceableSnapshotStatusOverride,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { emptyHomeWidgetDetails } from '@kilocode/app-shared/home-widget';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveIncomingUrl } from '@kilocode/app-shared/universal-links';

import {
  _flushHomeWidgetMirrorForTests,
  _resetHomeWidgetDataForTests,
  _setHomeWidgetStoreForTests,
  rememberHomeWidgetData,
} from '@/lib/glanceable/home-widget-data';
import { type WaitingAsk } from '@/lib/glanceable/waiting-ask';

import { type LiveUpdateCard } from './live-update';

const mocks = vi.hoisted(() => ({
  native: {
    isPromotionCapable: vi.fn(() => true),
    start: vi.fn(),
    startWithNeedsInput: vi.fn(),
    update: vi.fn(),
    updateWithNeedsInput: vi.fn(),
    end: vi.fn(),
    setWidgetSnapshot: vi.fn(),
    setWidgetSnapshotWithRedraw: vi.fn(),
    getWidgetSnapshot: vi.fn<() => string | null>(() => null),
  },
}));

vi.mock('expo', () => ({
  requireOptionalNativeModule: () => mocks.native,
}));

const {
  buildNotificationActions,
  end: endLiveUpdate,
  getStoredWidgetSnapshot,
  setWidgetSnapshot,
  start,
  update,
} = await import('./live-update');

const NOW = 1_750_000_000_000;

const homeStore = {
  getItemAsync: vi.fn().mockResolvedValue(null),
  setItemAsync: vi.fn().mockResolvedValue(undefined),
};

function snapshot(
  overrides: {
    status?: GlanceableSnapshotStatusOverride;
    sessions?: readonly GlanceableSessionRow[];
  } = {}
) {
  return buildGlanceableSnapshot({
    sessions: overrides.sessions ?? [{ status: 'busy' }],
    userId: 'u1',
    organizationId: null,
    now: NOW,
    ...(overrides.status === undefined ? {} : { status: overrides.status }),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  _resetHomeWidgetDataForTests();
  _setHomeWidgetStoreForTests(homeStore);
  homeStore.getItemAsync.mockClear();
  homeStore.setItemAsync.mockClear();
  mocks.native.isPromotionCapable.mockReturnValue(true);
  mocks.native.start.mockClear();
  mocks.native.startWithNeedsInput.mockClear();
  mocks.native.update.mockClear();
  mocks.native.updateWithNeedsInput.mockClear();
  mocks.native.end.mockClear();
  mocks.native.setWidgetSnapshot.mockClear();
  mocks.native.setWidgetSnapshotWithRedraw.mockClear();
  mocks.native.getWidgetSnapshot.mockReturnValue(null);
});

afterEach(async () => {
  await _flushHomeWidgetMirrorForTests();
  _setHomeWidgetStoreForTests(null);
  vi.useRealTimers();
});

describe('notification Open destination', () => {
  it.each(['ses_1', 'ses_1/2 3', 'ses_1?tab=2', 'ses_1#part', 'ses_%2F'])(
    'preserves the entire recorded session id %s',
    kiloSessionId => {
      const ask: WaitingAsk = {
        kiloSessionId,
        status: 'permission',
        isCloudAgent: true,
        scopeKey: 'scope',
        organizationId: null,
        userId: 'u1',
        recordedAt: NOW,
        statusUpdatedAt: null,
        boundPermissionId: 'perm_1',
      };
      const actions = buildNotificationActions(ask, key => key);

      expect(resolveIncomingUrl(actions.openUrl)).toBe(
        `/(app)/agent-chat/${encodeURIComponent(kiloSessionId)}`
      );
      expect(actions.approveLabel).toBe('common.approve');
      expect(actions.approveSessionId).toBe(kiloSessionId);
      expect(actions.approvePermissionId).toBe('perm_1');
    }
  );

  it('opens the Agents tab without offering Approve when no ask is recorded', () => {
    const actions = buildNotificationActions(null, key => key);

    expect(resolveIncomingUrl(actions.openUrl)).toBe('/(app)/(tabs)/(2_agents)');
    expect(actions.approveLabel).toBeNull();
    expect(actions.approveSessionId).toBeNull();
    expect(actions.approvePermissionId).toBeNull();
  });

  it('offers Open but not Approve while the ask names no request', () => {
    const actions = buildNotificationActions(
      {
        kiloSessionId: 'ses_1',
        status: 'permission',
        isCloudAgent: true,
        scopeKey: 'scope',
        organizationId: null,
        userId: 'u1',
        recordedAt: NOW,
        statusUpdatedAt: null,
        boundPermissionId: null,
      },
      key => key
    );

    expect(resolveIncomingUrl(actions.openUrl)).toBe('/(app)/agent-chat/ses_1');
    expect(actions.approveLabel).toBeNull();
    expect(actions.approveSessionId).toBeNull();
    expect(actions.approvePermissionId).toBeNull();
  });
});

const CARD: LiveUpdateCard = {
  title: '2 Needs input',
  text: '3 Working · 1 Scheduled',
  textIsError: false,
  subText: 'Checked 4:32 PM',
  compactText: '2',
  openLabel: 'Open',
  openUrl: 'kiloapp:///cloud/sessions/ses_1',
  approveLabel: 'Approve',
  approveSessionId: 'ses_1',
  approvePermissionId: 'perm_1',
  newAgentLabel: null,
  newAgentUrl: 'kiloapp:///cloud/sessions/new',
};

describe('live-update bridge argument shape', () => {
  it('forwards the card record, channel, alert, promotion gate and explicit needs-input flag on start', () => {
    start(CARD, 'needs-input', true, true);

    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledTimes(1);
    expect(mocks.native.start).not.toHaveBeenCalled();
    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledWith(
      CARD,
      'needs-input',
      true,
      true,
      true
    );
  });

  it('defaults the update timeout to zero and forwards an explicit one with the needs-input flag', () => {
    update(CARD, 'agent-progress', false);
    expect(mocks.native.update).toHaveBeenLastCalledWith(CARD, 'agent-progress', false, 0);

    update(CARD, 'needs-input', true, 8000, true);
    expect(mocks.native.updateWithNeedsInput).toHaveBeenLastCalledWith(
      CARD,
      'needs-input',
      true,
      8000,
      true
    );
  });

  it('mirrors the native promotion gate on start and leaves it to the native update', () => {
    mocks.native.isPromotionCapable.mockReturnValue(false);
    start(CARD, 'agent-progress', false, false);
    update(CARD, 'agent-progress', false, 0, false);

    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledWith(
      CARD,
      'agent-progress',
      false,
      false,
      false
    );
    // The native `update` carries the terminal timeout and reads the promotion
    // gate from its own `isPromotionCapable()`.
    expect(mocks.native.updateWithNeedsInput).toHaveBeenCalledWith(
      CARD,
      'agent-progress',
      false,
      0,
      false
    );
  });

  it('keeps the four-argument bridge for builds without the explicit-flag entry points', () => {
    const withStart = mocks.native.startWithNeedsInput;
    const withUpdate = mocks.native.updateWithNeedsInput;
    Reflect.deleteProperty(mocks.native, 'startWithNeedsInput');
    Reflect.deleteProperty(mocks.native, 'updateWithNeedsInput');
    try {
      start(CARD, 'needs-input', true, true);
      update(CARD, 'needs-input', true, 8000, true);

      expect(mocks.native.start).toHaveBeenCalledWith(CARD, 'needs-input', true, true);
      expect(mocks.native.update).toHaveBeenCalledWith(CARD, 'needs-input', true, 8000);
    } finally {
      mocks.native.startWithNeedsInput = withStart;
      mocks.native.updateWithNeedsInput = withUpdate;
    }
  });

  it('ends the notification through the native module', () => {
    endLiveUpdate();

    expect(mocks.native.end).toHaveBeenCalledTimes(1);
  });
});

describe('live-update widget snapshot handoff', () => {
  function lastRedrawTimes(): number[] {
    const raw = mocks.native.setWidgetSnapshotWithRedraw.mock.calls.at(-1)?.[2];
    if (typeof raw !== 'string') {
      throw new Error('setWidgetSnapshotWithRedraw did not receive redraw times');
    }
    return JSON.parse(raw) as number[];
  }

  it('persists the serialized snapshot with its native expiry and local redraw boundaries', () => {
    const happy = snapshot();

    setWidgetSnapshot(happy);

    expect(mocks.native.setWidgetSnapshotWithRedraw).toHaveBeenCalledWith(
      JSON.stringify(happy),
      Date.parse(happy.expiresAt),
      expect.any(String)
    );
    expect(mocks.native.setWidgetSnapshot).not.toHaveBeenCalled();
    expect(lastRedrawTimes()).toContain(NOW + 30 * 60_000);
    expect(lastRedrawTimes().every(at => at > NOW)).toBe(true);
    expect(lastRedrawTimes()).not.toContain(Date.parse(happy.expiresAt));
  });

  it('keeps local redraw boundaries after the snapshot expiry for retained Home copy', () => {
    const wakeAt = new Date(NOW + 9 * 60 * 60_000).toISOString();
    const scheduled = snapshot({ sessions: [{ status: 'scheduled', scheduledAt: wakeAt }] });

    setWidgetSnapshot(scheduled);

    const times = lastRedrawTimes();
    expect(times).toContain(NOW + 9 * 60 * 60_000);
    expect(times).toContain(NOW + 9 * 60 * 60_000 + 15 * 60_000);
    expect(times).not.toContain(Date.parse(scheduled.expiresAt));
  });

  it('keeps retained Home boundaries on an already-expired snapshot', () => {
    const accepted = snapshot();
    rememberHomeWidgetData({
      snapshot: accepted,
      details: emptyHomeWidgetDetails(),
    });
    const expiredAt = Date.parse(accepted.expiresAt) + 1;
    vi.setSystemTime(expiredAt);

    setWidgetSnapshot(accepted);

    expect(mocks.native.setWidgetSnapshotWithRedraw).toHaveBeenCalledWith(
      JSON.stringify(accepted),
      0,
      expect.any(String)
    );
    expect(lastRedrawTimes().some(at => at > expiredAt)).toBe(true);
  });

  it('includes the wake and retry boundaries for a scheduled snapshot', () => {
    const wakeAt = new Date(NOW + 5 * 60_000).toISOString();
    const scheduled = snapshot({
      sessions: [{ status: 'scheduled', scheduledAt: wakeAt }],
    });

    setWidgetSnapshot(scheduled);

    expect(lastRedrawTimes()).toEqual(
      expect.arrayContaining([NOW + 5 * 60_000, NOW + 20 * 60_000])
    );
  });

  it('keeps local redraw boundaries for an empty surface with no expiry deadline', () => {
    const empty = snapshot({ sessions: [] });

    setWidgetSnapshot(empty);

    expect(mocks.native.setWidgetSnapshotWithRedraw).toHaveBeenCalledWith(
      JSON.stringify(empty),
      0,
      expect.any(String)
    );
    expect(lastRedrawTimes()).toContain(NOW + 2 * 60 * 60_000);
  });

  it('persists an ineligible stale snapshot without a deadline or local redraws', () => {
    const stale = snapshot({ status: 'stale', sessions: [] });

    setWidgetSnapshot(stale);

    expect(mocks.native.setWidgetSnapshotWithRedraw).toHaveBeenCalledWith(
      JSON.stringify(stale),
      0,
      '[]'
    );
  });

  it('drops an expired eligible snapshot deadline before handing it to Android', () => {
    const happy = snapshot();
    const expiredAt = NOW + 28_800_001;
    vi.setSystemTime(expiredAt);

    setWidgetSnapshot(happy);

    expect(mocks.native.setWidgetSnapshotWithRedraw).toHaveBeenCalledWith(
      JSON.stringify(happy),
      0,
      expect.any(String)
    );
    expect(lastRedrawTimes().length).toBeGreaterThan(0);
    expect(lastRedrawTimes().every(at => at > expiredAt)).toBe(true);
  });

  it('falls back to the two-argument native write on an older Android build', () => {
    const happy = snapshot();
    const withRedraw = mocks.native.setWidgetSnapshotWithRedraw;
    Reflect.deleteProperty(mocks.native, 'setWidgetSnapshotWithRedraw');
    try {
      setWidgetSnapshot(happy);
      expect(mocks.native.setWidgetSnapshot).toHaveBeenCalledWith(
        JSON.stringify(happy),
        Date.parse(happy.expiresAt)
      );
    } finally {
      mocks.native.setWidgetSnapshotWithRedraw = withRedraw;
    }
  });

  it('round-trips a stored snapshot and rejects unparseable or invalid storage', () => {
    const happy = snapshot();
    mocks.native.getWidgetSnapshot.mockReturnValueOnce(JSON.stringify(happy));
    expect(getStoredWidgetSnapshot()).toEqual(happy);

    mocks.native.getWidgetSnapshot.mockReturnValueOnce('{ not json');
    expect(getStoredWidgetSnapshot()).toBeNull();

    mocks.native.getWidgetSnapshot.mockReturnValueOnce(JSON.stringify({ schemaVersion: 1 }));
    expect(getStoredWidgetSnapshot()).toBeNull();

    expect(getStoredWidgetSnapshot()).toBeNull();
  });
});
